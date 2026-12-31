import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWeeklySummary } from "./lib/weekly.mjs";
import {
  buildAliasMap,
  normalizeCompany,
  loadEmployerTiers,
  makeTierResolver,
  regionOf,
  routeFor
} from "./lib/employers.mjs";
import { refuseReason } from "./lib/guard.mjs";
import { mergeDashboardEdits } from "./lib/edits.mjs";
import { generateMarkdown } from "./lib/report.mjs";
import { locationScopeText } from "./lib/scope.mjs";
import { readJson, readJsonLenient, writeJsonAtomic, withLock } from "./lib/store.mjs";
import { normalizeScope, scopeIsEmpty } from "./public/shared.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const publicDir = resolve(__dirname, "public");
const dataPath = resolve(root, "tracking/search_results.json");
const requestsPath = resolve(root, "tracking/dashboard_requests.json");
const reportPath = resolve(root, "reports/search_results.md");
const runLogDir = resolve(root, "reports/agent_runs");
const atsSourcesPath = resolve(root, "dashboard/scripts/ats_sources.json");
const candidateConfigPath = resolve(root, "config/candidate.json");
const candidateExamplePath = resolve(root, "config/candidate.example.json");
const atsCandidatesPath = resolve(root, "tracking/ats_candidates.json");
const contactsPath = resolve(root, "tracking/contacts.json");
const automationPath = resolve(root, "tracking/automation.json");
const port = Number(process.env.PORT || 3000);
// Backstop for a hung agent run. Real runs take 8-20 minutes; override with
// AGENT_TIMEOUT_MIN if a deliberate long run needs more room.
const AGENT_TIMEOUT_MS = Math.max(5, Number(process.env.AGENT_TIMEOUT_MIN) || 60) * 60_000;
const codexCli = process.env.CODEX_CLI || "codex";
const claudeCli = process.env.CLAUDE_CLI || "claude";
const agentConfigPath = resolve(root, "tracking/agent_config.json");

// Which model + thinking (reasoning) effort each agent runs at. Edited live from the
// dashboard's "Models" screen and stored in tracking/agent_config.json, so a change
// takes effect on the next run without restarting the server. Env vars still override
// (a power-user escape hatch); an unknown stored choice falls back to the default.
const CLAUDE_MODELS = [
  { value: "claude-opus-5", label: "Opus 5 (most capable)" },
  { value: "claude-fable-5", label: "Fable 5" },
  { value: "claude-sonnet-5", label: "Sonnet 5" },
  { value: "claude-opus-4-8", label: "Opus 4.8 (previous gen)" },
  { value: "claude-haiku-4-5-20251001", label: "Haiku 4.5 (fast)" }
];
const CODEX_MODELS = [
  { value: "gpt-5.6-sol", label: "GPT-5.6" },
  { value: "gpt-5.5", label: "GPT-5.5" },
  { value: "", label: "Codex default (config.toml)" }
];
// Highest thinking is last in each list: Claude "max", Codex "xhigh".
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORTS = ["low", "medium", "high", "xhigh"];
const AGENT_DEFAULTS = {
  claude: { model: "claude-fable-5", effort: "max" },
  codex: { model: "gpt-5.6-sol", effort: "xhigh" }
};

function pickFromModels(list, value, fallback) {
  return list.some((m) => m.value === value) ? value : fallback;
}
function pickFromEfforts(list, value, fallback) {
  return list.includes(value) ? value : fallback;
}
// Validate a stored/submitted config against the allowed lists (an unknown model or
// effort falls back to the default). This is exactly what gets written to disk — it
// never mixes in env vars, so saving can't corrupt the family's stored preference.
function sanitizeAgentConfig(stored) {
  const s = stored || {};
  return {
    claude: {
      model: pickFromModels(CLAUDE_MODELS, (s.claude || {}).model, AGENT_DEFAULTS.claude.model),
      effort: pickFromEfforts(CLAUDE_EFFORTS, (s.claude || {}).effort, AGENT_DEFAULTS.claude.effort)
    },
    codex: {
      model: pickFromModels(CODEX_MODELS, (s.codex || {}).model, AGENT_DEFAULTS.codex.model),
      effort: pickFromEfforts(CODEX_EFFORTS, (s.codex || {}).effort, AGENT_DEFAULTS.codex.effort)
    }
  };
}
// Effective config for an actual run: the stored choice, with env vars overriding it
// (a power-user escape hatch — CLAUDE_MODEL / CLAUDE_EFFORT / CODEX_MODEL / CODEX_EFFORT
// force a value without touching the file). Applied at run/display time only.
function applyEnvOverride(config) {
  const claude = { ...config.claude };
  const codex = { ...config.codex };
  if (process.env.CLAUDE_MODEL) claude.model = process.env.CLAUDE_MODEL;
  if (process.env.CLAUDE_EFFORT) claude.effort = process.env.CLAUDE_EFFORT;
  if (process.env.CODEX_MODEL) codex.model = process.env.CODEX_MODEL;
  if (process.env.CODEX_EFFORT) codex.effort = process.env.CODEX_EFFORT;
  return { claude, codex };
}
async function loadAgentConfig() {
  return applyEnvOverride(sanitizeAgentConfig(await readJsonLenient(agentConfigPath, {})));
}

const contentTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"]
]);

// Candidate profile + search brief. All PII lives in config/candidate.json (gitignored);
// a fresh clone with no real file falls back to config/candidate.example.json so the app
// still boots. Cached for the process lifetime (edit the file, restart to pick up changes).
let _candidate = null;
async function loadCandidate() {
  if (_candidate) return _candidate;
  _candidate = (await readJson(candidateConfigPath, null)) || (await readJson(candidateExamplePath, {}));
  return _candidate;
}

// ---- Employer tiers, routes and link health (computed, never stored on roles) ----

let _tierCache = { key: "", resolve: null, config: null };
async function tierResolver() {
  const [tiersStat, srcStat] = await Promise.all([
    stat(resolve(__dirname, "scripts/employer_tiers.json")).catch(() => null),
    stat(atsSourcesPath).catch(() => null)
  ]);
  const key = `${tiersStat?.mtimeMs ?? 0}|${srcStat?.mtimeMs ?? 0}`;
  if (_tierCache.key === key && _tierCache.resolve) return _tierCache;
  const cfg = await readJsonLenient(atsSourcesPath, {});
  const aliasMap = buildAliasMap(cfg.companyAliases ?? {});
  const config = await loadEmployerTiers();
  _tierCache = { key, resolve: makeTierResolver(config, aliasMap), config, aliasMap };
  return _tierCache;
}

// Today's harvest says which tracked roles are still live. Parsed once per file change
// (it is ~2 MB and /api/data is polled every few seconds).
let _harvestCache = { mtime: -1, index: null };
async function harvestIndex(aliasMap) {
  const st = await stat(atsCandidatesPath).catch(() => null);
  const mtime = st?.mtimeMs ?? 0;
  if (_harvestCache.mtime === mtime && _harvestCache.index) return _harvestCache.index;
  const h = await readJsonLenient(atsCandidatesPath, { meta: {}, sourceReport: [], candidates: [] });
  const bySource = new Map();
  for (const s of h.sourceReport ?? []) {
    const key = normalizeCompany(s.company, aliasMap);
    bySource.set(key, { ok: !s.error, error: s.error || "", provider: s.provider, ids: new Set((s.allInternalIds ?? []).map((x) => String(x).toLowerCase())) });
  }
  const links = new Set([...(h.candidates ?? []), ...(h.excluded ?? [])].map((c) => c.link).filter(Boolean));
  const index = {
    fetchedAt: h.meta?.fetchedAt || "",
    bySource,
    links,
    meta: {
      fetchedAt: h.meta?.fetchedAt || "",
      candidateCount: h.meta?.candidateCount ?? 0,
      primaryCount: h.meta?.primaryCount ?? 0,
      bridgeCount: h.meta?.bridgeCount ?? 0,
      excludedCount: h.meta?.excludedCount ?? 0,
      excludedByRule: h.meta?.excludedByRule ?? {},
      sourcesFailed: h.meta?.sourcesFailed ?? (h.sourceReport ?? []).filter((s) => s.error).map((s) => `${s.company}: ${s.error}`)
    }
  };
  _harvestCache = { mtime, index };
  return index;
}

// LIVE      — the posting's id or link is in today's harvest
// MISSING   — we harvest this employer directly and the id is gone: likely closed
// SOURCE_DOWN — we harvest this employer but its source failed today: unknown
// UNTRACKED — no harvest source for this employer (manual checks only)
// Only these providers list an employer's WHOLE board, so absence means closed. The
// others (Workday/Google/Goldman/Amazon queries, SuccessFactors filters) return search
// results, and a posting outside the query is not evidence of anything.
const FULL_BOARD_PROVIDERS = new Set(["greenhouse", "lever", "ashby", "smartrecruiters", "brassring"]);
// Stored ids are free text ("Lever 4e01…", "SIX ref 7835; URL id 1380295833"), so match
// on id-shaped tokens from both the id and the link: UUIDs and long digit runs.
function idTokens(...texts) {
  const out = new Set();
  for (const t of texts) {
    const s = String(t || "").toLowerCase();
    for (const m of s.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)) out.add(m[0]);
    for (const m of s.matchAll(/\d{6,}/g)) out.add(m[0]);
  }
  return out;
}
function linkHealthFor(role, index, aliasMap) {
  if (!index) return "UNTRACKED";
  if (role.link && index.links.has(role.link)) return "LIVE";
  const src = index.bySource.get(normalizeCompany(role.company, aliasMap));
  if (!src || src.provider === "jobsch") return "UNTRACKED";
  if (!src.ok) return "SOURCE_DOWN";
  const tokens = idTokens(role.internalId, role.link, role.sourceLink);
  if (!tokens.size) return "UNTRACKED";
  for (const t of tokens) if (src.ids.has(t)) return "LIVE";
  return FULL_BOARD_PROVIDERS.has(src.provider) ? "MISSING" : "UNTRACKED";
}

async function needsSponsorshipFlag() {
  const c = await loadCandidate();
  const brief = c.searchBrief ?? {};
  if (typeof brief.needsSponsorship === "boolean") return brief.needsSponsorship;
  return /must sponsor|needs? (visa )?sponsorship|no swiss work permit/i.test(String(brief.sponsorship || ""));
}

async function buildRoleMeta(roles) {
  const { resolve: resolveTier, aliasMap } = await tierResolver();
  const index = await harvestIndex(aliasMap);
  const needsSponsorship = await needsSponsorshipFlag();
  const out = {};
  for (const role of roles ?? []) {
    const t = resolveTier(role.company, { aggregator: /jobs\.ch|jobup\.ch/i.test(String(role.link || "")) });
    const region = regionOf(role.location);
    out[role.id] = {
      tier: t.tier,
      tierInferred: !t.known,
      bridge: t.bridge,
      swissHub: t.swissHub,
      tierNote: t.note,
      region,
      route: routeFor({ tier: t.tier, region, bridge: t.bridge, needsSponsorship }),
      linkHealth: linkHealthFor(role, index, aliasMap)
    };
  }
  return { roleMeta: out, harvest: index.meta, needsSponsorship };
}

// ---- Networking contacts (tracking/contacts.json, family-owned) ----

const CONTACT_STATUSES = ["TO_CONTACT", "MESSAGED", "REPLIED", "MEETING", "REFERRED", "DORMANT"];
const CONTACT_FIELDS = ["name", "company", "title", "relation", "linkedin", "email", "status", "lastContact", "nextStep", "nextDate", "roleIds", "notes"];

async function loadContacts() {
  return readJson(contactsPath, { meta: { version: 1 }, contacts: [] });
}

function cleanContact(input, existing = {}) {
  const out = { ...existing };
  for (const f of CONTACT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(input, f)) continue;
    if (f === "roleIds") {
      out.roleIds = (Array.isArray(input.roleIds) ? input.roleIds : String(input.roleIds || "").split(/[ ,;]+/))
        .map((x) => String(x).trim().toUpperCase()).filter((x) => /^R-\d{3,}$/.test(x));
      continue;
    }
    out[f] = String(input[f] ?? "").slice(0, 2000).trim();
  }
  if (!CONTACT_STATUSES.includes(out.status)) out.status = "TO_CONTACT";
  return out;
}

const upsertContact = (input) => withLock(contactsPath, async () => {
  const store = await loadContacts();
  const contacts = store.contacts ?? [];
  const now = new Date().toISOString();
  let saved;
  if (input.id) {
    const i = contacts.findIndex((c) => c.id === input.id);
    if (i === -1) throw new Error("Contact not found");
    saved = { ...cleanContact(input, contacts[i]), id: input.id, updatedAt: now };
    contacts[i] = saved;
  } else {
    if (!String(input.name || "").trim() && !String(input.company || "").trim()) throw new Error("A contact needs a name or a company");
    const max = contacts.reduce((m, c) => Math.max(m, Number(String(c.id || "").replace(/\D/g, "")) || 0), 0);
    saved = { ...cleanContact(input), id: `C-${String(max + 1).padStart(4, "0")}`, createdAt: now, updatedAt: now };
    contacts.push(saved);
  }
  store.contacts = contacts;
  store.meta = { ...(store.meta ?? {}), version: 1, updatedAt: now };
  await writeJsonAtomic(contactsPath, store);
  return saved;
});

const deleteContact = (id) => withLock(contactsPath, async () => {
  const store = await loadContacts();
  const before = (store.contacts ?? []).length;
  store.contacts = (store.contacts ?? []).filter((c) => c.id !== id);
  if (store.contacts.length === before) throw new Error("Contact not found");
  store.meta = { ...(store.meta ?? {}), updatedAt: new Date().toISOString() };
  await writeJsonAtomic(contactsPath, store);
});

async function loadBundle() {
  // Read before the data: if a file changes in between, the next poll reloads.
  const version = await dataVersion();
  const data = await readJson(dataPath, {
    meta: { version: 2, updatedAt: new Date().toISOString(), updatedBy: "dashboard-server", nextId: 1 },
    statusOptions: [],
    priorityOptions: [],
    linkStatusOptions: [],
    requestTypes: [],
    gmailUpdates: [],
    runSummaries: [],
    roles: []
  });
  const requests = await readJson(requestsPath, {
    meta: { version: 1, updatedAt: new Date().toISOString(), updatedBy: "dashboard-server" },
    requests: []
  });
  const c = await loadCandidate();
  const candidate = { appTitle: c.appTitle || "Job Search Dashboard", displayName: c.displayName || "", phone: c.phone || "", currentEmployer: c.currentEmployer || "" };
  // Current ATS source list (grouped by industry) so the "Companies searched" view can
  // render even for runs that predate the per-run snapshot.
  const searchedCompanies = await searchedCompaniesByCategory();
  const { roleMeta, harvest } = await buildRoleMeta(data.roles);
  const contacts = (await loadContacts()).contacts ?? [];
  return { version, data, requests, candidate, searchedCompanies, roleMeta, harvest, contacts, automation: await loadAutomation() };
}

// Change token for the browser's poll: the modification times of every file behind the
// page. A timestamp inside the JSON is not enough, because agents rewrite the files with
// their own tools and nothing makes them update it.
async function dataVersion() {
  const files = [dataPath, requestsPath, contactsPath, atsCandidatesPath, automationPath];
  return (await Promise.all(files.map((f) => stat(f).then((s) => s.mtimeMs, () => 0)))).join("-");
}

// Apply the browser's edits to the tracker as it is on disk now, then refresh the report.
const saveEdits = (incoming) => withLock(dataPath, async () => {
  const data = mergeDashboardEdits(await readJson(dataPath, { roles: [] }), incoming);
  data.meta = { version: 2, ...(data.meta ?? {}), updatedAt: new Date().toISOString(), updatedBy: "dashboard" };
  await writeJsonAtomic(dataPath, data);
  const { roleMeta } = await buildRoleMeta(data.roles);
  await writeFile(reportPath, generateMarkdown(data, roleMeta), "utf8");
});

// The employers whose ATS feeds the harvest pulls each run, grouped by industry,
// for the "companies searched" list in the latest-run view. Finance categories first.
const SEARCH_CATEGORY_ORDER = ["Banks", "Private Banks", "Hedge Funds", "Asset Managers", "Commodity Trading", "Insurance", "Crypto / Fintech", "Tech / AI"];
async function searchedCompaniesByCategory(london) {
  const cfg = await readJsonLenient(atsSourcesPath, { sources: [] });
  const groups = new Map();
  for (const s of [...(cfg.sources ?? []), ...(london === "all" ? cfg.londonSources ?? [] : [])]) {
    if (!s.company) continue;
    const cat = s.category || "Other";
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(s.company);
  }
  const rank = (cat) => { const i = SEARCH_CATEGORY_ORDER.indexOf(cat); return i === -1 ? SEARCH_CATEGORY_ORDER.length : i; };
  return [...groups.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
    .map(([category, companies]) => ({ category, companies }));
}

// Which of the four optional run steps are enabled (default all on).
function normalizePhases(p) {
  const x = p || {};
  return {
    search: x.search !== false,
    verify: x.verify !== false,
    email: x.email !== false,
    review: x.review !== false
  };
}

const addRequest = (payload) => withLock(requestsPath, async () => {
  const requests = await readJson(requestsPath, { meta: { version: 1 }, requests: [] });
  const now = new Date().toISOString();
  const request = {
    id: `REQ-${now.replace(/[-:.TZ]/g, "").slice(0, 17)}-${Math.random().toString(36).slice(2, 6)}`,
    createdAt: now,
    status: "OPEN",
    type: payload.type,
    assignedTo: payload.assignedTo ?? "",
    title: payload.title ?? "",
    notes: payload.notes ?? "",
    createdBy: "dashboard",
    ...normalizeScope(payload),
    phases: normalizePhases(payload.phases)
  };
  requests.requests = [request, ...(requests.requests ?? [])];
  requests.meta = { ...(requests.meta ?? {}), updatedAt: now, updatedBy: "dashboard" };
  await writeJsonAtomic(requestsPath, requests);
  return request;
});

const updateRequest = (requestId, patch) => withLock(requestsPath, async () => {
  const requests = await readJson(requestsPath, { meta: { version: 1 }, requests: [] });
  let updated = null;
  requests.requests = (requests.requests ?? []).map((request) => {
    if (request.id !== requestId) return request;
    updated = { ...request, ...patch };
    return updated;
  });
  requests.meta = { ...(requests.meta ?? {}), updatedAt: new Date().toISOString(), updatedBy: "dashboard-runner" };
  await writeJsonAtomic(requestsPath, requests);
  return updated;
});

function agentForRequest(type) {
  if (type === "CLAUDE_FULL_RUN") return "claude";
  if (type === "CODEX_FULL_RUN") return "codex";
  return "";
}

function promptForRequest(request, agent, candidate) {
  const notes = request.notes?.trim() || "(none)";
  const hasNotes = notes !== "(none)";
  const brief = candidate.searchBrief || {};
  const scope = normalizeScope(request);
  const locationScope = locationScopeText(scope, { currentEmployer: candidate.currentEmployer, hasNotes });
  const harvestCommand = `node dashboard/scripts/fetch_ats.mjs --london=${scope.london}`;
  const phases = request.phases || {};
  const doSearch = phases.search !== false;
  const doVerify = phases.verify !== false;
  const doEmail = phases.email !== false;
  const doReview = phases.review !== false;

  const intro = "Run a job-search maintenance pass. The full rubric, source list, and field definitions live in workflows/search_session.md and prompts/job_search_prompt.md — read them; this is a summary, not a replacement.";
  const scopeRank = hasNotes
    ? "hard filter — overrides the location wording in workflows/search_session.md, prompts/job_search_prompt.md, and config/candidate.json, but NOT the PRIORITY INSTRUCTION above"
    : "hard filter — overrides the location wording in workflows/search_session.md, prompts/job_search_prompt.md, and config/candidate.json";
  const scopeLine = `LOCATION SCOPE FOR THIS RUN (${scopeRank}): ${locationScope}`;
  const enabledSteps = [
    doSearch && "SEARCH for new roles",
    doVerify && "RE-VERIFY the active roles (rotating slice)",
    doEmail && "CHECK EMAIL for recruiter replies and update statuses",
    doReview && "SELF-REVIEW your new finds"
  ].filter(Boolean);
  const stepsBanner = `STEPS ENABLED FOR THIS RUN — do ONLY these and skip anything not listed (the family unchecked the rest in the run popup): ${enabledSteps.length ? enabledSteps.join("; ") : "none of the optional steps"}. You must ALWAYS finish with the run-summary step regardless.`;

  const discoveryBlock = [
    `DISCOVERY (find NEW leads for the dashboard). Start from the ATS harvest at tracking/ats_candidates.json: a pre-fetched, NON-bot-blocked list of live postings pulled from employer ATS JSON APIs and the Swiss job boards. Each candidate has company, role, location, internalId, direct link, AND a \`description\` field with the job-description text (and sometimes \`comp\`). USE THE description FIELD to score fit, detect the required language, extract pros/cons and the salary, and write fitRiskSummary — you do NOT need to web-fetch the posting when the description is present (this avoids 403s and saves context). A long description keeps its START and its END with the middle replaced by '[… middle of description elided …]' — the end is kept on purpose because required years, language demands and work-authorization notes live there, so read PAST the marker before judging level/language/permit, and never treat the marker itself as a missing requirement. If the harvest is missing or stale (meta.fetchedAt older than today), run \`${harvestCommand}\` first. \n\nTRIAGE ORDER — THIS IS THE POINT OF THE FILE. Rows are sorted primary-region first, then by \`fitScore\`, so the developer-first roles are at the TOP and the ops/consultancy volume is at the bottom. Work top-down. \`isNew:true\` marks a posting that was NOT in the previous harvest (\`meta.newCount\` counts them) — TRIAGE THOSE FIRST, they are the roles the family has never seen. \`priorVerdict\` means an agent already decided this exact posting: do NOT re-litigate a REJECTED row unless its title or description has actually changed since \`priorDate\` — skip it and spend the budget on new rows. That file is the ONLY thing standing between you and re-reading hundreds of rows you already rejected last run. \n\nRECORD YOUR DECISIONS. After triage, write every candidate you REJECTED this run to tracking/candidate_decisions.json, keyed by the row's \`key\` field: {"<key>": {"verdict": "REJECTED", "reason": "<short reason>", "date": "YYYY-MM-DD"}}. Use "LOGGED" with the roleId for ones you added to roles[]. MERGE into the existing object, never overwrite it. Skipping this step means the next run repeats your work. \n\n\`tags\` are deterministic HINTS, not verdicts — developer-first, senior, ops-shaped, consultancy, language-bar (German/French required), german-only (ad written entirely in German), contract (external payroll), weak-language (C++/C#), aggregator. They set the queue order; the rubric still decides. A tag is never on its own a reason to reject — EXCEPT the rubric itself excludes German-only ads: skip any posting written entirely in German unless it explicitly says German is not required (german-only already honors such a statement, but confirm by reading the ad, and apply the same rule to untagged or web-found postings). \n\nAGGREGATOR ROWS (\`sourceType:"aggregator"\`, from jobs.ch/jobup.ch) are the ONLY route to employers whose own ATS we cannot fetch — Pictet, Vontobel, Zurich Insurance and much of the Swiss mid-market. Their \`link\` is a job-board URL, not an employer career page. This is a deliberate, family-approved exception to the direct-link rule: LOG them anyway, with linkStatus UNVERIFIED and a statusNote saying the employer-site link is unresolved, then upgrade the link when you locate the employer's own posting. Do NOT discard an aggregator row for lacking an employer-site link. \n\nOnly AFTER working the harvest, use a SMALL number of targeted web searches to fill specific gaps. NOTE: WebFetch is frequently 403-blocked by ATS/career sites — when a page is blocked, prefer the ATS JSON API (extend dashboard/scripts/ats_sources.json with the employer's slug and re-run the harvester) rather than giving up on the role.`,
    "",
    "CONTEXT BUDGET (hard rule — a previous run CRASHED by running ~69 web searches until it ran out of context). Because the harvest already contains hundreds of real candidates, ad-hoc web searching must be SPARING: aim for at most ~15 web searches this run, and NEVER fetch/paste full page bodies — extract only the few fields you need (title, location, id, link) and discard the rest. If you notice your context growing large, STOP searching immediately and finalize: write what you have to tracking/search_results.json and end cleanly. A COMPLETED run with fewer roles is far better than a crash that loses everything.",
    "",
    "TWO-TIER LOGGING — DO NOT DISCARD A REAL FIND JUST BECAUSE YOU COULD NOT FETCH ITS PAGE. The bar to LOG a candidate (status NEW) is lower than the bar to RECOMMEND it. If a role is a genuine fit but its apply page is bot-blocked/unfetchable, still log it as NEW with linkStatus UNVERIFIED and say so in statusNote (e.g. 'real fit from ATS harvest / search; apply page 403 to fetch — needs human/Codex verification'). Only roles whose direct employer/ATS page you actually confirmed live get linkStatus VERIFIED or DIRECT. Reserve OMIT for genuine non-fits, not for verification gaps — surfacing an unverified real fit beats showing the family nothing."
  ].join("\n");

  // Employers that no adapter can reach still have tracked roles, and re-checking them
  // from memory made the pass non-deterministic. The list and its per-employer gotchas
  // live in dashboard/scripts/ats_sources.json under _MANUAL_CHECKS.
  const manualChecks = "MANUAL CHECKS (employers that are NOT in the harvest): read the `_MANUAL_CHECKS` array in dashboard/scripts/ats_sources.json and work it as a checklist this run. Each entry names the employer, why it cannot be harvested, the URL, and the specific trap to avoid. Absence from the ATS harvest is NEVER evidence about these employers. State in the run summary which ones you checked and what you found.";

  const verifyBlock = "RE-VERIFICATION (rotating slice, NOT all roles every run). Re-verify and re-review the active (NEW/OPEN) roles that are (a) stalest — lastUpdate more than 7 days ago — or (b) carry a family comment. For each: confirm the posting still exists, re-check fit/level/location/language/sponsorship, update linkStatus/fitRiskSummary, set ARCHIVED for postings that are gone, and answer any family comment in statusNote. You need not re-fetch every single role if it was verified in the last few days — spend the saved budget on discovery. THEN demote prior NEW roles to OPEN — but ONLY if their createdDate is more than 7 days ago. Roles added within the last 7 days should stay as NEW; they are still 'fresh finds' and the family needs time to review them. (NEW means 'recently added'; OPEN means 'active but no longer new'.)";

  const commonRules = [
    "FAMILY COMMENTS: treat the comments field on existing roles as standing guidance (e.g. 'Google usually rejects me' => deprioritize, but a clearly different team is still in scope); apply them this pass and distill durable ones into memory/agent_memory.md or memory/improvements.md.",
    "DEDUPE: cross-check every candidate against roles[] by company+role+internalId; never re-add something already present, applied to, or rejected for the same role — update the existing row instead.",
    "EMPLOYER TIER DECIDES THE ROUTE (cold applications to Swiss domestic employers usually stop at the permit screen). Every harvest row carries `employerTier` (A = sponsors third-country hires routinely, IO = international organisation outside the quota system, B = sponsors selectively, C = rarely sponsors) and `route`. When the candidate needs a Swiss permit: Tier A/IO Swiss roles are the priority and may be HIGH; Tier B roles are at most MEDIUM and nextAction must say 'find a referral or recruiter first'; Tier C roles are LOW unless the posting explicitly offers sponsorship, and nextAction must say 'warm intro only — do not cold-apply'. Never write 'large bank, likely sponsors' — tier is the evidence. If you learn something about an employer's sponsorship (explicit ad text, recruiter reply), update its entry in dashboard/scripts/employer_tiers.json.",
    "HARD EXCLUSIONS: `excluded[]` in the harvest holds rows a family rule removed (permit-required, german-only, fixed-term, too many required years, people-manager title, ATS-closed), each with `reasons`. Do not log them. Only if you read one and the rule clearly misfired may you log it — and then say so in the run summary's issues[].",
    "STATUS NOTES ARE FOR HUMANS: statusNote is ONE or TWO plain sentences (max ~300 characters) on the current state and the next step. No run ids, no 'Found-by', no review-protocol labels, no history log. If something needs a longer record, put it in memory/agent_memory.md.",
    `RUBRIC (summary; full version in workflows/search_session.md): Level ${brief.levelFilter || "Senior/Lead/Staff/Principal/EM/VP"}. Developer-first hands-on engineering, OR applied LLM/agentic product/platform work. EXCLUDE DevOps/SRE/infra/MLOps/model-serving (K8s ops, Terraform/Ansible IaC, observability/on-call, vLLM/Triton/KServe serving). LANGUAGE: the candidate is strong in ${brief.strongLanguages || "the languages in config/candidate.json"}; exclude/downgrade roles demanding ${brief.weakLanguages || "a non-core language"} at hard senior depth with no ramp-up. LOCATION: obey the LOCATION SCOPE FOR THIS RUN stated near the top of this prompt exactly — do not deviate from it. SPONSORSHIP: ${brief.sponsorship || "confirm the employer sponsors if a permit is needed"}.`,
    `CURRENT EMPLOYER (${candidate.currentEmployer || "the candidate's current employer"}): ${candidate.currentEmployerExclusion || "Roles at the current employer in scope locations are fine as standard external applications; do not use its internal mobility platform and do not surface the candidate's own current role or team."}`,
    "For each new/updated role set company, role, internalId, location, link, status, statusNote, priority, linkStatus (VERIFIED/DIRECT/SEARCH/UNVERIFIED/STALE), salaryRange, pros, cons, fitRiskSummary, nextAction. ALWAYS provide salaryRange — a concrete comp range in local currency (CHF/EUR/GBP); if the posting does not state one, give a market estimate for the role+level+location and append ' (est.)'. pros = ARRAY of 3-6 short concrete strengths/match points for the candidate; cons = ARRAY of gaps/risks/concerns (e.g. 'C++ primary', 'startup — sponsorship unclear', 'under-levels a VP'). Keep fitRiskSummary as a one-line headline verdict. New finds get status NEW with id from meta.nextId (increment it)."
  ].join("\n");

  const inbox = candidate.monitoredInbox || "the monitored inbox in config/candidate.json";
  const emailTask = [
    // Eight consecutive runs spent their whole email step searching a mailbox that
    // structurally cannot hold the job mail, then reported the same finding. Check the
    // binding FIRST and bail cheaply, so the budget goes to discovery instead.
    `EMAIL STATUS UPDATE. PREFLIGHT FIRST — do this before any other email work: the monitored inbox is ${inbox}. Run one search whose results expose the recipient address and confirm the connected mailbox IS ${inbox}. If the connector is bound to a DIFFERENT account, STOP the email step immediately: make no status changes, do not keep searching for job mail that cannot be there, and record in the run summary's issues[] the exact bound address, the expected address, and that this is an account-binding problem needing a human to either connect ${inbox} or forward its mail to the bound account. Then spend the remaining budget on discovery/verification instead. Do NOT report a clean email step when the mailbox was wrong.`,
    "If the binding is correct: update roles from recruiter replies, mapping each reply to the correct role by its permanent R-#### id and exact internalId/date. On confirmed application receipt/interview/offer set base status APPLIED; on confirmed employer rejection set base status DECLINED (statusNote: rejected by employer). ALSO record how far the process got in the role's `stage` field — one of SCREEN (recruiter/phone screen), ASSESSMENT (coding test / online assessment), INTERVIEW, FINAL, OFFER — from real evidence only; never lower a stage the family set. The dashboard's Pipeline view measures conversion from these. Set these ONLY from real evidence; they lock the family's Applied/Reject checkbox. Never set base DECLINED for a family 'not interested' decision. If Gmail access is unavailable at all, note that in the log and do not guess."
  ].join("\n");
  const selfReview = "SELF-REVIEW your OWN new finds critically — this is a SOLO run, there is no second model, so be your own harshest critic: try to DISQUALIFY weak fits and dead links, re-check level/location/skills/sponsorship and link liveness, and set status DECLINED or ARCHIVED with a clear reason where warranted. Do NOT set peerReviewed=true (that flag means the OTHER model reviewed it; a solo run cannot earn it).";
  const runSummary = "FINALLY, push ONE run-summary object to the END of the runSummaries[] array in tracking/search_results.json (use push / spread [...existing, newEntry] — do NOT prepend or insert at the start) describing THIS run HOLISTICALLY (the dashboard renders it as four sections: What changed / Issues / Market / Suggestions): {date (YYYY-MM-DD), agent, requestId, newRoles, archived, removed, prioritiesShifted (count of roles whose priority you changed this run), emails:{applications,replies,rejections,interviews}, changes (ARRAY of short human-readable bullets of what MATERIALLY changed — e.g. 'Added 4 Zurich roles (Google, Mistral, On)', 'Raised QRT R-0042 to HIGH', 'Archived 2 filled CFM roles', 'Declined Citi — employer rejection'), issues (ARRAY of problems hit this run — e.g. 'Could not read UBS jobs: Brassring bot-blocked', 'Swiss Re behind Cloudflare'; [] if none), marketNotes (short text: overall state of the markets searched — demand, who is hiring, gaps), highlights (short text: the strongest new roles/actions), suggestions (ARRAY of concrete ideas to improve the PROCESS or the SEARCH — e.g. \"Add employer X's ATS slug to ats_sources.json\", 'Loosen the language filter for adjacent-language roles', 'Set a job alert for a key employer to the monitored inbox')}. Use real counts; use 0 or [] when nothing applies; keep each array concise (<=6 items).";

  const taskParts = [intro, "", scopeLine, "", stepsBanner, ""];
  if (doSearch) taskParts.push(discoveryBlock, "");
  if (doVerify) taskParts.push(verifyBlock, "", manualChecks, "");
  if (doSearch || doVerify) taskParts.push(commonRules, "");
  if (doEmail) taskParts.push(emailTask, "");
  if (doReview) taskParts.push(selfReview, "");
  taskParts.push(runSummary);
  const soloRun = taskParts.join("\n");
  const typeInstructions = new Map([
    ["CLAUDE_FULL_RUN", soloRun],
    ["CODEX_FULL_RUN", soloRun]
  ]);

  const priorityBlock = hasNotes
    ? `========================================================
PRIORITY INSTRUCTION FROM THE FAMILY FOR THIS RUN
========================================================
${notes}

This is the family's explicit instruction for THIS run and takes precedence
over the default scope below wherever they conflict — INCLUDING the LOCATION
SCOPE line. If it names a location that the location scope does not list, that
location is in scope for this run; do not skip it as out-of-scope. If it names
specific companies, locations, or role types, NARROW this run to focus on them
first (you may still do the standard re-verify/dedupe bookkeeping).

Begin your final run summary by stating how you addressed this instruction, and
put that same statement in the FIRST entry of the summary's changes[] array. If
it produced no roles, say so explicitly and say what you searched and rejected —
a null result must be visible on the dashboard, not silent.
========================================================

`
    : "";

  return `You are ${agent} running from the local ${candidate.fullName || "candidate's"} job-search dashboard.

Request ID: ${request.id}
Request type: ${request.type}
Title: ${request.title}

${priorityBlock}Task:
${typeInstructions.get(request.type) ?? "Read the dashboard request and handle it conservatively."}

Required workflow:
1. Work in this repository: ${root}
2. Read AGENTS.md, CLAUDE.md if relevant, workflows/search_session.md, prompts/job_search_prompt.md, tracking/search_results.json, and tracking/dashboard_requests.json before changing anything.
3. Data model: tracking/search_results.json is the SINGLE source of truth. One roles[] array; each role has a permanent id (R-####, from meta.nextId — increment it for new roles). The agent sets the base status: NEW (added this search), OPEN (active), ARCHIVED (dead/30+ idle), and — ONLY from confirmed email evidence — APPLIED (application seen) or DECLINED (employer rejection). Base APPLIED/DECLINED lock the family's Applied/Reject checkbox, so never set them without evidence and never use DECLINED for a family decision. The family owns userApplied, userRejected, and comments (do NOT set or overwrite these; use comments as guidance). Re-verify active (NEW/OPEN) roles on a ROTATING SLICE — roles that are stalest (lastUpdate > 7 days) or carry a family comment. Roles verified in the last few days can be trusted; spend the saved budget on discovery. The displayed status is derived: userRejected or base DECLINED => Declined; userApplied or base APPLIED => Applied; base ARCHIVED or 30+ idle days => Archived; else NEW/OPEN. Put reasons/details in statusNote. Do NOT recreate the old results/applications split, manual* fields, or tracking/leads.md / tracking/applications.md (retired).
4. Preserve family decisions: never overwrite userApplied, userRejected, or comments. Do not flip an OPEN role they have engaged with to ARCHIVED without reason.
5. Update tracking/search_results.json only; reports/search_results.md is generated and must not be hand-edited.
6. Add a short note to tracking/dashboard_requests.json for this request if there is important context. The dashboard runner marks process completion from the exit code.
7. Do not apply to jobs, send emails, or contact recruiters unless the human explicitly asked for that exact action.

Be thorough and prioritize good match quality over quantity.`;
}

async function runSpecForRequest(request) {
  const agent = agentForRequest(request.type);
  const cfg = await loadAgentConfig();
  const candidate = await loadCandidate();
  if (agent === "codex") {
    return {
      agent,
      command: codexCli,
      model: cfg.codex.model,
      effort: cfg.codex.effort,
      args: [
        "--search",
        "--ask-for-approval",
        "never",
        "exec",
        ...(cfg.codex.model ? ["--model", cfg.codex.model] : []),
        "-c",
        `model_reasoning_effort=${cfg.codex.effort}`,
        "--cd",
        root,
        "--sandbox",
        "workspace-write",
        "--skip-git-repo-check",
        promptForRequest(request, agent, candidate)
      ]
    };
  }
  if (agent === "claude") {
    return {
      agent,
      command: claudeCli,
      model: cfg.claude.model,
      effort: cfg.claude.effort,
      args: [
        "-p",
        "--model",
        cfg.claude.model,
        "--effort",
        cfg.claude.effort,
        "--permission-mode",
        "acceptEdits",
        promptForRequest(request, agent, candidate)
      ]
    };
  }
  return null;
}

async function startRequestProcess(request) {
  const spec = await runSpecForRequest(request);
  if (!spec) return { running: request, completion: Promise.resolve(request) };

  await mkdir(runLogDir, { recursive: true });
  const logName = `${request.id}-${spec.agent}.log`;
  const logPath = resolve(runLogDir, logName);
  const relativeLogPath = `reports/agent_runs/${logName}`;
  const startedAt = new Date().toISOString();

  const running = await updateRequest(request.id, {
    status: "RUNNING",
    assignedTo: spec.agent,
    startedAt,
    logPath: relativeLogPath,
    model: spec.model || "",
    effort: spec.effort || "",
    finishedAt: "",
    exitCode: null,
    signal: "",
    error: ""
  });

  const log = createWriteStream(logPath, { flags: "a" });
  log.write(`Agent run started: ${startedAt}\n`);
  log.write(`Request: ${request.id} ${request.type}\n`);
  log.write(`Command: ${spec.command} ${spec.args.slice(0, -1).join(" ")} [prompt]\n\n`);

  const child = spawn(spec.command, spec.args, {
    cwd: root,
    env: { ...process.env, FORCE_COLOR: "0" },
    stdio: ["ignore", "pipe", "pipe"]
  });

  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });

  const completion = new Promise((resolveCompletion) => {
    let settled = false;

    // A hung agent otherwise pins the request at RUNNING forever, and a RUNNING row
    // cannot be retried. Runs normally take 8-20 minutes; this is a backstop, not a
    // budget. SIGTERM first so the agent can flush its writes, SIGKILL if it ignores us.
    const killTimer = setTimeout(() => {
      if (settled) return;
      log.write(`\nAgent run exceeded ${Math.round(AGENT_TIMEOUT_MS / 60000)} min — terminating.\n`);
      child.kill("SIGTERM");
      setTimeout(() => { if (!settled) child.kill("SIGKILL"); }, 15000).unref?.();
    }, AGENT_TIMEOUT_MS);
    killTimer.unref?.();

    child.on("error", async (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      const finishedAt = new Date().toISOString();
      log.write(`\nAgent run failed to start: ${error.message}\n`);
      log.end();
      const failed = await updateRequest(request.id, {
        status: "FAILED",
        finishedAt,
        error: error.message
      });
      resolveCompletion(failed ?? request);
    });

    child.on("close", async (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      const finishedAt = new Date().toISOString();
      log.write(`\nAgent run finished: ${finishedAt}\n`);
      log.write(`Exit code: ${code}; signal: ${signal ?? ""}\n`);
      log.end();
      const finished = await updateRequest(request.id, {
        status: code === 0 ? "COMPLETED" : "FAILED",
        finishedAt,
        exitCode: code,
        signal: signal ?? ""
      });
      resolveCompletion(finished ?? request);
    });
  });

  return { running: running ?? request, completion };
}

async function runRequestAndWait(request) {
  const { completion } = await startRequestProcess(request);
  return completion;
}

// Step 0 of every pipeline run: refresh the ATS candidate harvest. This is plain
// HTTP against employer ATS JSON APIs (not bot-blocked like WebFetch), so the search
// agents start from a list of real, live postings instead of fighting 403 pages.
// Non-fatal: if it fails the agents can still run the harvester themselves.
async function runHarvester(parentId, london) {
  await mkdir(runLogDir, { recursive: true });
  const logPath = resolve(runLogDir, `${parentId}-harvest.log`);
  const log = createWriteStream(logPath, { flags: "a" });
  log.write(`ATS harvest started: ${new Date().toISOString()}\n`);
  return new Promise((resolveHarvest) => {
    const child = spawn(process.execPath, [resolve(__dirname, "scripts/fetch_ats.mjs"), `--london=${london}`], {
      cwd: root,
      env: { ...process.env, FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.on("error", (error) => {
      log.write(`\nATS harvest failed to start: ${error.message}\n`);
      log.end();
      resolveHarvest({ ok: false });
    });
    child.on("close", (code) => {
      log.write(`\nATS harvest finished: ${new Date().toISOString()} (exit ${code})\n`);
      log.end();
      resolveHarvest({ ok: code === 0 });
    });
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
  const target = resolve(publicDir, `.${pathname}`);
  if (!target.startsWith(publicDir)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  const type = contentTypes.get(extname(target)) ?? "application/octet-stream";
  const stream = createReadStream(target);
  stream.on("error", () => {
    res.writeHead(404);
    res.end("Not found");
  });
  stream.on("open", () => res.writeHead(200, { "content-type": type }));
  stream.pipe(res);
}

async function serveRequestLog(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const requestId = url.searchParams.get("id");
  const requests = await readJson(requestsPath, { requests: [] });
  const request = (requests.requests ?? []).find((item) => item.id === requestId);
  if (!request?.logPath) {
    sendJson(res, 404, { ok: false, error: "Log not found" });
    return;
  }

  const target = resolve(root, request.logPath);
  if (!target.startsWith(runLogDir)) {
    sendJson(res, 403, { ok: false, error: "Forbidden" });
    return;
  }

  const stream = createReadStream(target);
  stream.on("error", () => {
    sendJson(res, 404, { ok: false, error: "Log not found" });
  });
  stream.on("open", () => res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }));
  stream.pipe(res);
}

// ---- Cover-letter generation ----
// The candidate profile is loaded from config/candidate.json via loadCandidate().

// Find the harvested job-description text for a role (matched by link or company+role).
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function decodeEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(Number(n)); } catch { return ""; } })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ""; } });
}

// Crude but robust HTML -> readable text (keeps paragraph/list breaks, drops markup).
function htmlToText(html) {
  let t = String(html || "");
  t = t.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");
  t = t.replace(/<\/(p|div|li|h[1-6]|tr|ul|ol|section|article)>/gi, "\n").replace(/<br\s*\/?>/gi, "\n").replace(/<li[^>]*>/gi, "• ");
  t = t.replace(/<[^>]+>/g, " ");
  t = decodeEntities(t);
  return t.replace(/[ \t\f\v]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Most ATS embed a schema.org JobPosting with a clean `description` field.
function jdFromJsonLd(html) {
  const re = /<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    let data;
    try { data = JSON.parse(m[1].trim()); } catch { continue; }
    const items = Array.isArray(data) ? data : (Array.isArray(data["@graph"]) ? data["@graph"] : [data]);
    for (const it of items) {
      if (!it || typeof it !== "object") continue;
      const type = it["@type"];
      const isJob = Array.isArray(type) ? type.includes("JobPosting") : type === "JobPosting";
      if (isJob && it.description) return htmlToText(String(it.description));
    }
  }
  return "";
}

function extractJd(html) {
  const fromLd = jdFromJsonLd(html);
  if (fromLd && fromLd.length >= 200) return fromLd.slice(0, 6000);
  return htmlToText(html).slice(0, 6000);
}

// The real employer/ATS posting to fetch — skip Gmail permalinks and login-walled aggregators.
function bestPostingUrl(role) {
  for (const u of [role.link, role.sourceLink]) {
    if (u && /^https?:\/\//i.test(u) && !/mail\.google\.com|\/mail\/|linkedin\.com|glassdoor\./i.test(u)) return u;
  }
  return "";
}

async function fetchJdViaHttp(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, { headers: { "user-agent": BROWSER_UA, accept: "text/html,application/xhtml+xml" }, redirect: "follow", signal: controller.signal });
    if (!res.ok) return "";
    const ct = res.headers.get("content-type") || "";
    if (!/html|json|text|xml/i.test(ct)) return "";
    return extractJd(await res.text());
  } finally { clearTimeout(timer); }
}

// Fallback for JS-heavy postings (Workday, SPA boards) that return little over plain HTTP.
async function fetchJdViaBrowser(url) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ userAgent: BROWSER_UA });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });
    await page.waitForTimeout(1500);
    const html = await page.content();
    const fromLd = jdFromJsonLd(html);
    if (fromLd && fromLd.length >= 200) return fromLd.slice(0, 6000);
    const bodyText = await page.evaluate(() => {
      for (const s of ["main", "[role=main]", "article", ".job-description", ".posting", "#content", "body"]) {
        const el = document.querySelector(s);
        if (el && el.innerText && el.innerText.trim().length > 200) return el.innerText;
      }
      return document.body ? document.body.innerText : "";
    });
    return htmlToText(bodyText).slice(0, 6000);
  } finally { await browser.close(); }
}

async function fetchLiveJobDescription(url) {
  const viaHttp = await fetchJdViaHttp(url).catch(() => "");
  if (viaHttp && viaHttp.length >= 400) return viaHttp;
  const viaBrowser = await fetchJdViaBrowser(url).catch(() => "");
  if (viaBrowser && viaBrowser.length >= 200) return viaBrowser;
  return viaHttp || viaBrowser || "";
}

// Best available job description: prefer the harvested copy; otherwise fetch the live posting.
async function findJobDescription(role) {
  const bundle = await readJsonLenient(atsCandidatesPath, { candidates: [] });
  const cands = bundle.candidates ?? [];
  const byLink = role.link && cands.find((c) => c.link === role.link);
  const byId = role.internalId && cands.find((c) => String(c.internalId) === String(role.internalId));
  const byName = cands.find((c) => c.company === role.company && c.role === role.role);
  const harvested = ((byLink || byId || byName)?.description || "").trim();
  if (harvested.length >= 200) return { text: harvested, source: "harvest" };

  const url = bestPostingUrl(role);
  if (url) {
    const live = await fetchLiveJobDescription(url).catch(() => "");
    if (live && live.length >= 200) return { text: live, source: "live" };
  }
  return { text: harvested, source: harvested ? "harvest" : "" };
}

// Short networking messages for one role: the warm route which often matters
// more than the application itself for a candidate who needs a permit.
function buildOutreachPrompt(role, jd, notes, candidate, { meta, contacts }) {
  const region = meta?.region || "OTHER";
  const auth = candidate.workAuthorization || candidate.searchBrief?.sponsorship || "";
  const named = (contacts ?? []).filter((c) => c.name);
  const lines = [
    "You are drafting short, real networking messages for the candidate below, about ONE specific role. Output ONLY the messages, each under its label, ready to paste. No preamble, no commentary.",
    "",
    `CANDIDATE: ${candidate.profile}`,
    auth ? `WORK AUTHORISATION (state accurately, never overclaim): ${auth}` : "",
    "",
    `ROLE: ${role.company} — ${role.role}${role.location ? ` (${role.location})` : ""}. Link: ${bestPostingUrl(role) || role.link || "n/a"}`,
    meta?.swissHub ? `EMPLOYER'S SWISS HUB: ${meta.swissHub}` : "",
    "",
    "JOB DESCRIPTION (pick the ONE or TWO things that matter most to this team):",
    jd ? jd.slice(0, 6000) : "(not available — rely on title and company)",
    "",
    named.length
      ? `KNOWN CONTACTS AT THIS COMPANY (address message A to the first one, using their relation to the candidate): ${named.map((c) => `${c.name}${c.title ? `, ${c.title}` : ""}${c.relation ? ` (relation: ${c.relation})` : ""}`).join("; ")}`
      : "NO KNOWN CONTACT at this company: write message A for a second-degree connection or alumnus (ex-colleague / university alumni), with [Name] as a placeholder.",
    "",
    "WRITE THREE MESSAGES:",
    "A) REFERRAL ASK (LinkedIn message or email, max 900 characters): ask whether they would be willing to refer the candidate or point to the hiring manager. One concrete reason the candidate fits THIS team. Make it easy to say yes (offer to send CV + a two-line blurb they can forward).",
    "B) HIRING-MANAGER CONNECTION NOTE (LinkedIn connection note, STRICT max 300 characters including spaces): one specific hook about their team's work + the candidate's most relevant credential.",
    "C) RECRUITER EMAIL (subject line + max 1,200 characters): role, 2-3 strongest matching facts with numbers, availability, and a one-line work-authorisation statement.",
    "",
    region === "CH"
      ? "SWITZERLAND ROLE: in B and C mention the relocation to Switzerland and the work-authorisation line once, calmly, as a solved logistics point (take the wording from WORK AUTHORISATION above). Do not apologise for it."
      : region === "LONDON"
      ? "LONDON ROLE: no Swiss permit is involved. Do NOT mention any plan to move to Switzerland — this is a London application. State the right to work in the UK only if WORK AUTHORISATION above supports it."
      : "EU ROLE: mention relocation briefly; take the work-authorisation wording from WORK AUTHORISATION above.",
    "",
    "STYLE: plain, specific, human, slightly understated. No 'I hope this finds you well', no 'passionate', 'excited', 'leverage', 'spearhead', no em dashes or en dashes. Use real numbers from the profile only — never invent facts.",
    notes && notes.trim() ? `\nEXTRA INSTRUCTIONS FROM THE FAMILY: ${notes.trim()}` : ""
  ];
  return lines.filter((l) => l !== "").join("\n");
}

function buildCoverLetterPrompt(role, jd, questions, paragraphs, notes, candidate) {
  const asList = (v) => Array.isArray(v) ? v.filter(Boolean).map(String) : (v ? [String(v)] : []);
  const facts = [];
  if (role.location) facts.push(`Location: ${role.location}`);
  if (role.salaryRange) facts.push(`Compensation: ${role.salaryRange}`);
  if (role.fitRiskSummary) facts.push(`Fit assessment (our internal read, use as guidance, do not quote): ${role.fitRiskSummary}`);
  const pros = asList(role.pros); if (pros.length) facts.push(`Strengths to lean on: ${pros.join("; ")}`);
  const cons = asList(role.cons); if (cons.length) facts.push(`Gaps to handle carefully (do not overclaim): ${cons.join("; ")}`);
  const postingUrl = bestPostingUrl(role) || role.link || "";

  const lines = [
    "You are writing a real job application for the candidate below. Output ONLY the final text the candidate will submit — no preamble, no markdown headings, no 'Here is', no notes to the reader.",
    "",
    `CANDIDATE: ${candidate.profile}`,
    `(You may also read config/candidate.json and the CV at ${candidate.cvPath || "the candidate's CV path"} if accessible for more detail — but do NOT invent facts.)`,
    "",
    `ROLE: ${role.company} — ${role.role}${role.location ? ` (${role.location})` : ""}.${postingUrl ? ` Link: ${postingUrl}` : ""}`,
    "",
    "WHAT WE KNOW ABOUT THIS ROLE (use it to tailor the writing; do not quote our internal notes verbatim and do not invent facts beyond it):",
    facts.length ? facts.map((f) => `- ${f}`).join("\n") : "- (nothing beyond the title, company, and location above)",
    "",
    "JOB DESCRIPTION (the single most important input — tailor everything to what it actually asks for):",
    jd ? jd : "(could not retrieve the full posting — rely on the role title, company, location, and the role facts above)",
    ""
  ];
  const qs = Array.isArray(questions) ? questions.filter((q) => q && q.question && q.question.trim()) : [];
  if (qs.length) {
    lines.push(
      "This application asks the specific questions below. Answer EACH ONE in first person, tailored to THIS role and the candidate's real experience. Label each answer with its question. Use approximately the requested number of paragraphs for each:"
    );
    qs.forEach((q, i) => {
      const p = Number(q.paragraphs) > 0 ? Number(q.paragraphs) : (Number(paragraphs) > 0 ? Number(paragraphs) : 2);
      lines.push(`${i + 1}. ${q.question.trim()}  (~${p} paragraph${p === 1 ? "" : "s"})`);
    });
  } else {
    const p = Number(paragraphs) > 0 ? Number(paragraphs) : 3;
    lines.push(`Write a cover letter of approximately ${p} paragraph${p === 1 ? "" : "s"}, in first person, addressed to the hiring team, tailored to this role.`);
  }
  lines.push(
    "",
    "A paragraph means 3-5 sentences — size each answer/section accordingly.",
    "STYLE: confident, specific, concrete (cite real achievements — trading-systems scale, AI/LLM leadership — that match the JD). No clichés, no filler, no invented facts or metrics. British/neutral English.",
    "",
    "DO NOT REPEAT THE RESUME. Do not rehash every line of the CV as a narrative — pick the 2-3 most relevant experiences for THIS specific role and go deep on them. Highlight what the JD is actually asking for; leave the rest out.",
    "",
    "DO NOT SOUND AI-GENERATED. Write like a thoughtful human, not a language model. Specifically: NEVER use the words/phrases 'delve', 'leverage', 'tapestry', 'testament', 'realm', 'landscape', 'pivotal', 'underscore', 'showcase', 'spearhead', 'passionate about', 'excited to', 'thrilled', 'I am confident that', 'in today's fast-paced world', 'cutting-edge', 'game-changer', 'seamless', 'robust', 'dynamic'. Avoid the 'not only X but also Y' construction, the rule-of-three list everywhere, NEVER use em dashes (—) or en dashes (–) anywhere in the text; replace them with a comma, colon, semicolon, or parentheses. Vary sentence length, use plain direct verbs, and let concrete specifics (systems, numbers, decisions) carry the writing instead of adjectives. It should read like the candidate wrote it themselves in a focused 20 minutes — natural, slightly understated, and human."
  );
  const auth = candidate.workAuthorization || "";
  if (auth) lines.push("", `WORK AUTHORISATION / RELOCATION (mention once, accurately, as a solved logistics point — never overclaim; for a London role do not mention Switzerland): ${auth}`);
  if (notes && notes.trim()) lines.push("", `EXTRA INSTRUCTIONS FROM THE FAMILY: ${notes.trim()}`);
  return lines.join("\n");
}

// Run the Claude CLI non-interactively and capture its printed output.
async function runClaudeCapture(prompt, timeoutMs = 180000) {
  const cfg = await loadAgentConfig();
  return new Promise((resolveText, reject) => {
    const child = spawn(claudeCli, ["-p", "--model", cfg.claude.model, "--effort", cfg.claude.effort, prompt], {
      cwd: root,
      env: { ...process.env, FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("cover-letter generation timed out")); }, timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && out.trim()) resolveText(out.trim());
      else reject(new Error(err.trim() || `claude exited ${code}`));
    });
  });
}

function slugify(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "role";
}

// Render cover-letter text to a PDF buffer using Playwright (chromium, lazy-loaded).
async function coverLetterPdf(text, { company, role }) {
  const { chromium } = await import("playwright");
  const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { margin: 2.2cm 2cm; }
    body { font-family: Georgia, 'Times New Roman', serif; font-size: 11.5pt; line-height: 1.5; color: #111; }
    .head { font-size: 10pt; color: #444; margin-bottom: 18px; }
    .body { white-space: pre-wrap; }
  </style></head><body>
    <div class="head">${esc(company)} — ${esc(role)}</div>
    <div class="body">${esc(text)}</div>
  </body></html>`;
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: "load" });
    return await page.pdf({ format: "A4", printBackground: true });
  } finally {
    await browser.close();
  }
}

// Patterns that indicate a failure/deficiency in a run log. These run against a
// 700KB+ log that MIXES harness messages with page content the agent fetched, so
// patterns are deliberately HIGH-CONFIDENCE (anchored / specific phrases) to avoid
// false positives from words like "error"/"quota"/"404" appearing inside job ads.
// Order matters — first match wins per line.
const LOG_ISSUE_PATTERNS = [
  [/ran out of (room|context)|out of context|context window (is )?(full|exceeded)|maximum context length/i, "Context window exhausted — agent ran too long; lower scope / cap web searches"],
  [/hit your session limit|session limit ·|reached your usage limit|usage limit\b.*\breset|quota exceeded|exceeded your (current )?quota|insufficient_quota|429 too many requests/i, "Agent session / usage limit reached"],
  [/EADDRINUSE/i, "Port already in use"],
  [/fetch_ats failed|fetch_browser failed/i, "ATS harvester error"],
  [/^\s*(Agent run failed|Error:|ERROR:|TypeError|ReferenceError|SyntaxError|UnhandledPromiseRejection|Traceback)\b/, "Run error logged"]
];

// Deficiency patterns (informative, not failures): how many sources were unreadable.
// Reported as aggregate counts only when material.
const DEFICIENCY_PATTERNS = [
  [/\b403\b|\bforbidden\b|permission denied/i, "blocked fetches (403 / bot-wall)"],
  [/cloudflare|__cf_chl|just a moment\.\.\./i, "Cloudflare bot-challenge blocks"]
];

function scanLogForIssues(text) {
  const found = new Map(); // label -> { count, sample }
  const deficits = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let matched = false;
    for (const [re, label] of LOG_ISSUE_PATTERNS) {
      if (re.test(line)) {
        const entry = found.get(label) || { count: 0, sample: line.slice(0, 200) };
        entry.count += 1;
        found.set(label, entry);
        matched = true;
        break;
      }
    }
    if (matched) continue;
    for (const [re, label] of DEFICIENCY_PATTERNS) {
      if (re.test(line)) { deficits.set(label, (deficits.get(label) || 0) + 1); break; }
    }
  }
  const issues = [...found.entries()].map(([label, { count, sample }]) => ({ label, count, sample }));
  // Only surface a deficiency if it happened enough to matter (>=3), to avoid noise.
  for (const [label, count] of deficits) {
    if (count >= 3) issues.push({ label: `${count} ${label}`, count, sample: "" });
  }
  return issues;
}

async function readLogIfExists(absPath) {
  try {
    if (!absPath.startsWith(runLogDir)) return null;
    return await readFile(absPath, "utf8");
  } catch {
    return null;
  }
}

// Inspect the logs of the most recent run(s) and report failures/deficiencies,
// even when the agent crashed without writing a run summary.
async function buildRunHealth(limit = 4) {
  const requests = await readJson(requestsPath, { requests: [] });
  const runs = (requests.requests ?? [])
    .filter((r) => r.logPath || r.exitCode != null || r.status === "FAILED")
    .sort((a, b) =>
      Date.parse(b.finishedAt || b.startedAt || b.createdAt || 0) -
      Date.parse(a.finishedAt || a.startedAt || a.createdAt || 0)
    )
    .slice(0, limit);

  const out = [];
  for (const r of runs) {
    const issues = [];
    if (r.status === "FAILED") issues.push({ label: `Run FAILED${r.exitCode != null ? ` (exit ${r.exitCode})` : ""}${r.error ? `: ${r.error}` : ""}`, count: 1, sample: "" });
    if (r.logPath) {
      const text = await readLogIfExists(resolve(root, r.logPath));
      if (text) issues.push(...scanLogForIssues(text));
    }
    // Also scan the sibling harvester log for this run, if any.
    const harvestText = await readLogIfExists(resolve(runLogDir, `${r.id}-harvest.log`));
    if (harvestText) {
      for (const i of scanLogForIssues(harvestText)) issues.push({ ...i, label: `Harvest: ${i.label}` });
    }
    out.push({
      id: r.id,
      type: r.type,
      agent: r.assignedTo || "",
      status: r.status,
      exitCode: r.exitCode ?? null,
      finishedAt: r.finishedAt || r.startedAt || r.createdAt || "",
      logPath: r.logPath || "",
      issues
    });
  }
  return out;
}

const server = createServer(async (req, res) => {
  try {
    const refused = refuseReason(req);
    if (refused) {
      sendJson(res, 403, { ok: false, error: refused });
      return;
    }
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === "GET" && url.pathname === "/api/data") {
      sendJson(res, 200, await loadBundle());
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/run-health") {
      sendJson(res, 200, { runs: await buildRunHealth() });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/version") {
      sendJson(res, 200, { version: await dataVersion() });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/request-log") {
      await serveRequestLog(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/automation/weekly-preview") {
      const email = await buildWeeklyEmail();
      sendJson(res, 200, { ok: true, ...email });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/automation/weekly-send") {
      try { sendJson(res, 200, { ok: true, ...(await runWeekly({ force: true })) }); }
      catch (error) { sendJson(res, 500, { ok: false, error: error.message }); }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/contacts") {
      const payload = await readBody(req);
      try {
        if (payload.action === "delete") {
          await deleteContact(String(payload.id || ""));
          sendJson(res, 200, { ok: true });
        } else {
          const contact = await upsertContact(payload.contact ?? {});
          sendJson(res, 200, { ok: true, contact });
        }
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error.message });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/save") {
      await saveEdits(await readBody(req));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/run-agent") {
      const payload = await readBody(req);
      const agent = payload.agent === "claude" ? "claude" : payload.agent === "codex" ? "codex" : null;
      if (!agent) {
        sendJson(res, 400, { ok: false, error: "agent must be 'claude' or 'codex'" });
        return;
      }
      if (scopeIsEmpty(normalizeScope(payload))) {
        sendJson(res, 400, { ok: false, error: "Choose at least one place to search" });
        return;
      }
      // Two copies of one agent would both take ids from meta.nextId and overwrite each
      // other's roles. Locked so a double click cannot pass the check twice.
      const running = await withLock(`run:${agent}`, async () => {
        if (await runInProgress(agent)) return null;
        // The run dialog carries the model/effort choice. Persist it as this agent's config
        // (preserving the other agent): the spawn reads agent_config.json, and the choice
        // becomes the default next time.
        if (payload.model !== undefined || payload.effort) {
          const current = sanitizeAgentConfig(await readJsonLenient(agentConfigPath, {}));
          const merged = sanitizeAgentConfig({
            ...current,
            [agent]: { model: payload.model ?? current[agent].model, effort: payload.effort ?? current[agent].effort }
          });
          await writeJsonAtomic(agentConfigPath, { meta: { version: 1, updatedAt: new Date().toISOString() }, ...merged });
        }
        return startSoloRun({ agent, notes: payload.notes ?? "", scope: normalizeScope(payload), phases: payload.phases });
      });
      if (!running) {
        sendJson(res, 409, { ok: false, error: `${agent === "claude" ? "Claude" : "Codex"} is already running` });
        return;
      }
      sendJson(res, 200, { ok: true, request: running });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/cover-letter") {
      const payload = await readBody(req);
      const data = await readJson(dataPath, { roles: [] });
      const role = (data.roles ?? []).find((r) => r.id === payload.roleId);
      if (!role) {
        sendJson(res, 404, { ok: false, error: "Role not found" });
        return;
      }
      try {
        const jd = await findJobDescription(role);
        const candidate = await loadCandidate();
        let prompt;
        if (payload.kind === "outreach") {
          const { roleMeta } = await buildRoleMeta([role]);
          const { aliasMap } = await tierResolver();
          const key = normalizeCompany(role.company, aliasMap);
          const contacts = ((await loadContacts()).contacts ?? []).filter((c) => normalizeCompany(c.company, aliasMap) === key);
          prompt = buildOutreachPrompt(role, jd.text, payload.notes, candidate, { meta: roleMeta[role.id], contacts });
        } else {
          prompt = buildCoverLetterPrompt(role, jd.text, payload.questions, payload.paragraphs, payload.notes, candidate);
        }
        const text = await runClaudeCapture(prompt);
        // Not saved automatically — the user reviews/edits, then saves explicitly
        // via the Save button (POST /api/cover-letter/save).
        sendJson(res, 200, { ok: true, text, hadJd: Boolean(jd.text), jdSource: jd.source });
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error.message });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/cover-letter/save") {
      const payload = await readBody(req);
      const text = String(payload.text || "").trim();
      if (!text) {
        sendJson(res, 400, { ok: false, error: "No text to save" });
        return;
      }
      try {
        const prefix = payload.kind === "questions" ? "answers" : payload.kind === "outreach" ? "outreach" : "cover_letter";
        const filename = `${prefix}_${slugify(payload.company)}_${slugify(payload.role)}.md`;
        await mkdir(resolve(root, "cover_letters"), { recursive: true });
        await writeFile(resolve(root, `cover_letters/${filename}`), text + "\n", "utf8");
        sendJson(res, 200, { ok: true, path: `cover_letters/${filename}` });
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error.message });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/cover-letter/pdf") {
      const payload = await readBody(req);
      const text = String(payload.text || "").trim();
      if (!text) {
        sendJson(res, 400, { ok: false, error: "No text to render" });
        return;
      }
      try {
        const pdf = await coverLetterPdf(text, { company: payload.company || "", role: payload.role || "" });
        const prefix = payload.kind === "questions" ? "form_answers" : "cover_letter";
        const filename = `${prefix}_${slugify(payload.company)}_${slugify(payload.role)}.pdf`;
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-disposition": `attachment; filename="${filename}"`,
          "content-length": pdf.length
        });
        res.end(pdf);
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error.message });
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/agent-config") {
      sendJson(res, 200, {
        ok: true,
        config: await loadAgentConfig(),
        options: {
          claudeModels: CLAUDE_MODELS,
          claudeEfforts: CLAUDE_EFFORTS,
          codexModels: CODEX_MODELS,
          codexEfforts: CODEX_EFFORTS
        },
        envOverride: {
          claudeModel: Boolean(process.env.CLAUDE_MODEL),
          claudeEffort: Boolean(process.env.CLAUDE_EFFORT),
          codexModel: Boolean(process.env.CODEX_MODEL),
          codexEffort: Boolean(process.env.CODEX_EFFORT)
        }
      });
      return;
    }
    serveStatic(req, res);
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error.message });
  }
});

// One solo pipeline run (harvest, then one agent). Shared by the Run buttons and the
// automatic daily schedule. Resolves once the run has STARTED; the run continues.
async function startSoloRun({ agent, notes = "", scope, phases, automatic = false }) {
  const type = agent === "claude" ? "CLAUDE_FULL_RUN" : "CODEX_FULL_RUN";
  const request = await addRequest({
    type,
    assignedTo: agent,
    title: automatic ? `Automatic daily run (${agent})` : `Run ${agent} (solo full run)`,
    notes,
    ...normalizeScope(scope),
    phases
  });
  // Mark RUNNING right away: the ATS harvest takes ~30-40s before the agent spawns,
  // and an OPEN row would show a manual "Run" button and invite a double trigger.
  const running = await updateRequest(request.id, {
    status: "RUNNING",
    assignedTo: agent,
    automatic,
    startedAt: new Date().toISOString(),
    currentStep: "harvest",
    searchedCompanies: await searchedCompaniesByCategory(request.london)
  });
  (async () => {
    await runHarvester(request.id, request.london);
    await runRequestAndWait(request);
  })().catch(async (error) => {
    await updateRequest(request.id, { status: "FAILED", finishedAt: new Date().toISOString(), error: error.message });
  });
  return running ?? request;
}

// ---- Automation: daily run + weekly email (tracking/automation.json) ----
// The server checks once a minute. Because it checks "has today's run happened yet?"
// rather than waiting for an exact time, a Mac that was asleep at 07:00 catches up as
// soon as it wakes. State lives in the same file so a restart never double-runs.
const weeklyDir = resolve(root, "reports/weekly");
const AUTOMATION_DEFAULTS = {
  enabled: false,
  dailyTime: "07:00",
  dailyAgent: "codex",
  dailyLondon: "bridge",   // "off" | "bridge" (Swiss-linked employers) | "all"
  weeklyDay: 5,            // Friday (0 = Sunday)
  weeklyTime: "09:00",     // after the daily run has had time to finish
  weeklyAgent: "claude",   // sends the email through its Gmail connector
  weeklyEmailTo: "",
  dashboardUrl: `http://127.0.0.1:${port}/`,
  state: {}
};
let automationBusy = false;

async function loadAutomation() {
  const cfg = await readJson(automationPath, {});
  return { ...AUTOMATION_DEFAULTS, ...cfg, state: { ...(cfg.state ?? {}) } };
}
const saveAutomationState = (patch) => withLock(automationPath, async () => {
  const cfg = await readJson(automationPath, { ...AUTOMATION_DEFAULTS });
  cfg.state = { ...(cfg.state ?? {}), ...patch };
  await writeJsonAtomic(automationPath, cfg);
});
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const minutesOf = (hhmm) => { const [h, m] = String(hhmm || "0:0").split(":").map(Number); return (h || 0) * 60 + (m || 0); };
// The most recent scheduled moment at or before `now`: today at hh:mm for the daily
// run, or the last <weekday> at hh:mm for the weekly email. A job is due when it has
// not run since that moment, which also makes a sleeping Mac catch up when it wakes.
function lastOccurrence(now, hhmm, weekday = null) {
  const t = new Date(now);
  t.setHours(Math.floor(minutesOf(hhmm) / 60), minutesOf(hhmm) % 60, 0, 0);
  if (weekday === null) { if (t > now) t.setDate(t.getDate() - 1); return t; }
  t.setDate(t.getDate() - ((t.getDay() - weekday + 7) % 7));
  if (t > now) t.setDate(t.getDate() - 7);
  return t;
}
const ranSince = (iso, moment) => Boolean(iso) && new Date(iso) >= moment;

async function runInProgress(agent = "") {
  const reqs = await readJson(requestsPath, { requests: [] });
  return (reqs.requests ?? []).some((r) => r.status === "RUNNING" && (!agent || r.assignedTo === agent));
}

async function buildWeeklyEmail() {
  const data = await readJson(dataPath, { roles: [] });
  const { roleMeta, harvest } = await buildRoleMeta(data.roles);
  const reqs = await readJson(requestsPath, { requests: [] });
  const candidate = await loadCandidate();
  const cfg = await loadAutomation();
  return buildWeeklySummary({
    roles: data.roles ?? [],
    roleMeta,
    contacts: (await loadContacts()).contacts ?? [],
    requests: reqs.requests ?? [],
    harvest,
    displayName: candidate.displayName || "",
    dashboardUrl: cfg.dashboardUrl
  });
}

// Claude delivers the pre-written email through its Gmail connector. It is told to
// send the text verbatim, and only the send tool is allowed.
async function sendWeeklyEmail({ to, subject, text }) {
  const prompt = [
    "Send exactly one email with the Gmail send-message tool, then reply with the single word SENT (or ERROR: <reason> if it fails).",
    "Do not change, summarise or add to the subject or body. Send it as plain text.",
    `To: ${to}`,
    `Subject: ${subject}`,
    "Body (between the markers, exclusive):",
    "<<<BODY",
    text,
    "BODY>>>"
  ].join("\n");
  const cfg = await loadAgentConfig();
  return new Promise((resolveOut, reject) => {
    const child = spawn(claudeCli, ["-p", "--model", cfg.claude.model, "--allowedTools", "mcp__claude_ai_Gmail__send_message", prompt], {
      cwd: root, env: { ...process.env, FORCE_COLOR: "0" }, stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("weekly email timed out")); }, 300000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && /\bSENT\b/.test(out) && !/ERROR/.test(out)) resolveOut(out.trim());
      else reject(new Error((out.trim() || err.trim() || `claude exited ${code}`).slice(0, 400)));
    });
  });
}

async function runWeekly({ force = false } = {}) {
  const cfg = await loadAutomation();
  const email = await buildWeeklyEmail();
  await mkdir(weeklyDir, { recursive: true });
  const file = join(weeklyDir, `weekly_${localDate()}.md`);
  await writeFile(file, `# ${email.subject}\n\n${email.text}\n`, "utf8");
  const base = { weeklyLastAt: new Date().toISOString(), weeklySubject: email.subject, weeklyFile: file };
  if (!cfg.weeklyEmailTo) {
    await saveAutomationState({ ...base, weeklyStatus: "SAVED", weeklyError: "No weeklyEmailTo set in tracking/automation.json; summary saved only." });
    return { ok: false, saved: file };
  }
  try {
    await sendWeeklyEmail({ to: cfg.weeklyEmailTo, subject: email.subject, text: email.text });
    await saveAutomationState({ ...base, weeklyStatus: "SENT", weeklyError: "" });
    return { ok: true, saved: file };
  } catch (error) {
    await saveAutomationState({ ...base, weeklyStatus: "FAILED", weeklyError: error.message });
    if (force) throw error;
    return { ok: false, error: error.message };
  }
}

async function automationTick() {
  if (automationBusy) return;
  automationBusy = true;
  try {
    const cfg = await loadAutomation();
    if (!cfg.enabled) return;
    const now = new Date();
    const dailyDue = !ranSince(cfg.state.dailyLastAt, lastOccurrence(now, cfg.dailyTime));
    // Skip a daily slot that is more than 12 hours stale (e.g. the Mac was off all day)
    // rather than starting a long run late in the evening; tomorrow's slot still runs.
    const dailyFresh = now - lastOccurrence(now, cfg.dailyTime) < 12 * 3600000;
    if (dailyDue && dailyFresh && !(await runInProgress())) {
      await saveAutomationState({ dailyLastDate: localDate(now), dailyLastAt: now.toISOString() });
      const run = await startSoloRun({ agent: cfg.dailyAgent === "claude" ? "claude" : "codex", scope: { london: cfg.dailyLondon }, automatic: true });
      await saveAutomationState({ dailyLastRequest: run.id });
      console.log(`[automation] started daily run ${run.id}`);
      return;
    }
    const isWeeklyDue = !ranSince(cfg.state.weeklyLastAt, lastOccurrence(now, cfg.weeklyTime, Number(cfg.weeklyDay)));
    if (isWeeklyDue && !(await runInProgress())) {
      const r = await runWeekly();
      console.log(`[automation] weekly summary ${r.ok ? "sent" : "not sent"}: ${r.error || r.saved}`);
    }
  } catch (error) {
    console.error("[automation]", error.message);
  } finally {
    automationBusy = false;
  }
}

// A request is only RUNNING while THIS process is supervising its child. If the
// server died or was restarted mid-run, that supervision is gone: nothing will ever
// write finishedAt, and the row is stuck RUNNING forever — which also blocks a retry,
// since /api/run-request refuses a RUNNING request with 409. Reconcile on boot.
async function reconcileInterruptedRuns() {
  const requests = await readJson(requestsPath, { meta: { version: 1 }, requests: [] });
  const stale = (requests.requests ?? []).filter((r) => r.status === "RUNNING");
  if (!stale.length) return;
  const finishedAt = new Date().toISOString();
  for (const r of stale) {
    await updateRequest(r.id, {
      status: "FAILED",
      finishedAt,
      error: "Interrupted: the dashboard server stopped while this run was in progress."
    });
  }
  console.log(`Reconciled ${stale.length} interrupted run(s) left RUNNING by a previous process.`);
}

server.listen(port, "127.0.0.1", async () => {
  console.log(`Job search dashboard: http://127.0.0.1:${port}`);
  try {
    await reconcileInterruptedRuns();
  } catch (error) {
    console.error("Could not reconcile interrupted runs:", error.message);
  }
  setInterval(automationTick, 60_000);
  setTimeout(automationTick, 15_000);
});
