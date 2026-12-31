import {
  ACTIVE_STATUSES, LINK_STATUS_LABELS, STATUS_LABELS,
  computeStatus, describeScope, normalizeScope, roleScore as scoreRole, scopeIsEmpty
} from "./shared.js";

const $ = (selector) => document.querySelector(selector);

let data = null;
let requests = { requests: [] };
let version = "";            // changes whenever a file behind the page changes; see poll()
let searchedCompanies = null;
// Computed by the server per role id (never stored on roles): employer tier, region,
// route, Swiss hub, and whether the latest harvest still lists the posting.
let roleMeta = {};
let harvestMeta = null;
let contacts = [];
let automation = null;

const TABS = ["focus", "jobs", "applications", "network", "runs"];
// ?tab=jobs etc. opens a view directly (bookmarkable). Older names still work.
let activeTab = (() => {
  const t = new URLSearchParams(window.location.search).get("tab");
  const alias = { best: "jobs", all: "jobs", pipeline: "applications", summary: "runs", requests: "runs", people: "network", today: "focus" };
  return TABS.includes(alias[t] || t) ? alias[t] || t : "focus";
})();
let showLowPriority = false;
let companyStats = new Map();   // company (lowercase) -> { applied, employerRejected, selfRejected }
const openRows = new Set();     // role ids whose details are open; survives re-rendering
const openDetails = new Set();  // same for <details data-key="…">

const content = $("#content");
const controls = $("#controls");
const saveStatus = $("#saveStatus");

// ---- auto-save ----
// Only the fields that changed are sent. Sending every role made an old tab overwrite
// whatever an agent had written since the page was loaded.
const dirty = new Map();        // role id -> { field: value }
let saveTimer = null;
let saving = false;
let saveFailures = 0;
const MAX_SAVE_RETRIES = 3;

function setSaveStatus(text, cls = "") {
  saveStatus.textContent = text;
  saveStatus.className = `save-status ${cls}`;
}

async function flushSave() {
  saveTimer = null;
  if (saving || !dirty.size) return;
  saving = true;
  const batch = new Map(dirty);
  dirty.clear();
  setSaveStatus("Saving…", "saving");
  try {
    const res = await fetch("/api/save", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roles: [...batch].map(([id, fields]) => ({ id, ...fields })) })
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.status);
    saveFailures = 0;
    setSaveStatus("Saved", "ok");
  } catch {
    // Put the batch back, keeping any newer edit to the same field.
    for (const [id, fields] of batch) dirty.set(id, { ...fields, ...dirty.get(id) });
    saveFailures += 1;
    setSaveStatus(saveFailures <= MAX_SAVE_RETRIES ? "Save failed, retrying…" : "Not saved. Edit again to retry", "err");
  } finally {
    saving = false;
    if (dirty.size && saveFailures <= MAX_SAVE_RETRIES && saveTimer === null) {
      saveTimer = window.setTimeout(flushSave, 600 * (saveFailures || 1));
    }
  }
}

function scheduleSave(delay) {
  window.clearTimeout(saveTimer);
  saveFailures = 0; // a fresh edit resets the retry budget
  setSaveStatus("Saving…", "saving");
  saveTimer = window.setTimeout(flushSave, delay);
}

const priorityLabels = new Map([["HIGH", "High"], ["MEDIUM", "Medium"], ["LOW", "Low"]]);
const metaFor = (role) => roleMeta[role.id] ?? {};
const roleScore = (role) => scoreRole(role, metaFor(role));
const isActive = (role) => ACTIVE_STATUSES.has(computeStatus(role));

const TIER_TITLES = {
  A: "sponsors non-EU hires routinely",
  IO: "international organisation, outside the Swiss permit quota",
  B: "sponsors selectively, usually via a referral",
  C: "rarely sponsors non-EU hires"
};
const ROUTES = {
  APPLY: ["Apply directly", "This employer sponsors routinely. Apply now, and ask any contact there for a referral in parallel."],
  REFERRAL_FIRST: ["Referral first", "Sponsors selectively. Find a referral or a recruiter before applying; cold applications usually stop at the permit screen."],
  WARM_INTRO_ONLY: ["Warm intro only", "Rarely sponsors non-EU hires. Only worth pursuing through an introduction to the hiring manager."],
  LONDON_BRIDGE: ["Apply directly", "London role, so no Swiss permit is needed. This employer also has a Swiss office, so an internal move later is possible."],
  UK_DIRECT: ["Apply directly", "UK role, so no Swiss permit is needed."],
  EU_TRACK: ["Apply directly", "EU role: standard skilled-worker or Blue Card route."]
};
function routeTag(role) {
  const { route } = metaFor(role);
  return ROUTES[route] ? `<span class="route r-${escapeHtml(route)}" title="${escapeHtml(ROUTES[route][1])}">${escapeHtml(ROUTES[route][0])}</span>` : "";
}
const isGone = (role) => metaFor(role).linkHealth === "MISSING" && isActive(role);
const STAGE_OPTIONS = [
  { value: "", label: "— no response yet —" },
  { value: "SCREEN", label: "Recruiter screen" },
  { value: "ASSESSMENT", label: "Assessment / coding test" },
  { value: "INTERVIEW", label: "Interviews" },
  { value: "FINAL", label: "Final round" },
  { value: "OFFER", label: "Offer" }
];
const STAGE_RANK = { SCREEN: 1, ASSESSMENT: 2, INTERVIEW: 3, FINAL: 4, OFFER: 5 };
const STAGE_SHORT = { SCREEN: "Screen", ASSESSMENT: "Test", INTERVIEW: "Interview", FINAL: "Final", OFFER: "Offer" };
const CHANNEL_OPTIONS = [
  { value: "", label: "— how did we apply? —" },
  { value: "COLD", label: "Cold application" },
  { value: "REFERRAL", label: "Employee referral" },
  { value: "RECRUITER", label: "Via recruiter / agency" },
  { value: "INBOUND", label: "They approached us" },
  { value: "NETWORK", label: "Intro through network" }
];
const todayIso = () => new Date().toISOString().slice(0, 10);
function daysBetween(a, b = todayIso()) {
  const t1 = new Date(a).getTime(), t2 = new Date(b).getTime();
  if (Number.isNaN(t1) || Number.isNaN(t2)) return null;
  return Math.round((t2 - t1) / 86400000);
}

function escapeHtml(value = "") {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Key matching skills to bold in role descriptions (the candidate's strengths).
const SKILL_CI = ["JavaScript", "TypeScript", "Java", "Python", "Kotlin", "Scala", "React", "Angular", "Kafka", "Elasticsearch", "PostgreSQL", "trading", "productivity", "agentic", "agents?", "distributed systems", "low-latency", "real-time", "quant", "automation", "execution"];
const SKILL_CS = ["GenAI", "LLMs?", "AI", "ML", "JS\\/TS", "JS", "TS"];
const skillCiRe = new RegExp("\\b(" + SKILL_CI.join("|") + ")\\b", "gi");
const skillCsRe = new RegExp("\\b(" + SKILL_CS.join("|") + ")\\b", "g");
// Input must already be HTML-escaped; we only inject <strong> wrappers.
function highlightSkills(escaped = "") {
  return escaped.replace(skillCiRe, "<strong>$1</strong>").replace(skillCsRe, "<strong>$1</strong>");
}
function optionHtml(options, selected) {
  return options.map((o) => `<option value="${escapeHtml(o.value)}" ${o.value === selected ? "selected" : ""}>${escapeHtml(o.label)}</option>`).join("");
}
function safeUrl(value = "") {
  const url = String(value).trim();
  return /^https?:\/\//.test(url) ? url : "";
}
function hostLabel(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return "link"; }
}

const extLink = (url, label, cls = "link-sm") => `<a class="${cls}" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
const tile = (value, label, tone = "") => `<div class="metric ${tone}"><strong>${value}</strong><span>${escapeHtml(label)}</span></div>`;
const section = (title, body, sub = "") => `<section class="panel"><h2>${escapeHtml(title)}</h2>${sub ? `<p class="small sub">${sub}</p>` : ""}${body}</section>`;
const nothing = (text) => `<p class="muted small">${text}</p>`;
const fold = (key, title, body) => `<details class="more" data-key="${key}" ${openDetails.has(key) ? "open" : ""}><summary>${escapeHtml(title)}</summary>${body}</details>`;

// ---- Jobs ----

const byCreated = (a, b) => String(b.createdDate || b.lastUpdate || "").localeCompare(String(a.createdDate || a.lastUpdate || ""));
const byApplied = (a, b) => String(b.appliedDate || b.lastUpdate || "").localeCompare(String(a.appliedDate || a.lastUpdate || ""));

function renderJobs() {
  const term = $("#textFilter").value.trim().toLowerCase();
  const region = $("#regionFilter").value;
  const status = $("#statusFilter").value;
  const sort = $("#sortControl").value;
  let rows = data.roles.filter((role) => {
    const s = computeStatus(role);
    if (status === "ACTIVE" ? !ACTIVE_STATUSES.has(s) : status && s !== status) return false;
    if (region && metaFor(role).region !== region) return false;
    return !term || Object.values(role).join(" ").toLowerCase().includes(term);
  });
  // Low-priority roles are left out of the open lists, and the count line says so.
  const triage = status === "ACTIVE" || status === "NEW";
  const low = triage ? rows.filter((r) => !["HIGH", "MEDIUM"].includes(r.priority)).length : 0;
  if (triage && !showLowPriority) rows = rows.filter((r) => ["HIGH", "MEDIUM"].includes(r.priority));
  if (sort === "company") rows.sort((a, b) => String(a.company).localeCompare(String(b.company)) || byCreated(a, b));
  else if (sort === "best") rows.sort((a, b) => roleScore(b) - roleScore(a) || byCreated(a, b));
  else rows.sort(byCreated);

  const lowNote = low ? ` <button class="linkish" data-toggle-low>${showLowPriority ? `Hide ${low} low-priority` : `Show ${low} low-priority`}</button>` : "";
  content.innerHTML = `<p class="count-line">${plural(rows.length, "role", "roles")}${lowNote}</p>
    ${rows.length ? `<div class="rows">${rows.map(roleRow).join("")}</div>` : `<div class="empty">No roles match these filters.${region === "LONDON" ? " To look for London roles, choose “Search for jobs” and tick London." : ""}</div>`}`;
}

function priorityBadge(role) {
  const label = priorityLabels.get(role.priority) ?? "Unset";
  return `<span class="prio ${role.priority ? `pr-${escapeHtml(role.priority)}` : "pr-NONE"}" title="${label} priority">${label === "Unset" ? "?" : label[0]}</span>`;
}

// ---- company history ----

// Classify a role into exactly one history bucket (or null if it doesn't count):
//   employerRejected — base status DECLINED (employer said no, confirmed from email)
//   selfRejected     — family ticked Reject (our own decline), not an employer rejection
//   applied          — application submitted and still pending (display APPLIED)
function historyBucket(role) {
  if (role.status === "DECLINED") return "employerRejected"; // employer rejection (locks the checkbox)
  const ds = computeStatus(role);
  if (ds === "DECLINED") return "selfRejected"; // userRejected without an employer rejection
  if (ds === "APPLIED") return "applied";
  return null;
}

function buildCompanyStats() {
  const cutoff = Date.now() - 90 * 86400000;
  companyStats = new Map();
  for (const role of (data?.roles ?? [])) {
    const bucket = historyBucket(role);
    if (!bucket) continue;
    const dateStr = role.appliedDate || role.lastUpdate || role.createdDate;
    const ts = dateStr ? new Date(dateStr).getTime() : 0;
    if (!ts || ts < cutoff) continue;
    const key = (role.company || "").toLowerCase();
    if (!key) continue;
    if (!companyStats.has(key)) companyStats.set(key, { applied: 0, employerRejected: 0, selfRejected: 0 });
    companyStats.get(key)[bucket]++;
  }
}

function getCompanyHistory(role) {
  const key = (role.company || "").toLowerCase();
  const co = companyStats.get(key);
  if (!co) return null;
  const out = { applied: co.applied, employerRejected: co.employerRejected, selfRejected: co.selfRejected };
  // Subtract this role's own contribution so we show OTHER roles at the company.
  const bucket = historyBucket(role);
  if (bucket) {
    const cutoff = Date.now() - 90 * 86400000;
    const dateStr = role.appliedDate || role.lastUpdate || role.createdDate;
    const ts = dateStr ? new Date(dateStr).getTime() : 0;
    if (ts >= cutoff) out[bucket]--;
  }
  return (out.applied + out.employerRejected + out.selfRejected) > 0 ? out : null;
}

function kv(label, html) {
  return html ? `<div class="kv"><span>${label}</span>${html}</div>` : "";
}
function kvList(label, items, cls) {
  if (!Array.isArray(items) || !items.length) return "";
  return kv(label, `<ul class="kv-list ${cls}">${items.map((x) => `<li>${highlightSkills(escapeHtml(String(x)))}</li>`).join("")}</ul>`);
}
const para = (text) => (text ? `<p>${highlightSkills(escapeHtml(text))}</p>` : "");

function roleDetail(role) {
  const m = metaFor(role);
  const id = escapeHtml(role.id);
  const out = [];
  const url = safeUrl(role.link);
  const facts = [
    url ? extLink(url, `Open posting (${hostLabel(url)})`) : `<span class="muted">No link</span>`,
    LINK_STATUS_LABELS.has(role.linkStatus) ? escapeHtml(LINK_STATUS_LABELS.get(role.linkStatus)) : "",
    isGone(role) ? `<span class="warn-text">No longer on the employer's board, probably closed</span>` : "",
    role.internalId ? `Job ID ${escapeHtml(role.internalId)}` : "",
    id
  ].filter(Boolean).join(" · ");
  out.push(`<p class="facts">${facts}</p>`);

  if (ROUTES[m.route]) {
    const why = m.region === "CH" && m.tier ? ` <span class="muted">Employer tier ${escapeHtml(m.tier)}: ${escapeHtml(TIER_TITLES[m.tier] || "")}${m.tierInferred ? " (assumed, not checked)" : ""}.</span>` : "";
    const hub = m.region === "LONDON" && m.bridge && m.swissHub ? ` <span class="muted">Swiss office: ${escapeHtml(m.swissHub)}.</span>` : "";
    out.push(kv("How to approach", `<p>${routeTag(role)} ${escapeHtml(ROUTES[m.route][1])}${why}${hub}</p>`));
  }
  const h = getCompanyHistory(role);
  if (h) {
    const said = [
      h.employerRejected && `${h.employerRejected} rejected by employer`,
      h.selfRejected && `${h.selfRejected} declined by you`,
      h.applied && `${h.applied} applied or pending`
    ].filter(Boolean).join(", ");
    out.push(kv(`Other roles at ${escapeHtml(role.company)}, last 90 days`, `<p class="${h.employerRejected ? "warn-text" : ""}">${said}</p>`));
  }
  out.push(kv("Pay", role.salaryRange ? para(role.salaryRange) : `<p class="muted">Not stated</p>`));
  if (role.pros?.length || role.cons?.length) {
    out.push(`<div class="pros-cons">${kvList("Pros", role.pros, "pros")}${kvList("Cons", role.cons, "cons")}</div>`);
  } else {
    out.push(kv("Fit and risk", para(role.fitRiskSummary)));
  }
  out.push(kv("Next step", para(role.nextAction)));
  out.push(kv("Status note", para(role.statusNote)));
  if (computeStatus(role) === "APPLIED" || role.stage || role.channel) {
    out.push(kv("Application", `<div class="app-fields">
      <select data-id="${id}" data-field="channel" aria-label="How the application was made">${optionHtml(CHANNEL_OPTIONS, role.channel || "")}</select>
      <select data-id="${id}" data-field="stage" aria-label="Furthest stage reached">${optionHtml(STAGE_OPTIONS, role.stage || "")}</select>
    </div>`));
  }
  out.push(`<label class="kv"><span>Comment for the agent</span><input class="cmt" type="text" data-id="${id}" data-field="comments" placeholder="e.g. check the location" value="${escapeHtml(role.comments || "")}"></label>`);
  out.push(`<div class="detail-actions">
    <button data-write="letter" data-id="${id}">Cover letter</button>
    <button data-write="questions" data-id="${id}">Form answers</button>
    <button data-write="outreach" data-id="${id}">Outreach messages</button>
  </div>`);
  return `<div class="row-detail">${out.join("")}</div>`;
}

// `locked` = confirmed from email, so the family cannot untick it here.
function decisionBox(role, field, label, locked, lockedTitle) {
  return `<label class="cb ${field === "userRejected" ? "rej" : ""} ${locked ? "locked" : ""}" ${locked ? `title="${lockedTitle}"` : ""}>
    <input type="checkbox" data-id="${escapeHtml(role.id)}" data-field="${field}" ${role[field] || locked ? "checked" : ""} ${locked ? "disabled" : ""}><span>${label}</span></label>`;
}

function roleRow(role) {
  const s = computeStatus(role);
  const open = openRows.has(role.id);
  const date = (s === "APPLIED" && role.appliedDate) || role.createdDate || "";
  const tags = [
    role.stage && `<span class="tag go">${escapeHtml(STAGE_SHORT[role.stage] || role.stage)}</span>`,
    isGone(role) && `<span class="tag warn" title="No longer on the employer's board">closed?</span>`,
    role.comments && `<span class="tag" title="${escapeHtml(role.comments)}">comment</span>`
  ].filter(Boolean).join("");
  return `<div class="row st-row-${s} ${open ? "open" : ""}" data-role="${escapeHtml(role.id)}">
    <div class="row-line">
      ${priorityBadge(role)}
      <button class="who" data-exp aria-expanded="${open}">
        <span class="co">${escapeHtml(role.company)}${tags}</span>
        <span class="ro">${escapeHtml(role.role)}</span>
      </button>
      <span class="loc" title="${escapeHtml(role.location || "")}">${escapeHtml(role.location || "Location unknown")}</span>
      <span class="added" title="${s === "APPLIED" ? "Applied" : "Added"}">${escapeHtml(date)}</span>
      <span class="pill st-${s}">${escapeHtml(STATUS_LABELS.get(s))}</span>
      ${decisionBox(role, "userApplied", "Applied", role.status === "APPLIED", "Confirmed from email")}
      ${decisionBox(role, "userRejected", "Not for us", role.status === "DECLINED", "The employer rejected this application")}
    </div>
    ${open ? roleDetail(role) : ""}
  </div>`;
}

// ---- Run helpers ----

function formatRunDate(value) {
  if (!value) return "";
  return new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const MODEL_SHORT = {
  "claude-opus-5": "Opus 5",
  "claude-fable-5": "Fable 5",
  "claude-opus-4-8": "Opus 4.8",
  "claude-sonnet-5": "Sonnet 5",
  "claude-haiku-4-5-20251001": "Haiku 4.5",
  "gpt-5.6-sol": "GPT-5.6",
  "gpt-5.5": "GPT-5.5"
};
const EFFORT_SHORT = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

// "Fable 5 · Max thinking" for a run row; "" for requests that never spawned an agent.
function runModelEffort(r) {
  if (!r.model && !r.effort) return "";
  const m = r.model ? (MODEL_SHORT[r.model] || r.model) : "Codex default";
  const e = r.effort ? (EFFORT_SHORT[r.effort] || r.effort) : "";
  return e ? `${m} · ${e} thinking` : m;
}

// Only shown when a run skipped a step (all-on is the default, so stays quiet).
function runStepsLabel(r) {
  const p = r.phases;
  if (!p) return "";
  const on = [p.search && "search", p.verify && "verify", p.email && "email", p.review && "review"].filter(Boolean);
  if (on.length === 4) return "";
  return on.length ? `steps: ${on.join(", ")}` : "summary only";
}

// "4m 12s" between start and finish; "" while running or if timing is missing.
function runDuration(startedAt, finishedAt) {
  if (!startedAt || !finishedAt) return "";
  const ms = Date.parse(finishedAt) - Date.parse(startedAt);
  if (!(ms > 0)) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m}m ${rem}s` : `${m}m`;
}

const agentName = (a) => (a ? a[0].toUpperCase() + a.slice(1) : "Agent");
const allRuns = () => requests.requests ?? [];
const runTime = (r) => Date.parse(r.finishedAt || r.startedAt || r.createdAt || 0) || 0;
const logLink = (r) => (r.logPath ? extLink(`/api/request-log?id=${encodeURIComponent(r.id)}`, "Log") : "");

function updateMeta() {
  const active = data.roles.filter(isActive).length;
  const latest = [...allRuns()].sort((a, b) => runTime(b) - runTime(a))[0];
  $("#metaLine").textContent = `${plural(active, "open role", "open roles")} · last search ${latest ? `${formatRunDate(latest.finishedAt || latest.startedAt || latest.createdAt)}${latest.status === "FAILED" ? " (failed)" : ""}` : "never"}`;
  const running = allRuns().filter((r) => r.status === "RUNNING");
  const banner = $("#runBanner");
  banner.hidden = !running.length;
  banner.innerHTML = running.map((r) => `<div><b>${escapeHtml(agentName(r.assignedTo))} is searching</b> ${escapeHtml(describeScope(r))}, started ${escapeHtml(formatRunDate(r.startedAt))} ${logLink(r)}</div>`).join("");
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// Build a concise "added N jobs, archived M jobs, …" list from a run summary.
function changePhrases(r) {
  const out = [];
  if (typeof r.newRoles === "number") out.push(`added ${plural(r.newRoles, "job", "jobs")}`);
  if (typeof r.archived === "number") out.push(`archived ${plural(r.archived, "job", "jobs")}`);
  if (typeof r.removed === "number" && r.removed) out.push(`removed ${plural(r.removed, "job", "jobs")}`);
  const e = r.emails || {};
  if (typeof e.applications === "number" && e.applications) out.push(`${plural(e.applications, "new application", "new applications")}`);
  if (typeof e.replies === "number" && e.replies) out.push(`${plural(e.replies, "reply", "replies")}`);
  if (typeof e.rejections === "number" && e.rejections) out.push(`marked ${plural(e.rejections, "job rejected", "jobs rejected")}`);
  if (typeof e.interviews === "number" && e.interviews) out.push(`${plural(e.interviews, "interview", "interviews")}`);
  return out;
}

function runHistoryRow(r) {
  const took = r.finishedAt ? runDuration(r.startedAt, r.finishedAt) : "";
  const facts = [runModelEffort(r), typeof r.includeMunichParis === "boolean" ? describeScope(r) : "", runStepsLabel(r), took && `took ${took}`].filter(Boolean).join(" · ");
  return `<div class="req">
    <div><b>${escapeHtml(formatRunDate(r.startedAt || r.createdAt))}</b> ${escapeHtml(agentName(r.assignedTo))} <span class="pill rq-${escapeHtml(r.status)}">${escapeHtml(String(r.status).toLowerCase().replaceAll("_", " "))}</span> ${logLink(r)}</div>
    <div class="small">${escapeHtml(facts)}</div>
    ${r.error ? `<div class="small warn-text">${escapeHtml(r.error)}</div>` : ""}
    ${r.notes ? `<div class="small clamp" title="${escapeHtml(r.notes)}">${escapeHtml(r.notes)}</div>` : ""}
  </div>`;
}

function companiesSearched(run) {
  const groups = run?.searchedCompanies?.length ? run.searchedCompanies : searchedCompanies;
  if (!groups?.length) return "";
  const total = groups.reduce((n, g) => n + g.companies.length, 0);
  return fold("companies", `Companies searched (${total})`, groups.map((g) => `<p class="small"><b>${escapeHtml(g.category)}:</b> ${escapeHtml(g.companies.join(", "))}</p>`).join(""));
}

function automationPanel() {
  const a = automation;
  if (!a) return "";
  const st = a.state || {};
  const day = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][a.weeklyDay ?? 5];
  const fmt = (iso) => (iso ? new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "never");
  const lines = a.enabled
    ? [`Daily search at ${escapeHtml(a.dailyTime)} with ${escapeHtml(agentName(a.dailyAgent))}. Last started ${escapeHtml(fmt(st.dailyLastAt))}.`,
       a.weeklyEmailTo
         ? `Weekly email on ${day}s at ${escapeHtml(a.weeklyTime)}. Last ${escapeHtml(fmt(st.weeklyLastAt))}${st.weeklyStatus ? ` (${escapeHtml(st.weeklyStatus.toLowerCase())})` : ""}.`
         : `<span class="warn-text">No weekly email is sent: set <code>weeklyEmailTo</code> in <code>tracking/automation.json</code>.</span>`,
       st.weeklyStatus === "FAILED" ? `<span class="warn-text">The last email failed: ${escapeHtml(st.weeklyError || "")}</span>` : ""]
    : ["Automatic searches are off. The README explains how to turn them on."];
  return section("Automatic searches", `${lines.filter(Boolean).map((l) => `<p class="small">${l}</p>`).join("")}
    <button class="tiny" data-weekly-preview>Preview weekly email</button><pre class="weekly-preview" id="weeklyPreview" hidden></pre>`);
}

function renderRuns() {
  // Several runs can share a date, so ties go to the later array position. Must match
  // latestRunSummary() in lib/report.mjs.
  const latest = (data.runSummaries ?? []).map((s, i) => ({ s, i }))
    .sort((a, b) => String(b.s.date || "").localeCompare(String(a.s.date || "")) || b.i - a.i)[0]?.s;
  const list = (items) => (Array.isArray(items) && items.length ? `<ul class="run-list">${items.map((x) => `<li>${escapeHtml(String(x))}</li>`).join("")}</ul>` : "");
  const phrases = latest ? changePhrases(latest).join(", ") : "";
  const run = latest?.requestId ? allRuns().find((r) => r.id === latest.requestId) : null;
  const failed = harvestMeta?.sourcesFailed ?? [];

  const latestHtml = latest ? [
    phrases ? `<p>${escapeHtml(phrases[0].toUpperCase() + phrases.slice(1))}.</p>` : "",
    list(latest.changes),
    latest.highlights ? `<p class="small"><b>Highlights:</b> ${escapeHtml(latest.highlights)}</p>` : "",
    latest.issues?.length || failed.length ? fold("issues", `Problems (${(latest.issues?.length ?? 0) + failed.length})`, `${list(latest.issues)}${failed.length ? `<p class="small">Employer sites that could not be read in the last harvest:</p>${list(failed)}` : ""}`) : "",
    latest.marketNotes ? fold("market", "Market overview", `<p class="small">${escapeHtml(latest.marketNotes)}</p>`) : "",
    latest.suggestions?.length ? fold("suggestions", `Suggestions (${latest.suggestions.length})`, list(latest.suggestions)) : "",
    companiesSearched(run)
  ].join("") : nothing("No search has finished yet.");

  const mail = (data.gmailUpdates ?? []).slice(-6).reverse();
  content.innerHTML = [
    section(`Latest search${latest?.date ? `, ${latest.date}` : ""}${latest?.agent ? `, ${latest.agent}` : ""}`, latestHtml),
    automationPanel(),
    section("History", [
      fold("history", `All searches (${allRuns().length})`, allRuns().slice(0, 40).map(runHistoryRow).join("") || nothing("None yet.")),
      mail.length ? fold("mail", "Recent email updates", mail.map((g) => `<div class="req"><div><b>${escapeHtml(g.date || "")}</b> ${escapeHtml(g.company || "")}: ${escapeHtml(g.result || "")}</div><div class="small">${escapeHtml([g.roleOrId, g.trackerUpdate].filter(Boolean).join(", "))}</div></div>`).join("")) : "",
      fold("health", "Log check", `<div id="runHealth">${nothing("Checking…")}</div>`)
    ].join(""))
  ].join("");
  if (openDetails.has("health")) fillRunHealth();
}

// The server scans recent run logs, which catches crashes that left no summary.
async function fillRunHealth() {
  try {
    const { runs } = await (await fetch("/api/run-health")).json();
    const el = $("#runHealth");
    if (!el) return;
    el.innerHTML = runs?.length ? runs.map((r) => `<div class="req"><div><b>${escapeHtml(formatRunDate(r.finishedAt))}</b> ${escapeHtml(agentName(r.agent))} ${logLink(r)}</div>
      ${r.issues.length ? `<ul class="run-list">${r.issues.map((i) => `<li>${escapeHtml(i.label)}${i.count > 1 ? ` (${i.count} times)` : ""}</li>`).join("")}</ul>` : `<div class="small">No problems found.</div>`}</div>`).join("") : nothing("No logs yet.");
  } catch {
    const el = $("#runHealth");
    if (el) el.innerHTML = nothing("Could not read the logs.");
  }
}

function render() {
  updateMeta();
  buildCompanyStats();
  document.querySelectorAll(".tab").forEach((t) => {
    const on = t.dataset.tab === activeTab;
    t.classList.toggle("active", on);
    if (on) t.setAttribute("aria-current", "page"); else t.removeAttribute("aria-current");
  });
  controls.hidden = activeTab !== "jobs";
  ({ focus: renderFocus, jobs: renderJobs, applications: renderApplications, network: renderNetwork, runs: renderRuns })[activeTab]();
}

// ---- Today ----
// One screen answering "what should we do now": live processes, follow-ups that are due,
// and the few best roles in each place.

const WEEKLY_TARGETS = { applications: 3, outreach: 5 };

function wasApplied(role) {
  if (role.stage) return true;
  if (role.userApplied === true || role.status === "APPLIED") return true;
  return role.status === "DECLINED" && /reject|not moving|moved forward|filled/i.test(role.statusNote || "");
}
function appliedOn(role) { return role.appliedDate || role.createdDate || ""; }
function employerRejected(role) { return role.status === "DECLINED"; }

function moveCard(role) {
  const m = metaFor(role);
  const url = safeUrl(role.link);
  const viaPeople = ["REFERRAL_FIRST", "WARM_INTRO_ONLY"].includes(m.route);
  return `<div class="move">
    ${priorityBadge(role)}
    <div class="move-text"><b>${escapeHtml(role.company)}</b> ${routeTag(role)}<div>${escapeHtml(role.role)}</div><div class="small">${escapeHtml(role.location || "")}</div></div>
    <div class="move-actions">
      ${url ? extLink(url, "Posting", "tiny btnlink") : ""}
      <button class="tiny" data-write="${viaPeople ? "outreach" : "letter"}" data-id="${escapeHtml(role.id)}">${viaPeople ? "Draft messages" : "Cover letter"}</button>
    </div>
  </div>`;
}

function renderFocus() {
  const roles = data.roles;
  const today = todayIso();
  const thisWeek = (d) => d && daysBetween(d) <= 7;
  const applied7 = roles.filter((r) => wasApplied(r) && thisWeek(r.appliedDate)).length;
  const outreach7 = contacts.filter((c) => thisWeek(c.lastContact)).length;

  const live = roles
    .filter((r) => r.stage && (r.stage === "OFFER" || computeStatus(r) !== "DECLINED"))
    .filter((r) => !(r.status === "ARCHIVED" && daysBetween(r.lastUpdate || r.createdDate) > 60))
    .sort((a, b) => (STAGE_RANK[b.stage] ?? 0) - (STAGE_RANK[a.stage] ?? 0));
  const soon = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const followContacts = contacts
    .filter((c) => c.status !== "DORMANT" && c.nextDate && c.nextDate <= soon)
    .sort((a, b) => String(a.nextDate).localeCompare(String(b.nextDate)));
  const silent = roles
    .filter((r) => computeStatus(r) === "APPLIED" && !r.stage && r.appliedDate)
    .map((r) => ({ r, d: daysBetween(r.appliedDate) }))
    .filter(({ d }) => d !== null && d >= 7 && d <= 45)
    .sort((a, b) => a.d - b.d);
  const due = followContacts.length + silent.length;

  const best = (region, n) => roles
    .filter((r) => isActive(r) && !isGone(r) && metaFor(r).region === region && metaFor(r).route !== "WARM_INTRO_ONLY")
    .sort((a, b) => roleScore(b) - roleScore(a) || byCreated(a, b)).slice(0, n);
  const swiss = best("CH", 6);
  const london = best("LONDON", 6);

  const out = [`<div class="summary">${[
    tile(`${applied7}<small> of ${WEEKLY_TARGETS.applications}</small>`, "applications this week"),
    tile(`${outreach7}<small> of ${WEEKLY_TARGETS.outreach}</small>`, "people contacted this week"),
    tile(live.length, "in process"),
    tile(due, "follow-ups due", due ? "tone-warn" : "")
  ].join("")}</div>`];

  if (live.length) {
    out.push(section("In process", live.map((r) => `<div class="move"><span class="tag go">${escapeHtml(STAGE_SHORT[r.stage] || r.stage)}</span>
      <div class="move-text"><b>${escapeHtml(r.company)}</b><div>${escapeHtml(r.role)}</div><div class="small">${escapeHtml(r.nextAction || r.statusNote || "")}</div></div></div>`).join("")));
  }
  if (due) {
    out.push(section("Follow-ups due", [
      ...followContacts.map((c) => `<div class="fu"><span class="fu-when ${c.nextDate < today ? "late" : ""}">${escapeHtml(c.nextDate)}</span><b>${escapeHtml(c.name || c.company || "Contact")}</b> ${escapeHtml(c.nextStep || "Follow up")}</div>`),
      ...silent.slice(0, 8).map(({ r, d }) => `<div class="fu"><span class="fu-when">${d} days</span><b>${escapeHtml(r.company)}</b> No reply yet to ${escapeHtml(r.role)}</div>`)
    ].join("")));
  }
  out.push(section("Best roles in Switzerland", swiss.map(moveCard).join("") || nothing("None open right now.")));
  out.push(section("Best roles in London", london.map(moveCard).join("") || nothing("None yet. Choose “Search for jobs” and tick London.")));
  content.innerHTML = out.join("");
}

// ---- Applications ----
// Which applications got a response, grouped so the family can see which routes convert.

function pipelineGroups(apps, keyFn, order) {
  const groups = new Map();
  for (const r of apps) {
    const k = keyFn(r) || "—";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const keys = [...groups.keys()].sort((a, b) => {
    const ia = order ? order.indexOf(a) : -1, ib = order ? order.indexOf(b) : -1;
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return String(a).localeCompare(String(b));
  });
  return keys.map((k) => ({ key: k, rows: groups.get(k) }));
}
function funnelStats(rows) {
  const progressed = rows.filter((r) => (STAGE_RANK[r.stage] ?? 0) >= 1).length;
  const interviewed = rows.filter((r) => (STAGE_RANK[r.stage] ?? 0) >= 3).length;
  const rejected = rows.filter((r) => employerRejected(r) && !r.stage).length;
  const silent = rows.length - progressed - rejected;
  return { n: rows.length, progressed, interviewed, rejected, silent };
}
function pipelineTable(title, groups, labelFn) {
  const body = groups.map(({ key, rows }) => {
    const st = funnelStats(rows);
    const pct = Math.round((st.progressed / st.n) * 100);
    return `<tr><th scope="row">${labelFn(key)}</th><td>${st.n}</td><td>${st.progressed}</td><td>${st.interviewed}</td><td>${st.rejected}</td><td>${st.silent}</td>
      <td class="bar-cell"><span class="bar"><span style="width:${pct}%"></span></span><span class="bar-val">${pct}%</span></td></tr>`;
  }).join("");
  return `<h3>${escapeHtml(title)}</h3><div class="table-wrap"><table class="ptable"><thead><tr><td></td><th>Applied</th><th>Past CV</th><th>Interview</th><th>Rejected</th><th>No reply</th><th>Past-CV rate</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

function conversionTables(apps) {
  const regions = { CH: "Switzerland", LONDON: "London", UK: "Rest of UK", EU: "EU", OTHER: "Other or unclear" };
  const channel = (k) => (k === "—" ? "Not recorded" : escapeHtml(CHANNEL_OPTIONS.find((o) => o.value === k)?.label || k));
  const swiss = apps.filter((r) => metaFor(r).region === "CH");
  const recent = apps.filter((r) => daysBetween(appliedOn(r)) <= 365);
  return [
    pipelineTable("By location", pipelineGroups(apps, (r) => metaFor(r).region, Object.keys(regions)), (k) => regions[k] || escapeHtml(k)),
    swiss.length ? pipelineTable("Swiss roles by employer tier", pipelineGroups(swiss, (r) => metaFor(r).tier, ["A", "IO", "B", "C"]), (k) => `${escapeHtml(k)} <span class="small">${escapeHtml(TIER_TITLES[k] || "")}</span>`) : "",
    pipelineTable("By how you applied", pipelineGroups(apps, (r) => r.channel, ["REFERRAL", "NETWORK", "RECRUITER", "INBOUND", "COLD"]), channel),
    pipelineTable("By month, last 12 months", pipelineGroups(recent, (r) => String(appliedOn(r)).slice(0, 7)).reverse(), escapeHtml)
  ].join("");
}

function renderApplications() {
  const sent = data.roles.filter(wasApplied);
  const st = funnelStats(sent);
  const pct = (n) => (st.n ? ` <small>${Math.round((n / st.n) * 100)}%</small>` : "");
  const open = data.roles.filter((r) => computeStatus(r) === "APPLIED" || (wasApplied(r) && r.stage)).sort(byApplied);
  content.innerHTML = `<div class="summary">${[
    tile(st.n, "applications sent"),
    tile(`${st.progressed}${pct(st.progressed)}`, "got past the CV"),
    tile(`${st.interviewed}${pct(st.interviewed)}`, "reached interviews"),
    tile(st.silent, "no reply recorded")
  ].join("")}</div>
  ${sent.length ? section("What works", fold("conversion", "Compare by location, employer, channel and month", conversionTables(sent))) : ""}
  <p class="count-line">${plural(open.length, "application", "applications")} waiting or in process. Open one to record its stage and how you applied.</p>
  <div class="rows">${open.map(roleRow).join("") || `<div class="empty">No open applications.</div>`}</div>`;
}

// ---- People ----
// Stored in tracking/contacts.json through /api/contacts (family-owned; agents only read it).

const CONTACT_STATUS = [
  { value: "TO_CONTACT", label: "To contact" },
  { value: "MESSAGED", label: "Messaged" },
  { value: "REPLIED", label: "Replied" },
  { value: "MEETING", label: "Call / coffee" },
  { value: "REFERRED", label: "Referred us" },
  { value: "DORMANT", label: "Dormant" }
];
let contactDraft = null;      // contact being edited/created in the form
let contactDeleteArm = null;  // id armed for a second-click delete

function contactForm(c) {
  const field = (f, label, attrs = "") => `<label class="field"><span>${label}</span><input data-cf="${f}" value="${escapeHtml(Array.isArray(c[f]) ? c[f].join(", ") : c[f] ?? "")}" ${attrs}></label>`;
  return `<div class="ct-form">
    <div class="ct-grid">
      ${field("name", "Name")}
      ${field("company", "Company", 'list="ctCompanies"')}
      ${field("relation", "How we know them", 'placeholder="former colleague, alumni, recruiter"')}
      <label class="field"><span>Status</span><select data-cf="status">${optionHtml(CONTACT_STATUS, c.status || "TO_CONTACT")}</select></label>
      ${field("nextStep", "Next step", 'placeholder="ask for a referral"')}
      ${field("nextDate", "By when", 'type="date"')}
    </div>
    <details class="more" ${c.id ? "open" : ""}><summary>More details</summary><div class="ct-grid">
      ${field("title", "Their role")}
      ${field("linkedin", "LinkedIn URL")}
      ${field("email", "Email")}
      ${field("lastContact", "Last contact", 'type="date"')}
      ${field("roleIds", "Related role IDs", 'placeholder="R-0001, R-0002"')}
      ${field("notes", "Notes")}
    </div></details>
    <div class="form-actions"><button class="primary" data-ct-save>Save contact</button><button data-ct-cancel>Cancel</button><span class="form-status" id="ctStatus" role="status"></span></div>
  </div>`;
}

// Employers behind the best open roles where nobody is on the contact list yet.
function contactGaps() {
  const covered = new Set(contacts.map((c) => String(c.company || "").toLowerCase()));
  const gaps = new Map();
  for (const r of data.roles.filter((x) => isActive(x) && ["CH", "LONDON"].includes(metaFor(x).region) && metaFor(x).route !== "WARM_INTRO_ONLY").sort((a, b) => roleScore(b) - roleScore(a))) {
    if (!covered.has(String(r.company).toLowerCase()) && !gaps.has(r.company)) gaps.set(r.company, r);
    if (gaps.size >= 10) break;
  }
  return [...gaps.values()];
}

function renderNetwork() {
  const companies = [...new Set([...data.roles, ...contacts].map((x) => x.company).filter(Boolean))].sort();
  const gaps = contactGaps();
  const today = todayIso();
  const order = CONTACT_STATUS.map((o) => o.value);
  const rows = [...contacts].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || String(a.nextDate || "9").localeCompare(String(b.nextDate || "9")));
  const name = (c) => (safeUrl(c.linkedin) ? extLink(safeUrl(c.linkedin), c.name || "Profile") : escapeHtml(c.name || "No name"));
  const body = rows.map((c) => {
    const id = escapeHtml(c.id);
    return `<tr>
      <td>${name(c)}<div class="small">${escapeHtml([c.title, c.company].filter(Boolean).join(", "))}</div></td>
      <td><select data-ct-status="${id}" aria-label="Status">${optionHtml(CONTACT_STATUS, c.status)}</select><div class="small">${c.lastContact ? `Last contact ${escapeHtml(c.lastContact)}` : ""}</div></td>
      <td>${escapeHtml(c.nextStep || "")}${c.nextDate ? ` <span class="fu-when ${c.nextDate < today ? "late" : ""}">${escapeHtml(c.nextDate)}</span>` : ""}</td>
      <td class="ct-btns"><button class="tiny" data-ct-touch="${id}">Messaged today</button><button class="tiny" data-ct-edit="${id}">Edit</button><button class="tiny ${contactDeleteArm === c.id ? "danger" : ""}" data-ct-del="${id}">${contactDeleteArm === c.id ? "Really delete?" : "Delete"}</button></td>
    </tr>`;
  }).join("");
  content.innerHTML = `<datalist id="ctCompanies">${companies.map((c) => `<option value="${escapeHtml(c)}">`).join("")}</datalist>
    ${section("People who can refer or introduce", `${contactDraft ? contactForm(contactDraft) : `<button class="primary" data-ct-new>Add contact</button>`}
      ${rows.length ? `<div class="table-wrap"><table class="ptable ct-table"><thead><tr><th>Person</th><th>Status</th><th>Next step</th><td></td></tr></thead><tbody>${body}</tbody></table></div>` : ""}`,
      "A referral gets an application read. Good places to start: former colleagues, university alumni and specialist recruiters.")}
    ${gaps.length ? section("Employers with no contact yet", `<div class="chips">${gaps.map((r) => `<button class="chip-btn" data-add-contact="${escapeHtml(r.company)}" data-role-id="${escapeHtml(r.id)}">${escapeHtml(r.company)}</button>`).join("")}</div>`, "These are behind your best open roles. Choose one to add a person there.") : ""}`;
}

const contactSaveFailed = (error) => setSaveStatus(`Contact not saved: ${error.message}`, "err");

async function saveContact(contact) {
  const res = await fetch("/api/contacts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ contact }) });
  const p = await res.json().catch(() => ({}));
  if (!res.ok || !p.ok) throw new Error(p.error || res.status);
  const i = contacts.findIndex((c) => c.id === p.contact.id);
  if (i === -1) contacts.push(p.contact); else contacts[i] = p.contact;
  return p.contact;
}

function openContactDraft(prefill) {
  contactDraft = prefill;
  switchTab("network");
  $('.ct-form [data-cf="name"]')?.focus();
}

async function handleNetworkClick(e) {
  const t = e.target.closest("button");
  if (!t) return false;
  if (t.matches("[data-ct-new]")) { openContactDraft({ status: "TO_CONTACT" }); return true; }
  if (t.matches("[data-add-contact]")) { openContactDraft({ company: t.dataset.addContact, status: "TO_CONTACT", roleIds: t.dataset.roleId ? [t.dataset.roleId] : [] }); return true; }
  if (t.matches("[data-ct-cancel]")) { contactDraft = null; render(); return true; }
  if (t.matches("[data-ct-edit]")) { openContactDraft({ ...contacts.find((c) => c.id === t.dataset.ctEdit) }); return true; }
  if (t.matches("[data-ct-save]")) {
    const form = t.closest(".ct-form");
    const contact = { ...(contactDraft || {}) };
    form.querySelectorAll("[data-cf]").forEach((el) => { contact[el.dataset.cf] = el.value; });
    const status = form.querySelector("#ctStatus");
    status.textContent = "Saving…";
    try { await saveContact(contact); contactDraft = null; render(); }
    catch (err) { status.textContent = `Save failed: ${err.message}`; }
    return true;
  }
  if (t.matches("[data-ct-touch]")) {
    const c = contacts.find((x) => x.id === t.dataset.ctTouch);
    if (c) { await saveContact({ id: c.id, lastContact: todayIso(), status: c.status === "TO_CONTACT" ? "MESSAGED" : c.status }).catch(contactSaveFailed); render(); }
    return true;
  }
  if (t.matches("[data-ct-del]")) {
    const id = t.dataset.ctDel;
    if (contactDeleteArm !== id) { contactDeleteArm = id; render(); window.setTimeout(() => { if (contactDeleteArm === id) { contactDeleteArm = null; if (activeTab === "network") render(); } }, 4000); return true; }
    contactDeleteArm = null;
    const res = await fetch("/api/contacts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "delete", id }) });
    if (res.ok) contacts = contacts.filter((c) => c.id !== id);
    render();
    return true;
  }
  return false;
}

// ---- editing ----

function updateField(target) {
  const { id, field } = target.dataset;
  if (!id || !["userApplied", "userRejected", "comments", "channel", "stage"].includes(field)) return;
  const role = data.roles.find((r) => r.id === id);
  if (!role) return;
  const value = target.type === "checkbox" ? target.checked : target.value;
  if ((role[field] ?? (typeof value === "boolean" ? false : "")) === value) return;
  role[field] = value;
  if (field === "userApplied" && value && !role.appliedDate) role.appliedDate = todayIso();
  dirty.set(id, { ...dirty.get(id), [field]: value });
  scheduleSave(field === "comments" ? 700 : 0);
  if (target.type === "checkbox") render(); // the status and the list depend on it
}

function applyCandidate(candidate) {
  const title = candidate?.appTitle || "Job Search Dashboard";
  document.title = title;
  $("#appTitle").textContent = title;
  $("#runEmployerName").textContent = candidate?.currentEmployer || "Current employer";
  const phone = $("#phoneCopy");
  phone.hidden = !candidate?.phone;
  phone.dataset.phone = candidate?.phone || "";
  phone.textContent = candidate?.phone ? `Copy ${candidate.phone}` : "";
}

async function load() {
  const res = await fetch("/api/data");
  const bundle = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(bundle.error || `HTTP ${res.status}`);
  version = bundle.version;
  data = { ...bundle.data, roles: bundle.data.roles ?? [] };
  requests = bundle.requests;
  searchedCompanies = bundle.searchedCompanies;
  roleMeta = bundle.roleMeta || {};
  harvestMeta = bundle.harvest || null;
  contacts = bundle.contacts || [];
  automation = bundle.automation || null;
  applyCandidate(bundle.candidate);
  render();
}

// Re-rendering must not wipe something being typed or not yet saved.
function isEditing() {
  const el = document.activeElement;
  return Boolean(contactDraft) || saving || saveTimer !== null || dirty.size > 0
    || (content.contains(el) && ["INPUT", "SELECT"].includes(el.tagName) && el.type !== "checkbox");
}

// Agents rewrite the files with their own tools, so ask the server for a small change
// token and reload only when it moves.
async function poll() {
  if (document.hidden || isEditing()) return;
  try {
    const res = await fetch("/api/version");
    if (!res.ok || (await res.json()).version === version || isEditing()) return;
    await load();
  } catch { /* server restarting or file mid-write; the next poll tries again */ }
}

// ---- Run dialog ----

const runModal = $("#runModal");
const runNotes = $("#runNotes");
const runStatus = $("#runStatus");
const stepBoxes = [...document.querySelectorAll("[data-step]")];
const radio = (name) => document.querySelector(`input[name="${name}"]:checked`)?.value;
const setRadio = (name, value) => { document.querySelector(`input[name="${name}"][value="${value}"]`).checked = true; };
let agentConfig = null;

// The last run's focus and places carry over for a day, so a follow-up run with the other
// agent inherits them. After that a stale note would be applied unnoticed.
const RUN_PREFS_KEY = "jobsearch.runPrefs";
const RUN_PREFS_TTL_MS = 24 * 60 * 60 * 1000;

function loadRunPrefs() {
  try {
    const prefs = JSON.parse(window.localStorage.getItem(RUN_PREFS_KEY));
    return prefs && Date.now() - (prefs.savedAt || 0) <= RUN_PREFS_TTL_MS ? prefs : null;
  } catch { return null; }
}

function readScope() {
  return {
    includeSwitzerland: $("#runSwitzerland").checked,
    london: $("#runLondon").checked ? radio("london") : "off",
    includeMunichParis: $("#runMunichParis").checked,
    includeEmployerEurope: $("#runEmployerEurope").checked
  };
}

function syncLondonChoice() {
  $("#runLondonScope").hidden = !$("#runLondon").checked;
}

function showAgentConfig() {
  if (!agentConfig) return;
  const agent = radio("agent");
  const o = agentConfig.options;
  fillSelect($("#runModelSel"), agent === "claude" ? o.claudeModels : o.codexModels, agentConfig.config[agent].model);
  fillSelect($("#runEffortSel"), agent === "claude" ? o.claudeEfforts : o.codexEfforts, agentConfig.config[agent].effort);
  const env = agentConfig.envOverride;
  $("#runModelEnv").hidden = !(agent === "claude" ? env.claudeModel || env.claudeEffort : env.codexModel || env.codexEffort);
}

async function openRunModal() {
  const prefs = loadRunPrefs();
  const scope = normalizeScope(prefs);
  runNotes.value = prefs?.notes || "";
  $("#runSwitzerland").checked = scope.includeSwitzerland;
  $("#runLondon").checked = scope.london !== "off";
  setRadio("london", scope.london === "off" ? "bridge" : scope.london);
  $("#runMunichParis").checked = scope.includeMunichParis;
  $("#runEmployerEurope").checked = scope.includeEmployerEurope;
  setRadio("agent", prefs?.agent === "codex" ? "codex" : "claude");
  $("#runCarried").hidden = !prefs;
  stepBoxes.forEach((cb) => { cb.checked = true; });
  syncLondonChoice();
  runStatus.textContent = "";
  $("#runStart").disabled = false;
  runModal.showModal();
  try {
    const p = await (await fetch("/api/agent-config")).json();
    if (!p.ok) throw new Error(p.error);
    agentConfig = p;
    showAgentConfig();
  } catch (error) {
    runStatus.textContent = `Could not load the model list: ${error.message}`;
  }
}

async function startRun() {
  const agent = radio("agent");
  const scope = readScope();
  const notes = runNotes.value.trim();
  if (scopeIsEmpty(scope)) { runStatus.textContent = "Choose at least one place to search."; return; }
  $("#runStart").disabled = true;
  runStatus.textContent = "Starting…";
  try {
    const res = await fetch("/api/run-agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agent, notes, ...scope,
        // Empty until the model list has loaded; the server then keeps the saved choice.
        ...(agentConfig ? { model: $("#runModelSel").value, effort: $("#runEffortSel").value } : {}),
        phases: Object.fromEntries(stepBoxes.map((cb) => [cb.dataset.step, cb.checked]))
      })
    });
    const p = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(p.error || res.status);
    try { window.localStorage.setItem(RUN_PREFS_KEY, JSON.stringify({ agent, notes, ...scope, savedAt: Date.now() })); } catch { /* best effort */ }
    runModal.close();
    await load();
  } catch (error) {
    runStatus.textContent = `Could not start: ${error.message}`;
    $("#runStart").disabled = false;
  }
}

function switchTab(tab) {
  activeTab = tab;
  render();
}

// ---- events ----

content.addEventListener("input", (e) => updateField(e.target));
content.addEventListener("change", (e) => {
  const { ctStatus } = e.target.dataset;
  if (ctStatus) saveContact({ id: ctStatus, status: e.target.value }).catch(contactSaveFailed);
});
// `toggle` does not bubble, so listen in the capture phase.
content.addEventListener("toggle", (e) => {
  const { key } = e.target.dataset;
  if (!key) return;
  if (e.target.open) openDetails.add(key); else openDetails.delete(key);
  if (key === "health" && e.target.open) fillRunHealth();
}, true);
content.addEventListener("click", async (e) => {
  const exp = e.target.closest("[data-exp]");
  if (exp) {
    const el = exp.closest(".row");
    const { role: id } = el.dataset;
    if (openRows.has(id)) openRows.delete(id); else openRows.add(id);
    el.outerHTML = roleRow(data.roles.find((r) => r.id === id));
    content.querySelector(`[data-role="${CSS.escape(id)}"] [data-exp]`)?.focus();
    return;
  }
  const write = e.target.closest("[data-write]");
  if (write) { openWriter(write.dataset.id, write.dataset.write); return; }
  if (e.target.closest("[data-toggle-low]")) { showLowPriority = !showLowPriority; render(); return; }
  if (e.target.closest("[data-weekly-preview]")) {
    const box = $("#weeklyPreview");
    box.hidden = false;
    box.textContent = "Building…";
    try {
      const r = await (await fetch("/api/automation/weekly-preview", { method: "POST" })).json();
      if (!r.ok) throw new Error(r.error);
      box.textContent = `Subject: ${r.subject}\n\n${r.text}`;
    } catch (error) { box.textContent = `Could not build the preview: ${error.message}`; }
    return;
  }
  handleNetworkClick(e);
});
["#textFilter", "#regionFilter", "#statusFilter", "#sortControl"].forEach((s) => $(s).addEventListener("input", render));
document.querySelectorAll(".tab").forEach((tab) => tab.addEventListener("click", () => switchTab(tab.dataset.tab)));
$("#runButton").addEventListener("click", openRunModal);
$("#runClose").addEventListener("click", () => runModal.close());
$("#runStart").addEventListener("click", startRun);
runModal.addEventListener("change", () => { syncLondonChoice(); runStatus.textContent = ""; });
document.querySelectorAll('input[name="agent"]').forEach((r) => r.addEventListener("change", showAgentConfig));
runNotes.addEventListener("keydown", (e) => { if (e.key === "Enter") startRun(); });

// ---- Cover letter ----
const clModal = $("#clModal");
const clTitle = $("#clTitle");
const clHint = $("#clHint");
const clQuestions = $("#clQuestions");
const clQuestionsSection = $("#clQuestionsSection");
const clParagraphsSection = $("#clParagraphsSection");
const clParagraphs = $("#clParagraphs");
const clNotes = $("#clNotes");
const clResult = $("#clResult");
const clStatus = $("#clStatus");
const clGenerate = $("#clGenerate");
const clCopy = $("#clCopy");
const clSave = $("#clSave");
const clPdf = $("#clPdf");
let clRole = null;
let clMode = "letter"; // "letter" | "questions" | "outreach"

function clAddQuestionRow(question = "", paragraphs = 1) {
  const row = document.createElement("div");
  row.className = "cl-qrow";
  row.innerHTML = `
    <input class="cl-q" type="text" placeholder="Question the application asks…" value="${escapeHtml(question)}">
    <input class="cl-qp" type="number" min="1" max="8" value="${paragraphs}" title="Paragraphs for this answer">
    <button class="tiny cl-qdel" aria-label="Remove question">✕</button>`;
  row.querySelector(".cl-qdel").addEventListener("click", () => row.remove());
  clQuestions.appendChild(row);
}

const WRITER = {
  letter: ["Cover letter", "Writes a cover letter for this role."],
  questions: ["Form answers", "Add each question the application form asks, and how many paragraphs the answer should have."],
  outreach: ["Outreach messages", "Drafts a referral request, a LinkedIn note to the hiring manager and a recruiter email. Contacts saved for this company are addressed by name."]
};

function openWriter(roleId, mode) {
  clRole = data.roles.find((r) => r.id === roleId);
  if (!clRole) return;
  clMode = mode;
  clTitle.textContent = `${WRITER[mode][0]}: ${clRole.company}, ${clRole.role}`;
  clHint.textContent = WRITER[mode][1];
  clQuestionsSection.hidden = mode !== "questions";
  clParagraphsSection.hidden = mode !== "letter";
  clQuestions.innerHTML = "";
  if (mode === "questions") clAddQuestionRow();
  clNotes.value = "";
  clParagraphs.value = "3";
  clResult.value = "";
  clStatus.textContent = "";
  clCopy.disabled = clSave.disabled = clPdf.disabled = true;
  clModal.showModal();
}

async function clGenerateNow() {
  if (!clRole) return;
  const questions = clMode === "questions"
    ? [...clQuestions.querySelectorAll(".cl-qrow")]
        .map((r) => ({ question: r.querySelector(".cl-q").value, paragraphs: Number(r.querySelector(".cl-qp").value) || 2 }))
        .filter((q) => q.question.trim())
    : [];
  if (clMode === "questions" && !questions.length) { clStatus.textContent = "Add at least one question."; return; }
  const forRole = clRole; // the dialog can be reopened for another role while this runs
  clGenerate.disabled = true;
  clResult.value = "";        // clear the previous result immediately
  clCopy.disabled = true;
  clSave.disabled = true;
  clPdf.disabled = true;
  clStatus.textContent = "Writing… this can take a minute or two.";
  try {
    const res = await fetch("/api/cover-letter", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roleId: clRole.id, kind: clMode, questions, paragraphs: Number(clParagraphs.value) || 3, notes: clNotes.value })
    });
    const p = await res.json().catch(() => ({}));
    if (clRole !== forRole) return;
    if (!res.ok) { clStatus.textContent = `Failed: ${p.error || res.status}`; return; }
    clResult.value = p.text || "";
    clStatus.textContent = p.jdSource === "live"
      ? "Done — tailored to the live job posting we fetched. Edit as needed."
      : p.jdSource === "harvest"
      ? "Done — tailored to the job description. Edit as needed."
      : "Done — no job description could be retrieved; used the role details we have. Edit as needed.";
    clCopy.disabled = false;
    clSave.disabled = false;
    clPdf.disabled = clMode === "outreach";
  } catch (err) {
    clStatus.textContent = `Failed: ${err.message}`;
  } finally {
    clGenerate.disabled = false;
  }
}

async function clDownloadPdf() {
  if (!clRole || !clResult.value.trim()) return;
  clStatus.textContent = "Building PDF…";
  try {
    const res = await fetch("/api/cover-letter/pdf", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: clResult.value, company: clRole.company, role: clRole.role, kind: clMode })
    });
    if (!res.ok) { const p = await res.json().catch(() => ({})); clStatus.textContent = `PDF failed: ${p.error || res.status}`; return; }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${clMode === "questions" ? "form_answers" : "cover_letter"}_${(clRole.company || "role").replace(/[^a-z0-9]+/gi, "_")}.pdf`;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
    clStatus.textContent = "PDF downloaded.";
  } catch (err) {
    clStatus.textContent = `PDF failed: ${err.message}`;
  }
}

$("#clAddQ")?.addEventListener("click", () => clAddQuestionRow());
$("#clClose").addEventListener("click", () => clModal.close());
// Escape must not throw away a generated text; the ✕ button still closes the dialog.
clModal.addEventListener("cancel", (e) => { if (clResult.value.trim()) e.preventDefault(); });
clGenerate?.addEventListener("click", clGenerateNow);
clCopy?.addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(clResult.value); clStatus.textContent = "Copied to clipboard."; }
  catch { clResult.select(); document.execCommand("copy"); clStatus.textContent = "Copied."; }
});
clSave?.addEventListener("click", async () => {
  if (!clRole || !clResult.value.trim()) return;
  clStatus.textContent = "Saving…";
  try {
    const res = await fetch("/api/cover-letter/save", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: clResult.value, company: clRole.company, role: clRole.role, kind: clMode })
    });
    const p = await res.json().catch(() => ({}));
    clStatus.textContent = res.ok ? `Saved to ${p.path}` : `Save failed: ${p.error || res.status}`;
  } catch (err) {
    clStatus.textContent = `Save failed: ${err.message}`;
  }
});
clPdf?.addEventListener("click", clDownloadPdf);

const phoneButton = $("#phoneCopy");
phoneButton?.addEventListener("click", async () => {
  const phone = phoneButton.dataset.phone;
  try {
    await navigator.clipboard.writeText(phone);
  } catch {
    const tmp = document.createElement("textarea");
    tmp.value = phone; document.body.appendChild(tmp); tmp.select();
    document.execCommand("copy"); tmp.remove();
  }
  const original = phoneButton.textContent;
  phoneButton.textContent = "Copied";
  phoneButton.classList.add("copied");
  window.setTimeout(() => { phoneButton.textContent = original; phoneButton.classList.remove("copied"); }, 1500);
});
const effortLabels = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max (highest)" };

function fillSelect(select, options, selected) {
  select.innerHTML = options.map((o) => {
    const value = typeof o === "string" ? o : o.value;
    const label = typeof o === "string" ? (effortLabels[o] || o) : o.label;
    const sel = value === selected ? " selected" : "";
    return `<option value="${escapeHtml(value)}"${sel}>${escapeHtml(label)}</option>`;
  }).join("");
}

window.addEventListener("beforeunload", (e) => {
  if (saving || dirty.size) e.preventDefault();
});
window.setInterval(poll, 5000);

load().catch((error) => {
  content.innerHTML = `<div class="empty">The dashboard could not load: ${escapeHtml(error.message)}</div>`;
});
