#!/usr/bin/env node
// ATS harvester. Pulls live postings from employers' ATS JSON APIs (Greenhouse,
// Lever, Ashby, SmartRecruiters, Workday) instead of scraping HTML career pages.
// The JSON APIs are not bot-blocked the way the rendered pages are (WebFetch gets
// 403 on Google/Lever/Ashby/etc.), so this gives the search agents clean, real
// candidates — title, location, internal ID, direct apply URL — to curate.
//
// Output: tracking/ats_candidates.json (staging file the search step reads).
// Usage:  node dashboard/scripts/fetch_ats.mjs [--london=off|bridge|all]
//   London rows are kept for no employer / employers with a Swiss hub (default) / every
//   employer, in which case the `londonSources` in ats_sources.json are fetched too.
// This is plain HTTP (global fetch); it works for any caller, agent or human.

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LONDON_SCOPES } from "../public/shared.js";
import { readJson, writeJsonAtomic } from "../lib/store.mjs";
import { hiddenInput, parseJobList, parseJobPage } from "../lib/brassring.mjs";
import { MICROSOFT_PAGE, detailUrl, parseSearch, searchUrl } from "../lib/microsoft.mjs";
import {
  buildAliasMap,
  normalizeCompany as normalizeCompanyShared,
  loadEmployerTiers,
  makeTierResolver,
  regionOf,
  routeFor,
  londonTrack
} from "../lib/employers.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..", "..");
const configPath = resolve(__dirname, "ats_sources.json");
const outPath = resolve(root, "tracking/ats_candidates.json");
const candidateConfigPath = resolve(root, "config/candidate.json");
const candidateExamplePath = resolve(root, "config/candidate.example.json");
// Verdicts agents have already reached on harvested candidates. Without this the same
// few hundred rows are re-triaged from scratch every run and the budget goes on
// re-rejecting known non-fits instead of reading genuinely new postings.
const decisionsPath = resolve(root, "tracking/candidate_decisions.json");

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const TIMEOUT_MS = 25000; // higher: Greenhouse content=true returns large payloads
const SOURCE_CONCURRENCY = 5; // sources fetched in parallel; the work is network-bound
// Job-description text. Adapters keep a generous amount at fetch time; main() then
// clamps each row to a region-aware budget so the candidate file stays reasonable.
// Primary-region rows get the larger budget — those are the ones agents actually
// score in detail.
const JD_MAX = 20000; // fetch-time ceiling, guards against pathological pages
const JD_PRIMARY_MAX = 5000;
const JD_BACKUP_MAX = 2800;
const JD_ELISION = "\n\n[… middle of description elided …]\n\n";

// A plain head-truncation cut off exactly what the rubric needs: required years,
// language demands and work-authorization notes live at the END of a job ad, not the
// start, which is company boilerplate. Agents flagged this in three consecutive run
// summaries ("late qualification blocks can remain truncated"). Keep the opening AND
// the closing of a long description and drop the middle instead.
function clampJd(text, max) {
  const t = String(text || "");
  if (t.length <= max) return t;
  const budget = max - JD_ELISION.length;
  const head = Math.floor(budget * 0.55);
  return t.slice(0, head) + JD_ELISION + t.slice(-(budget - head));
}

// Convert (possibly entity-escaped) HTML to trimmed plain text, capped at JD_MAX.
// Greenhouse `content` is HTML-escaped HTML, so we decode entities, strip tags,
// then decode again for any inner entities.
function htmlToText(raw, max = JD_MAX) {
  if (!raw) return "";
  const decode = (s) =>
    s.replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;|&rsquo;|&apos;/gi, "'")
      .replace(/&[a-z0-9#]+;/gi, " ");
  let t = decode(String(raw));
  t = t.replace(/<\s*br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6]|ul|ol|tr)>/gi, "\n").replace(/<[^>]+>/g, " ");
  t = decode(t).replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

// Reads JSON that may legitimately not exist yet (first run, or no decisions recorded).
// Any other failure is reported: silently losing the decision ledger would send every
// already-rejected row back to the top of the queue.
async function readJsonSafe(path, fallback) {
  try {
    return await readJson(path, fallback);
  } catch (error) {
    console.warn(`⚠ ${error.message} Continuing without it.`);
    return fallback;
  }
}

// ---- Polite HTTP: per-host throttling + retry on rate limits ----
//
// Every Workday tenant sits behind the same Cloudflare edge (*.myworkdayjobs.com), so
// "5 sources in parallel, each paging 5 at a time, then 6 detail fetches at a time"
// looks like one client hammering one site. From 2026-11-17 onward that tripped HTTP
// 429 on EVERY harvest and silently dropped 9-13 Workday employers (Julius Baer,
// Morgan Stanley, BlackRock, Trafigura, Gunvor, Swisscom, Temenos, ...) — a month of
// zero coverage that looked like "no roles". Requests to a throttled host family now
// share one small concurrency pool with a minimum gap, and a 429/503 is retried with
// backoff (honouring Retry-After) instead of being reported as a dead source.
const HOST_LIMITS = [
  { key: "workday", re: /(^|\.)myworkdayjobs\.com$/i, concurrency: 2, gapMs: 400 },
  { key: "google", re: /(^|\.)google\.com$/i, concurrency: 3, gapMs: 150 },
  { key: "ubs", re: /^jobs\.ubs\.com$/i, concurrency: 3, gapMs: 150 },
  { key: "microsoft", re: /(^|\.)careers\.microsoft\.com$/i, concurrency: 3, gapMs: 150 }
];
const DEFAULT_LIMIT = { concurrency: 8, gapMs: 0 };
const MAX_RETRIES = 3;
// Circuit breaker: when a host family keeps answering 429 even after backoff, the edge
// has blocked this client for a while (Cloudflare challenge). Waiting out every request
// turned one harvest into 10+ minutes, so after BREAKER_TRIPS exhausted requests the
// family is paused for the rest of the run and its sources fail fast, clearly labelled.
const BREAKER_TRIPS = 3;
const pools = new Map();
const httpStats = { requests: 0, retries: 0, rateLimited: 0 };

function poolFor(url) {
  let host = "";
  try { host = new URL(url).hostname; } catch { /* leave blank */ }
  const rule = HOST_LIMITS.find((r) => r.re.test(host));
  const key = rule ? rule.key : `host:${host}`;
  let pool = pools.get(key);
  if (!pool) {
    const cfg = rule ?? DEFAULT_LIMIT;
    pool = { key, active: 0, queue: [], last: 0, concurrency: cfg.concurrency, gapMs: cfg.gapMs, exhausted: 0, tripped: false };
    pools.set(key, pool);
  }
  return pool;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withPool(url, fn) {
  const pool = poolFor(url);
  if (pool.active >= pool.concurrency) await new Promise((r) => pool.queue.push(r));
  pool.active++;
  try {
    const wait = pool.last + pool.gapMs - Date.now();
    pool.last = Math.max(Date.now(), pool.last + pool.gapMs);
    if (wait > 0) await sleep(wait);
    return await fn();
  } finally {
    pool.active--;
    pool.queue.shift()?.();
  }
}

function retryDelayMs(res, attempt) {
  const ra = Number(res?.headers?.get?.("retry-after"));
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra * 1000, 30000);
  return Math.min(1500 * 2 ** attempt, 8000) + Math.floor(Math.random() * 500);
}

// One request with throttling + retries. `parse` turns a Response into data.
async function politeFetch(url, init, parse) {
  const pool = poolFor(url);
  for (let attempt = 0; ; attempt++) {
    if (pool.tripped) return { error: `HTTP 429 (rate-limited; ${pool.key} paused for the rest of this harvest)` };
    // The clock starts when the request leaves the queue. Counting the queueing time made
    // a busy Workday pool "time out" requests that had never been sent.
    const controller = new AbortController();
    let timer;
    let res;
    try {
      httpStats.requests++;
      res = await withPool(url, () => {
        timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
        return fetch(url, { ...init, signal: controller.signal });
      });
      if (res.status === 429 || res.status === 503) {
        httpStats.rateLimited++;
        if (attempt < MAX_RETRIES && !pool.tripped) {
          httpStats.retries++;
          await sleep(retryDelayMs(res, attempt));
          continue;
        }
        if (++pool.exhausted >= BREAKER_TRIPS && !pool.tripped) {
          pool.tripped = true;
          httpStats.breakersTripped = [...(httpStats.breakersTripped ?? []), pool.key];
        }
      } else if (res.ok) {
        pool.exhausted = 0;
      }
      if (!res.ok) return { error: `HTTP ${res.status}` };
      return { data: await parse(res) };
    } catch (err) {
      if (err.name === "AbortError" && attempt < 1) { httpStats.retries++; continue; }
      return { error: err.name === "AbortError" ? "timeout" : err.message };
    } finally {
      clearTimeout(timer);
    }
  }
}

async function getText(url) {
  return politeFetch(url, { headers: { "User-Agent": UA } }, (res) => res.text());
}

async function getJson(url, { method = "GET", body } = {}) {
  return politeFetch(url, {
    method,
    headers: {
      "User-Agent": UA,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  }, (res) => res.json());
}

// ---- Provider adapters: normalize to {role, location, internalId, link} ----

async function fetchGreenhouse(slug) {
  // content=true returns the full job description for every posting in one call.
  const { data, error } = await getJson(
    `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`
  );
  if (error) return { error };
  return {
    jobs: (data.jobs ?? []).map((j) => ({
      role: j.title,
      location: j.location?.name ?? "",
      internalId: String(j.internal_job_id ?? j.id ?? ""),
      // The posting id is the one in the public URL; tracked roles often store that one.
      postingId: String(j.id ?? ""),
      link: j.absolute_url,
      description: htmlToText(j.content)
    }))
  };
}

// Every city a posting is open in, main one first. Reading only the first city hid roles
// that are offered in Zurich or London but listed under another office.
function allLocations(main, others) {
  return [...new Set([main, ...(others ?? [])].filter(Boolean))].join("; ");
}

async function fetchLever(slug) {
  const { data, error } = await getJson(
    `https://api.lever.co/v0/postings/${slug}?mode=json`
  );
  if (error) return { error };
  return {
    jobs: (Array.isArray(data) ? data : []).map((j) => ({
      role: j.text,
      location: allLocations(j.categories?.location, j.categories?.allLocations),
      internalId: String(j.id ?? ""),
      link: j.hostedUrl,
      description: (j.descriptionPlain || "").slice(0, JD_MAX)
    }))
  };
}

async function fetchAshby(slug) {
  const { data, error } = await getJson(
    `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`
  );
  if (error) return { error };
  return {
    jobs: (data.jobs ?? []).map((j) => ({
      role: j.title,
      location: allLocations(j.location ?? j.locationName, (j.secondaryLocations ?? []).map((x) => x.location)),
      internalId: String(j.id ?? ""),
      link: j.jobUrl ?? j.applyUrl ?? "",
      description: (j.descriptionPlain || "").slice(0, JD_MAX),
      comp: j.compensation?.compensationTierSummary || ""
    }))
  };
}

// SmartRecruiters lists postings without the job description, so rows that pass the title
// and location filters get a detail request each, in parallel batches of 8.
const SR_PAGE = 100;
const SR_MAX_PAGES = 10;
const SR_BATCH = 8;
async function fetchSmartRecruiters(source, filters) {
  const slug = source.slug;
  // The API returns at most 100 postings per page. Reading only the first page made the
  // rest of a larger board look closed.
  const list = [];
  for (let page = 0; page < SR_MAX_PAGES; page++) {
    const { data, error } = await getJson(
      `https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=${SR_PAGE}&offset=${page * SR_PAGE}`
    );
    if (error) {
      if (page === 0) return { error };
      break;
    }
    list.push(...(data.content ?? []));
    if ((data.content ?? []).length < SR_PAGE || list.length >= (data.totalFound ?? 0)) break;
  }

  async function enrichPosting(j) {
    const city = j.location?.city ?? "";
    const country = j.location?.country ?? "";
    const location = [city, country].filter(Boolean).join(", ");
    const wantDetail = matches({ role: j.name, location }, filters);
    let description = "";
    if (wantDetail) {
      const detail = await getJson(`https://api.smartrecruiters.com/v1/companies/${slug}/postings/${j.id}`);
      if (!detail.error && detail.data?.jobAd?.sections) {
        description = Object.values(detail.data.jobAd.sections)
          .map((s) => htmlToText(s.text || ""))
          .filter(Boolean)
          .join("\n\n")
          .slice(0, JD_MAX);
      }
    }
    return {
      role: j.name,
      location,
      internalId: String(j.id ?? j.refNumber ?? ""),
      link: `https://jobs.smartrecruiters.com/${slug}/${j.id}`,
      description
    };
  }

  const jobs = [];
  for (let i = 0; i < list.length; i += SR_BATCH) {
    const results = await Promise.allSettled(list.slice(i, i + SR_BATCH).map(enrichPosting));
    for (const r of results) {
      if (r.status === "fulfilled") jobs.push(r.value);
    }
  }
  return { jobs };
}

// Workday: slug is "<tenant>/<site>", host is the *.myworkdayjobs.com host.
// Workday caps page size at 20 and paginates, so big banks (1000+ reqs) need many
// pages. We narrow with one or more searchText queries (source.queries, e.g.
// ["engineer","developer"]) and page each up to WORKDAY_MAX_PAGES, unioning results.
// NOTE: searchText is a KEYWORD search over the posting, not a location filter —
// passing city names ("Zurich") returns only postings whose text happens to mention
// the city, which is an arbitrary subset. Prefer [""] (enumerate the whole board and
// let the location filter do the work) and reserve keyword queries for boards too
// large to page through.
const WORKDAY_PAGE = 20;
const WORKDAY_MAX_PAGES = 20;
const WORKDAY_DETAIL_BATCH = 6;
const WORKDAY_PAGE_BATCH = 5;
// Multi-site postings come back as "3 Locations" instead of a city. Those rows match
// no location filter, so they used to be dropped wholesale (47 at one insurer alone).
// The detail endpoint resolves them, so we hydrate the ones whose TITLE already looks
// relevant — no point resolving the cities of a Personal Assistant req — up to a cap
// that keeps a 1,400-req board from turning into 1,400 detail fetches.
const WORKDAY_MULTI_LOC = /^\s*\d+\s+locations\s*$/i;
const WORKDAY_UNKNOWN_LOC_CAP = 80;
async function fetchWorkday(source, filters) {
  const { slug, host } = source;
  if (!host) return { error: "workday source needs a host" };
  const site = slug.split("/")[1] ?? "";
  const url = `https://${host}/wday/cxs/${slug}/jobs`;
  const queries = source.queries ?? [""];
  const byPath = new Map();
  let firstError = null;
  // Big boards (Nvidia ~2,000 reqs, Salesforce ~1,500) blow past the 20-page cap, so
  // the target-country rows were an arbitrary slice. `facetLocationTerms` narrows the
  // board server-side: read the facet tree once, pick the ONE location facet whose
  // matching values cover the most postings (values inside a facet are OR-ed, different
  // facets are AND-ed — mixing a country facet with a city facet would intersect to
  // nothing), and apply it to every query.
  let appliedFacets = {};
  let facetUsed = "";
  if (Array.isArray(source.facetLocationTerms) && source.facetLocationTerms.length) {
    const probe = await getJson(url, { method: "POST", body: { appliedFacets: {}, limit: 1, offset: 0, searchText: "" } });
    if (!probe.error) {
      const terms = source.facetLocationTerms.map((t) => t.toLowerCase());
      const byParam = new Map();
      const walk = (node, param) => {
        for (const v of node.values ?? []) {
          const p = v.facetParameter || param;
          if (Array.isArray(v.values)) { walk(v, p); continue; }
          const d = String(v.descriptor || "").toLowerCase();
          if (!v.id || !terms.some((t) => d.includes(t))) continue;
          if (!byParam.has(p)) byParam.set(p, { ids: new Set(), count: 0 });
          const e = byParam.get(p);
          if (!e.ids.has(v.id)) { e.ids.add(v.id); e.count += Number(v.count) || 0; }
        }
      };
      for (const f of probe.data.facets ?? []) walk(f, f.facetParameter);
      const best = [...byParam.entries()].sort((a, b) => b[1].count - a[1].count)[0];
      if (best && /location|country|region/i.test(best[0])) {
        appliedFacets = { [best[0]]: [...best[1].ids] };
        facetUsed = `${best[0]} (${best[1].ids.size} values, ~${best[1].count} postings)`;
      }
    }
  }
  const page = (offset, q) =>
    getJson(url, { method: "POST", body: { appliedFacets, limit: WORKDAY_PAGE, offset, searchText: q } });
  const absorb = (postings) => {
    let added = 0;
    for (const j of postings ?? []) {
      const path = j.externalPath ?? `${j.title}-${j.bulletFields?.[0] ?? ""}`;
      if (byPath.has(path)) continue;
      byPath.set(path, {
        role: j.title,
        location: j.locationsText ?? "",
        internalId: String(j.bulletFields?.[0] ?? ""),
        link: `https://${host}/en-US/${site}${j.externalPath ?? ""}`,
        path: j.externalPath ?? ""
      });
      added++;
    }
    return added;
  };

  for (const q of queries) {
    // Workday reports a real `total` on the FIRST page only; every later page returns
    // total: 0. Comparing against that zero ended pagination after two pages and
    // silently truncated the board (Julius Baer: 40 of 83 "Zurich" matches fetched).
    // Read the total once from page 0 and treat a missing/zero value as "unknown".
    const first = await page(0, q);
    if (first.error) {
      if (byPath.size === 0) firstError = first.error;
      continue;
    }
    const total = Number(first.data.total) || 0;
    const firstBatch = first.data.jobPostings ?? [];
    absorb(firstBatch);
    if (firstBatch.length < WORKDAY_PAGE) continue;

    if (total > 0) {
      // Total known: the remaining offsets are known too, so fetch them concurrently
      // rather than walking a 1,400-req board twenty rows at a time.
      const lastPage = Math.min(WORKDAY_MAX_PAGES, Math.ceil(total / WORKDAY_PAGE));
      for (let p = 1; p < lastPage; p += WORKDAY_PAGE_BATCH) {
        const offsets = [];
        for (let k = p; k < Math.min(p + WORKDAY_PAGE_BATCH, lastPage); k++) offsets.push(k * WORKDAY_PAGE);
        const results = await Promise.allSettled(offsets.map((o) => page(o, q)));
        for (const r of results) {
          if (r.status === "fulfilled" && !r.value.error) absorb(r.value.data.jobPostings);
        }
      }
    } else {
      // Total unknown: walk sequentially until a short page or a page that adds nothing.
      for (let p = 1; p < WORKDAY_MAX_PAGES; p++) {
        const { data, error } = await page(p * WORKDAY_PAGE, q);
        if (error) break;
        const postings = data.jobPostings ?? [];
        const added = absorb(postings);
        if (postings.length < WORKDAY_PAGE || added === 0) break;
      }
    }
  }
  // Only report failure if NOTHING came back: one bad query among several must not
  // discard the rows the other queries found (the SuccessFactors adapter already
  // guards this way).
  if (firstError && byPath.size === 0) return { error: firstError };

  // The list endpoint omits the JD. Hydrate target-region rows from the CXS detail
  // endpoint, which also returns `canApply` — a first-class liveness signal that is
  // more reliable than inferring closure from harvest absence.
  const jobs = [...byPath.values()];
  const inRegion = (j) => matches(j, filters);
  const unresolved = jobs
    .filter((j) => WORKDAY_MULTI_LOC.test(j.location) && titleAllowed(j.role, filters))
    .slice(0, WORKDAY_UNKNOWN_LOC_CAP);
  const wanted = [...jobs.filter(inRegion), ...unresolved];
  for (let i = 0; i < wanted.length; i += WORKDAY_DETAIL_BATCH) {
    await Promise.allSettled(
      wanted.slice(i, i + WORKDAY_DETAIL_BATCH).map(async (j) => {
        if (!j.path) return;
        const { data, error } = await getJson(`https://${host}/wday/cxs/${slug}${j.path}`);
        if (error || !data?.jobPostingInfo) return;
        const info = data.jobPostingInfo;
        j.description = htmlToText(info.jobDescription || "");
        if (info.canApply === false) j.canApply = false;
        if (info.jobReqId) j.internalId = String(info.jobReqId);
        // Replace "3 Locations" with the cities the detail page names, so the
        // location filter can finally see them.
        if (WORKDAY_MULTI_LOC.test(j.location)) {
          const cities = [...new Set([info.location, ...(info.additionalLocations ?? [])].filter(Boolean))];
          if (cities.length) j.location = cities.join(", ");
        }
      })
    );
  }
  for (const j of jobs) delete j.path;
  return { jobs, ...(facetUsed ? { facetUsed } : {}) };
}

// Google careers isn't a standard ATS. Its results page (google.com, NOT the
// 403-blocked careers.google.com) returns 200 and the ?location= param really
// filters server-side (Zurich vs Tokyo share zero results). We query per target
// location and parse the stable jobs/results/<id>-<title-slug> links, then
// fetch each job's detail page to extract the full JD (About the job +
// Minimum/Preferred qualifications) — these detail pages also return 200.
function deSlug(slug) {
  return slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).trim();
}
function extractGoogleJD(html) {
  const sections = ["About the job", "Minimum qualifications", "Preferred qualifications", "Responsibilities"];
  const parts = [];
  for (const section of sections) {
    const idx = html.indexOf(section);
    if (idx < 0) continue;
    // Take up to 1500 chars from this section start, strip HTML
    const chunk = html.slice(idx, idx + 1500)
      .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|li|div|ul|ol)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&[a-z0-9#]+;/gi, " ")
      .replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    // Stop at the next major section heading to avoid duplication
    const stop = Math.min(...sections.filter(s => s !== section).map(s => { const i = chunk.indexOf(s); return i > 0 ? i : Infinity; }));
    parts.push(stop < Infinity ? chunk.slice(0, stop).trim() : chunk);
  }
  return [...new Set(parts)].join("\n\n").slice(0, JD_MAX);
}
const GOOGLE_BATCH = 6;
// Each listing page holds ~20 results and the rest sit behind &page=N. Reading only
// page 1 meant a Google role could be absent from the harvest while still live, so
// harvest absence was not usable as closure evidence and every Google archival needed
// a manual page fetch to confirm. Page through until a page adds nothing new.
const GOOGLE_MAX_PAGES = 6;
async function fetchGoogle(source) {
  const locations = source.locations ?? ["Zurich, Switzerland"];
  const queries = source.queries ?? ["software engineer"];
  // Phase 1: scrape listing pages to collect (id, slug, location) triples
  const byId = new Map();
  for (const loc of locations) {
    for (const q of queries) {
      for (let page = 1; page <= GOOGLE_MAX_PAGES; page++) {
        const url =
          "https://www.google.com/about/careers/applications/jobs/results/" +
          `?location=${encodeURIComponent(loc)}&q=${encodeURIComponent(q)}` +
          (page > 1 ? `&page=${page}` : "");
        const { data, error } = await getText(url);
        if (error) break;
        const re = /jobs\/results\/(\d{6,})-([a-z0-9-]+)/g;
        let m;
        let added = 0;
        let seenOnPage = 0;
        while ((m = re.exec(data)) !== null) {
          const [, id, slug] = m;
          seenOnPage++;
          if (byId.has(id)) continue;
          byId.set(id, { id, slug, location: loc });
          added++;
        }
        // An empty page is the end of the result set; a page that repeats what we
        // already hold means Google stopped advancing and further pages are wasted.
        if (seenOnPage === 0 || added === 0) break;
      }
    }
  }
  if (byId.size === 0) return { error: "no jobs parsed (page format may have changed)" };
  // Phase 2: fetch each detail page in batches to get the full JD
  const entries = [...byId.values()];
  const jobs = [];
  for (let i = 0; i < entries.length; i += GOOGLE_BATCH) {
    const batch = entries.slice(i, i + GOOGLE_BATCH);
    const results = await Promise.allSettled(batch.map(async ({ id, slug, location }) => {
      const link = `https://www.google.com/about/careers/applications/jobs/results/${id}-${slug}`;
      const { data, error } = await getText(link);
      const description = (!error && data) ? extractGoogleJD(data) : "";
      return { role: deSlug(slug), location, internalId: id, link, description };
    }));
    for (const r of results) {
      if (r.status === "fulfilled") jobs.push(r.value);
    }
  }
  return { jobs };
}

// SAP SuccessFactors career sites (SIX Group, Swiss Re, Deutsche Börse/Eurex, and
// most large Swiss financial employers). The rendered search page returns 200 over
// plain HTTP — no Cloudflare/bot wall on the `jobs.*`/`careers.*` SF host, unlike the
// corporate marketing site. Rows carry title, requisition id and city; the detail
// page at /job/<City-Title>/<id>/ carries the JD.
// Source shape: { provider:"successfactors", host:"jobs.six-group.com", queries:[...] }
const SF_PAGE = 25;
const SF_MAX_PAGES = 8;
const SF_DETAIL_BATCH = 6;
async function fetchSuccessFactors(source, filters) {
  const { host } = source;
  if (!host) return { error: "successfactors source needs a host" };
  const queries = source.queries ?? ["engineer", "developer", "software"];
  const byId = new Map();
  let firstError = null;

  for (const q of queries) {
    for (let page = 0; page < SF_MAX_PAGES; page++) {
      const url = `https://${host}/search/?q=${encodeURIComponent(q)}&startrow=${page * SF_PAGE}`;
      const { data, error } = await getText(url);
      if (error) {
        if (page === 0 && byId.size === 0) firstError = error;
        break;
      }
      // One <tr class="data-row"> per posting; take the first jobTitle-link and the
      // jobLocation span that follows it.
      const rows = data.split('class="data-row"').slice(1);
      let added = 0;
      for (const row of rows) {
        const link = row.match(/href="([^"]*\/job\/[^"]*?(\d{5,})\/?)"[^>]*class="jobTitle-link"[^>]*>([^<]+)/);
        if (!link) continue;
        const [, href, id, title] = link;
        if (byId.has(id)) continue;
        const locMatch = row.match(/<span class="jobLocation">\s*([^<]+?)\s*</);
        byId.set(id, {
          role: htmlToText(title, 200),
          location: locMatch ? locMatch[1].trim() : "",
          internalId: id,
          link: `https://${host}${href.startsWith("/") ? href : `/${href}`}`
        });
        added++;
      }
      if (rows.length < SF_PAGE || added === 0) break;
    }
  }
  if (firstError && byId.size === 0) return { error: firstError };

  // Hydrate descriptions for target-region rows only (keeps the run bounded).
  const jobs = [...byId.values()];
  const wanted = jobs.filter((j) => matches(j, filters));
  for (let i = 0; i < wanted.length; i += SF_DETAIL_BATCH) {
    await Promise.allSettled(
      wanted.slice(i, i + SF_DETAIL_BATCH).map(async (j) => {
        const { data, error } = await getText(j.link);
        if (error || !data) return;
        // The JD lives in a `jobdescription` div/span, but SF nests many inner
        // elements — matching to the first closing tag truncates it. Take a
        // generous slice from the element start and let htmlToText cap it.
        // (The `<style>` block also mentions `.jobdescription`; requiring a real
        // div/span tag before the class keeps us off the CSS.)
        const start = data.search(/<(?:div|span)[^>]*class="[^"]*jobdescription[^"]*"[^>]*>/i);
        if (start < 0) return;
        const text = htmlToText(data.slice(start, start + 20000));
        if (text.length > 80) j.description = text;
      })
    );
  }
  return { jobs };
}

// ---- Candidate identity, tagging and scoring ----

// Company identity lives in ../lib/employers.mjs (shared with the dashboard server so a
// company resolves to the same key — and the same sponsorship tier — everywhere).
// Explicit variant -> canonical map, filled from ats_sources.json `companyAliases`.
let COMPANY_ALIASES = new Map();
function normalizeCompany(name) {
  return normalizeCompanyShared(name, COMPANY_ALIASES);
}

// Stable identity for a posting ACROSS harvests. internalId is the strongest signal;
// fall back to normalized company + title where a source exposes no id. A re-listed
// role gets a fresh internalId and so correctly re-enters as new rather than inheriting
// a stale rejection.
function candidateKey(c) {
  const co = normalizeCompany(c.company);
  const id = String(c.internalId || "").trim().toLowerCase();
  if (id && id !== "not exposed") return `${co}|${id}`;
  return `${co}|${String(c.role || "").toLowerCase().replace(/\s+/g, " ").trim()}`;
}

// Deterministic signals computed from data we already hold. These TAG AND RANK — they
// never drop a row. Every silent-loss bug in this file's history (gland/England,
// cto/Director, ", ch"/Shanghai) came from a filter deciding on its own that something
// was irrelevant, so judgement stays with the agent and this only reorders the queue.
// (The separate hard-exclusion rules further down move rows to excluded[] WITH a reason —
// visible and recoverable, never silently lost.)
const RE_DEV_FIRST = /software engineer|software developer|backend|back-end|full.?stack|platform engineer|staff engineer|principal engineer|applied ai|forward deployed|machine learning engineer|ml engineer|quant|programmer|entwickler|développeur/i;
const RE_SENIORITY = /\b(senior|sr\.?|lead|leitende|staff|principal|head of|vice president|vp|director|architekt|architect)\b/i;
const RE_OPS = /devops|sre\b|site reliability|security engineer|infrastructur|network engineer|\bsap\b|abap|m365|sharepoint|citrix|helpdesk|service desk|observability|kubernetes|openshift|ansible|terraform|system engineer|systems engineer|operation/i;
const RE_CONTRACT = /external payroll|contract through|temporary|befristet|interim|freelance/i;
const RE_WEAK_LANG = /\bc\+\+|\bc#|\.net\b/i;
const RE_LANG_BAR = /\b(fluent|proficient|native|verhandlungssicher|fliessend)\b[^.]{0,40}\b(german|deutsch|french|français|französisch)\b|\b(german|deutsch|french)\b[^.]{0,30}\b(required|mandatory|erforderlich|vorausgesetzt)\b/i;

// German-only ads are excluded by the rubric (family decision 2026-11-22) unless the ad
// explicitly says German is not required. "Written in German" is decided by function-word
// counts rather than one keyword, so an English ad that quotes a German benefit line, or a
// bilingual ad, is not caught. The waiver list is deliberately narrow: only an explicit
// "no German needed" statement lifts the tag — "English-speaking team" does not.
const RE_DE_WORDS = /\b(und|der|die|das|mit|für|wir|sie|ist|von|zu|den|dem|des|auf|ein|eine|einen|im|bei|oder|nicht|ihre|unsere|uns|als|sowie|werden|bist|du|dich|dein|deine)\b/gi;
const RE_EN_WORDS = /\b(the|and|with|for|you|we|our|of|to|in|is|are|will|your|this|that|on|as|be|an)\b/gi;
const RE_NO_GERMAN_NEEDED = /\b(no|without)\s+german\b[^.]{0,30}\b(required|needed|necessary|knowledge|skills)\b|\bgerman\b[^.]{0,30}\b(is\s+)?not\s+(required|needed|necessary|a\s+requirement|mandatory)\b|\b(keine|ohne)\s+deutschkenntnisse\b|\bdeutsch(kenntnisse)?\b[^.]{0,30}\bnicht\s+(erforderlich|notwendig|zwingend|vorausgesetzt|nötig)\b/i;

function isGermanOnlyAd(text) {
  const de = (text.match(RE_DE_WORDS) || []).length;
  const en = (text.match(RE_EN_WORDS) || []).length;
  return de >= 15 && de > 3 * en;
}

// ---- Hard exclusions (family decisions, Dec 2026) ----
//
// The tags above only rank. Some patterns, though, were rejected by the family so often
// ("15+ years — please read properly!", "this is a managerial role!", "no contracts",
// "German ad") that leaving them in the queue cost attention and trust every run. These
// rules move such rows OUT of candidates[] into excluded[] — with the reason — so they
// are never silently lost (an agent can still read and rescue one), but they no longer
// reach the shortlist. Each rule is a high-precision pattern and can be switched off in
// ats_sources.json `hardExcludes`. A row that already maps to a tracked role (priorVerdict
// LOGGED) is never excluded, so re-verification of tracked roles is unaffected.
const RE_PERMIT_REQUIRED = new RegExp([
  String.raw`\b(valid|existing|current)\s+(swiss|ch|eu)?\s*(work|residence)\s*(permit|authori[sz]ation)\b[^.]{0,60}\b(required|mandatory|is a must|needed|essential|necessary)`,
  String.raw`\b(eu|eu\/efta|eu or efta|efta|swiss or eu|swiss\/eu|ch\/eu)\s+(citizenship|passport|nationality|national)\b[^.]{0,40}\b(required|mandatory|only|is a must)`,
  String.raw`\bonly\b[^.]{0,40}\b(swiss|eu|efta)\b[^.]{0,30}\b(citizens|nationals|residents|passport holders)\b`,
  String.raw`\b(swiss|eu)\s+(and|or)\s+(eu|efta|swiss)\s+residents\b`,
  String.raw`\bright to work in (switzerland|the eu)\b[^.]{0,40}\b(required|mandatory|is a must)`,
  String.raw`\b(only|exclusively)\b[^.]{0,30}\b(accept|consider)\b[^.]{0,40}\b(right to work|work permit|eligib)`,
  String.raw`\b(only|exclusively)\b[^.]{0,40}\bcandidates\b[^.]{0,30}\b(valid|existing)\b[^.]{0,20}\b(work|residence)\s*permit`,
  String.raw`\beligib(le|ility) to work in switzerland\b[^.]{0,20}\((swiss|ch)\s+permit or eu`,
  String.raw`\bswiss (work )?permit or eu\/?efta`,
  String.raw`\b(unable|not able|cannot|can't|can not|do not|don't|will not|won't)\s+(to\s+)?(offer|provide|support)?\s*(visa|work[- ]permit|immigration)?\s*sponsor`,
  String.raw`\bno\s+(visa|work[- ]permit)?\s*sponsorship\b`,
  String.raw`\b(gültige|gueltige)\s+(schweizer\s+)?(arbeits|aufenthalts)bewilligung\b`,
  String.raw`\b(arbeits|aufenthalts)bewilligung\b[^.]{0,40}\b(vorausgesetzt|erforderlich|zwingend|notwendig)`,
  String.raw`\bpermis de travail (valide|valable|suisse)\b`
].join("|"), "i");
const RE_FIXED_TERM = /\bexternal payroll\b|\bcontract through\b|\bfixed[- ]term\b|\bbefristet\b|\bfreelance\b|\b\d{1,2}[- ]?(month|months|monate|mois)\b[^.]{0,20}\b(contract|assignment|vertrag|mission|projekt|project)\b|\btemporary (contract|assignment|position|role)\b|\b(cdd|contrat à durée déterminée)\b/i;
// "10+ years", "minimum of 12 years", "15 years of experience", "12-15 years" — lower bound wins.
const RE_YEARS = /\b(?:minimum (?:of )?|at least |over )?(\d{1,2})\s*(?:\+|plus)?\s*(?:(?:-|–|to)\s*\d{1,2}\s*)?(?:\+\s*)?(?:years?|yrs|jahre|ans)\b[^.]{0,70}?\b(?:experience|erfahrung|expérience|industry|in (?:software|engineering|building))/gi;
const DEFAULT_MANAGER_TITLE_RE = /\b(head of|engineering manager|manager,?\s+(software\s+)?engineering|software (development|engineering) manager|director of|senior director|(vp|vice president),?\s+(of\s+)?engineering|chief\b|cto\b|teamleiter|leiter\b|leiterin\b|responsable d'équipe)/i;

// Company boilerplate ("building on more than 30 years of investing experience",
// "our 25 years of industry experience") must not read as a requirement on the candidate.
const RE_FIRM_HISTORY = /\b(our|we|we've|we have|firm|firm's|company|founded|history|heritage|track record|building on|since|decades?)\b[^.]{0,40}$/i;
function maxRequiredYears(text) {
  let max = 0;
  for (const m of text.matchAll(RE_YEARS)) {
    const n = Number(m[1]);
    if (n > 25) continue; // nobody hires engineers on a 26+ year bar; it is boilerplate
    const before = text.slice(Math.max(0, m.index - 60), m.index);
    if (RE_FIRM_HISTORY.test(before)) continue;
    if (n > max) max = n;
  }
  return max;
}

// The permit rule is about a Swiss/EU permit. "We cannot sponsor UK visas" is no obstacle
// for a London role, so UK rows are exempt.
function permitBlocked(c, { needsSponsorship, region }) {
  return needsSponsorship && !["LONDON", "UK"].includes(region) && RE_PERMIT_REQUIRED.test(`${c.role}\n${c.description || ""}`);
}

function hardExcludeReasons(c, rules, { needsSponsorship, region, tier, managerTitleRe }) {
  if (!rules || rules.enabled === false) return [];
  if (c.priorVerdict === "LOGGED") return [];
  const title = String(c.role || "");
  const text = `${title}\n${c.description || ""}`;
  const reasons = [];
  if (rules.closedPostings !== false && c.canApply === false) reasons.push("closed: ATS reports the posting cannot be applied to");
  if (rules.permitRequired !== false && permitBlocked(c, { needsSponsorship, region })) {
    reasons.push("permit-required: ad demands an existing Swiss/EU work authorisation or rules out sponsorship");
  }
  if (rules.germanOnly !== false && isGermanOnlyAd(text) && !RE_NO_GERMAN_NEEDED.test(text)) {
    reasons.push("german-only: ad written entirely in German");
  }
  // International organisations hire on limited-duration contracts as standard; that is
  // the price of their permit-free route, so the fixed-term rule does not apply to them.
  if (rules.fixedTerm !== false && tier !== "IO" && RE_FIXED_TERM.test(text)) {
    reasons.push("fixed-term: contract / external payroll / time-limited assignment");
  }
  const maxYears = Number(rules.maxRequiredYears) || 0;
  if (maxYears > 0) {
    const req = maxRequiredYears(text);
    if (req > maxYears) reasons.push(`years: asks for ${req}+ years (limit ${maxYears})`);
  }
  if (rules.peopleManagerTitles !== false && managerTitleRe.test(title)) {
    reasons.push("people-manager: managerial title");
  }
  return reasons;
}

function tagCandidate(c, consultancyKeys) {
  const title = String(c.role || "");
  const text = `${title}\n${c.description || ""}`;
  const tags = [];
  let score = 0;

  if (RE_DEV_FIRST.test(title)) { tags.push("developer-first"); score += 3; }
  if (RE_SENIORITY.test(title)) { tags.push("senior"); score += 2; }
  if (RE_OPS.test(title)) { tags.push("ops-shaped"); score -= 3; }
  if (consultancyKeys.has(normalizeCompany(c.company)) || /consultant|consulting/i.test(title)) {
    tags.push("consultancy"); score -= 2;
  }
  // jobs.ch ships a structured language requirement; everywhere else we read the ad.
  const structuredBar = Array.isArray(c.languageSkills)
    && c.languageSkills.some((l) => ["de", "fr"].includes(l.language) && Number(l.level) >= 3);
  if (structuredBar || RE_LANG_BAR.test(text)) { tags.push("language-bar"); score -= 2; }
  if (isGermanOnlyAd(text) && !RE_NO_GERMAN_NEEDED.test(text)) { tags.push("german-only"); score -= 4; }
  if (RE_CONTRACT.test(text)) { tags.push("contract"); score -= 2; }
  if (RE_WEAK_LANG.test(title)) { tags.push("weak-language"); score -= 1; }
  if (c.sourceType === "aggregator") tags.push("aggregator");

  return { tags, fitScore: score };
}

// Adapters take (source, filters); those that need a request per job description use the
// filters to spend it only on rows that will be kept.
// Goldman Sachs runs its own careers platform (higher.gs.com) rather than a standard
// ATS. Its Apollo gateway exposes an unauthenticated `roleSearch` query returning
// title, corporate title, division, locations, full HTML description, salary band and
// the Oracle requisition id — everything the rubric needs, with no bot wall.
//
// EXPERIENCES IS A SCOPE BOUNDARY, NOT A TUNING KNOB: the schema separates
// PROFESSIONAL (the public external board) from INTERNAL_MOBILITY (the employee-login
// platform). This tool reads public postings only, so INTERNAL_MOBILITY is stripped here regardless of what a source config
// asks for — external applications only.
const GS_PAGE = 100;
const GS_MAX_PAGES = 15;
const GS_QUERY =
  "query($q:RoleSearchQueryInput!){roleSearch(searchQueryInput:$q){totalCount items{" +
  "roleId jobTitle corporateTitle division status locations{city country} " +
  "descriptionHtml compensation{minSalary maxSalary currency} externalSource{sourceId}}}}";
async function fetchGoldman(source) {
  const host = source.host || "api-higher.gs.com";
  const url = `https://${host}/gateway/api/v1/graphql`;
  const experiences = (source.experiences ?? ["PROFESSIONAL"]).filter((e) => e !== "INTERNAL_MOBILITY");
  if (!experiences.length) return { error: "goldman source needs a non-internal experience" };
  const byId = new Map();
  let firstError = null;
  for (let page = 0; page < GS_MAX_PAGES; page++) {
    const { data, error } = await getJson(url, {
      method: "POST",
      body: {
        query: GS_QUERY,
        variables: { q: { page: { pageSize: GS_PAGE, pageNumber: page }, experiences, searchTerm: source.searchTerm ?? "" } }
      }
    });
    if (error) {
      if (page === 0) firstError = error;
      break;
    }
    if (data.errors?.length) {
      if (page === 0) firstError = data.errors[0]?.message ?? "graphql error";
      break;
    }
    const items = data.data?.roleSearch?.items ?? [];
    for (const r of items) {
      if (!r.roleId || byId.has(r.roleId)) continue;
      if (/closed|filled|inactive/i.test(String(r.status ?? ""))) continue;
      const c = r.compensation ?? {};
      // The public role page is keyed by the NUMERIC requisition id, not by roleId.
      // higher.gs.com/roles/161025 renders the posting; the roleId form
      // (161025_GS_MID_CAREER) returns HTTP 200 with an empty SPA shell, so it looks
      // fine to a status-code check and is a dead link to a human.
      const sourceId = String(r.externalSource?.sourceId || "").trim() || String(r.roleId).split("_")[0];
      byId.set(r.roleId, {
        role: r.jobTitle,
        // Every city, so a multi-location req can still match the location filter.
        location: (r.locations ?? []).map((l) => [l.city, l.country].filter(Boolean).join(", ")).join("; "),
        internalId: sourceId,
        link: `https://higher.gs.com/roles/${sourceId}`,
        description: htmlToText(r.descriptionHtml),
        comp: c.minSalary && c.maxSalary ? `${c.minSalary}-${c.maxSalary} ${c.currency ?? ""}`.trim() : ""
      });
    }
    if (items.length < GS_PAGE) break;
  }
  if (firstError && byId.size === 0) return { error: firstError };
  return { jobs: [...byId.values()] };
}

// jobs.ch (and its Romandie sibling jobup.ch) run the same public search API, no auth.
// This is the only route to a large slice of the Swiss market: employers whose own ATS
// we cannot fetch at all still advertise here — Pictet, whose careers domain no longer
// resolves in DNS, posts a dozen roles. It does NOT reach UBS, Sygnum or Avaloq, which
// stay on _MANUAL_CHECKS.
//
// Rows are AGGREGATOR rows: the link is a job-board URL, not an employer career page.
// That is a deliberate, family-approved exception to the direct-link rule — the role is
// logged with linkStatus UNVERIFIED and the employer link resolved later, because
// dropping the row would lose exactly the employers nothing else covers.
const JOBSCH_ROWS = 20;   // the API rejects rows>20 with HTTP 422
const JOBSCH_MAX_PAGES = 8;
async function fetchJobsCh(source) {
  const host = source.host || "www.jobs.ch";
  const queries = source.queries ?? ["software engineer"];
  const locations = source.locations ?? [""];
  const byId = new Map();
  let firstError = null;

  for (const q of queries) {
    for (const loc of locations) {
      for (let page = 1; page <= JOBSCH_MAX_PAGES; page++) {
        const url = `https://${host}/api/v1/public/search?query=${encodeURIComponent(q)}`
          + (loc ? `&location=${encodeURIComponent(loc)}` : "")
          + `&rows=${JOBSCH_ROWS}&page=${page}`;
        const { data, error } = await getJson(url);
        if (error) {
          if (byId.size === 0) firstError = error;
          break;
        }
        const docs = data.documents ?? [];
        let added = 0;
        for (const d of docs) {
          const id = d.job_id || d.slug;
          if (!id || byId.has(id)) continue;
          if (d.is_active === false) continue;
          byId.set(id, {
            role: d.title,
            location: d.place || "",
            internalId: String(id),
            // Canonical detail URL the site itself links to.
            link: d._links?.detail_en?.href || `https://${host}/en/vacancies/detail/${id}/`,
            description: htmlToText(d.preview || ""),
            company: d.company_name || "",
            // Structured requirement — feeds the language-bar tag without reading the ad.
            languageSkills: Array.isArray(d.language_skills) ? d.language_skills : [],
            postedAt: (d.publication_date || "").slice(0, 10),
            sourceType: "aggregator"
          });
          added++;
        }
        if (docs.length < JOBSCH_ROWS || added === 0) break;
        if (data.num_pages && page >= data.num_pages) break;
      }
    }
  }
  if (firstError && byId.size === 0) return { error: firstError };
  return { jobs: [...byId.values()] };
}

// amazon.jobs exposes a public JSON search. Filter server-side by ISO-3 country code
// (CHE for Zurich/Geneva; GBR feeds the London-bridge track) and by job category so a
// country query does not page through warehouse and retail reqs. RIVR has its own Lever
// source, so its rows are dropped here to avoid double-listing.
// Source shape: { provider:"amazonjobs", countries:["CHE","GBR"], categories:["software-development"] }
const AMAZON_PAGE = 100;
const AMAZON_MAX_PAGES = 8;
async function fetchAmazonJobs(source) {
  const countries = source.countries ?? ["CHE"];
  const categories = source.categories ?? ["software-development"];
  const byId = new Map();
  let firstError = null;
  for (const country of countries) {
    for (const category of categories) {
      for (let page = 0; page < AMAZON_MAX_PAGES; page++) {
        const url = "https://www.amazon.jobs/en/search.json?"
          + `normalized_country_code%5B%5D=${encodeURIComponent(country)}`
          + `&category%5B%5D=${encodeURIComponent(category)}`
          + `&result_limit=${AMAZON_PAGE}&offset=${page * AMAZON_PAGE}&sort=recent`;
        const { data, error } = await getJson(url);
        if (error) {
          if (byId.size === 0) firstError = error;
          break;
        }
        const jobs = data.jobs ?? [];
        for (const j of jobs) {
          const id = String(j.id_icims || j.id || "");
          if (!id || byId.has(id)) continue;
          if (/\bRIVR\b/.test(j.title || "")) continue;
          const description = [j.description, j.basic_qualifications && `Basic qualifications:\n${j.basic_qualifications}`,
            j.preferred_qualifications && `Preferred qualifications:\n${j.preferred_qualifications}`]
            .filter(Boolean).map((t) => htmlToText(t)).join("\n\n");
          byId.set(id, {
            role: j.title,
            location: j.normalized_location || j.location || "",
            internalId: id,
            link: `https://www.amazon.jobs${j.job_path || `/en/jobs/${id}`}`,
            description,
            postedAt: (() => { const d = new Date(j.posted_date || ""); return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10); })()
          });
        }
        if (jobs.length < AMAZON_PAGE) break;
      }
    }
  }
  if (firstError && byId.size === 0) return { error: firstError };
  return { jobs: [...byId.values()] };
}

// Brassring (UBS). The keyword search ranks and truncates, so read the whole board with an
// empty search, then open the job page only for rows that will be kept.
const BRASSRING_MAX_PAGES = 40;
async function fetchBrassring(source, filters) {
  const root = `https://${source.host}/TGnewUI/Search`;
  const ids = `partnerid=${source.partnerId}&siteid=${source.siteId}`;
  const home = `${root}/Home/Home?${ids}`;
  const start = await politeFetch(home, { headers: { "User-Agent": UA } }, async (res) => ({
    page: await res.text(),
    cookie: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ")
  }));
  if (start.error) return { error: start.error };
  const token = hiddenInput(start.data.page, "__RequestVerificationToken");
  if (!token) return { error: "no session token on the search page" };

  const listPage = (pageNumber) => politeFetch(`${root}/Ajax/ProcessSortAndShowMoreJobs`, {
    method: "POST",
    headers: {
      "User-Agent": UA, "Content-Type": "application/json;charset=UTF-8", Accept: "application/json",
      "X-Requested-With": "XMLHttpRequest", Referer: home, RFT: token, Cookie: start.data.cookie
    },
    body: JSON.stringify({
      partnerId: String(source.partnerId), siteId: String(source.siteId), keyword: "", location: "",
      keywordCustomSolrFields: "JobTitle,FORMTEXT2,FORMTEXT21,AutoReq",
      locationCustomSolrFields: "FORMTEXT2,FORMTEXT21,FORMTEXT23",
      facetfilterfields: { Facet: [] }, powersearchoptions: { PowerSearchOption: [] },
      SortType: "LastUpdated", pageNumber, linkId: null, turnOffHttps: false, Latitude: 0, Longitude: 0,
      encryptedsessionvalue: hiddenInput(start.data.page, "CookieValue")
    })
  }, (res) => res.json());

  const byId = new Map();
  for (let page = 1, total = Infinity; page <= BRASSRING_MAX_PAGES && byId.size < total; page++) {
    let { data, error } = await listPage(page);
    if (error) ({ data, error } = await listPage(page));
    // A partial board would make the missing jobs look closed, so report it as failed.
    if (error) return { error: `page ${page}: ${error}` };
    const jobs = parseJobList(data);
    if (!jobs.length) break;
    total = data.JobsCount || total;
    for (const j of jobs) byId.set(j.id, j);
  }
  if (!byId.size) return { error: "the job list came back empty" };

  const jobs = await Promise.all([...byId.values()].map(async (j) => {
    const job = { role: j.role, location: j.location, internalId: j.id, link: j.link, postedAt: j.postedAt, description: htmlToText(j.summary) };
    if (!matches(job, filters)) return job;
    const { data: page } = await getText(j.link);
    const detail = page && parseJobPage(page);
    if (!detail) return job;
    // The list names only the region ("United Kingdom"); the job page has the city.
    const cities = detail.city.split(/\s*,\s*/).filter((c) => c && !job.location.toLowerCase().includes(c.toLowerCase()));
    if (cities.length) job.location = `${cities.join("; ")}${cities.length > 1 ? "; " : ", "}${job.location}`;
    job.description = [detail.reference && `Job reference ${detail.reference}`, htmlToText(detail.html)].filter(Boolean).join("\n\n");
    return job;
  }));
  return { jobs };
}

// Microsoft. Any failed page fails the source: a partial list must not look complete.
const MICROSOFT_MAX_PAGES = 30;
async function fetchMicrosoft(source, filters) {
  const byId = new Map();
  for (const location of source.locations ?? ["Switzerland"]) {
    for (let page = 0; page < MICROSOFT_MAX_PAGES; page++) {
      const { data, error } = await getJson(searchUrl(location, page * MICROSOFT_PAGE));
      if (error) return { error };
      const list = parseSearch(data);
      if (!list) return { error: "the job list could not be read (the API may have changed)" };
      for (const j of list.jobs) byId.set(j.postingId, j);
      if (!list.jobs.length || (page + 1) * MICROSOFT_PAGE >= list.count) break;
    }
  }
  const jobs = await Promise.all([...byId.values()].map(async (job) => {
    if (!matches(job, filters)) return job;
    const { data } = await getJson(detailUrl(job.postingId));
    return { ...job, description: htmlToText(data?.data?.jobDescription ?? "") };
  }));
  return { jobs };
}

const providers = {
  microsoft: (s, f) => fetchMicrosoft(s, f),
  brassring: (s, f) => fetchBrassring(s, f),
  amazonjobs: (s) => fetchAmazonJobs(s),
  greenhouse: (s) => fetchGreenhouse(s.slug),
  lever: (s) => fetchLever(s.slug),
  ashby: (s) => fetchAshby(s.slug),
  smartrecruiters: (s, f) => fetchSmartRecruiters(s, f),
  workday: (s, f) => fetchWorkday(s, f),
  google: (s) => fetchGoogle(s),
  successfactors: (s, f) => fetchSuccessFactors(s, f),
  goldman: (s) => fetchGoldman(s),
  jobsch: (s) => fetchJobsCh(s)
};

// Exclusions match at a WORD START, not anywhere in the string. Plain `includes`
// made "ios" delete "Studios"/"Scenarios", "store" delete "Feature Store", and
// "mobile" delete "Automobile" — silently dropping exactly the platform titles worth
// having. Anchoring the start while leaving the end open keeps deliberate stems
// working ("merchandis" still catches "Merchandising").
const excludeCache = new Map();
function excludeRe(term) {
  let re = excludeCache.get(term);
  if (!re) {
    re = new RegExp(`(^|[^\\p{L}\\p{N}])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "iu");
    excludeCache.set(term, re);
  }
  return re;
}

// Title half of the filter, split out so the Workday adapter can ask "is this title
// worth a detail fetch?" before spending a request resolving its location.
function titleAllowed(role, { titleIncludes, titleExcludes }) {
  const title = String(role || "").toLowerCase();
  if (!title) return false;
  const titleOk = titleIncludes.length === 0 || titleIncludes.some((t) => title.includes(t));
  const excluded = (titleExcludes ?? []).some((t) => excludeRe(t).test(title));
  return titleOk && !excluded;
}

// Location terms are anchored at a word start for the same reason. The bare
// substring "gland" (a Swiss town near Geneva) matched "England, United Kingdom",
// so London roles were harvested AND sorted into the primary-region block the
// agents are told to work first. Terms starting with punctuation — ", ch", "(ch)"
// — are country-code suffixes and must stay plain substrings.
const locCache = new Map();
function locationMatches(loc, terms) {
  return terms.some((t) => {
    // ", ch" is a trailing country code ("Zurich, CH"). As a plain substring it also
    // matched "Shanghai, China" and would match ", Chicago"/", Charlotte", so it is
    // only honoured at the end of the string.
    if (t.startsWith(",")) return loc.trimEnd().endsWith(t);
    if (!/^[\p{L}\p{N}]/u.test(t)) return loc.includes(t);
    let re = locCache.get(t);
    if (!re) {
      re = new RegExp(`(^|[^\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "iu");
      locCache.set(t, re);
    }
    return re.test(loc);
  });
}

function matches(job, filters) {
  const loc = String(job.location || "").toLowerCase();
  const locOk = filters.locationFilters.length === 0
    || locationMatches(loc, filters.locationFilters)
    || Boolean(londonTrack({ region: regionOf(job.location), bridge: filters.bridge, london: filters.london }));
  return locOk && titleAllowed(job.role, filters);
}

// The candidate's sponsorship need decides whether permit-related rules apply at all.
// Prefer the explicit flag; fall back to reading the free-text brief.
async function loadNeedsSponsorship() {
  const cand = (await readJsonSafe(candidateConfigPath, null)) || (await readJsonSafe(candidateExamplePath, {}));
  const brief = cand?.searchBrief ?? {};
  if (typeof brief.needsSponsorship === "boolean") return brief.needsSponsorship;
  return /must sponsor|needs? (visa )?sponsorship|no swiss work permit|requires? (a )?(work )?permit/i.test(String(brief.sponsorship || ""));
}

function readLondonArg(args) {
  const value = args.find((a) => a.startsWith("--london="))?.slice("--london=".length) ?? "bridge";
  if (!LONDON_SCOPES.includes(value)) throw new Error(`--london must be one of ${LONDON_SCOPES.join(", ")}`);
  return value;
}

async function main() {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const london = readLondonArg(process.argv.slice(2));
  // variant -> canonical, both sides normalized with aliases disabled (map is empty here).
  COMPANY_ALIASES = buildAliasMap(config.companyAliases ?? {});
  const filters = {
    locationFilters: (config.locationFilters ?? []).map((s) => s.toLowerCase()),
    titleIncludes: (config.titleIncludes ?? []).map((s) => s.toLowerCase()),
    titleExcludes: (config.titleExcludes ?? []).map((s) => s.toLowerCase())
  };
  const tierResolver = makeTierResolver(await loadEmployerTiers(), COMPANY_ALIASES);
  const needsSponsorship = await loadNeedsSponsorship();
  const hardRules = config.hardExcludes ?? {};
  const managerTitleRe = Array.isArray(hardRules.managerTitlePatterns) && hardRules.managerTitlePatterns.length
    ? new RegExp(hardRules.managerTitlePatterns.join("|"), "i")
    : DEFAULT_MANAGER_TITLE_RE;

  // Sources are fetched with bounded concurrency — the work is almost entirely
  // network wait, and paging the big Workday boards serially took minutes. Results
  // are written back by index so the output order stays identical to the config
  // order regardless of which source finishes first. Per-host throttling (politeFetch)
  // keeps the shared Workday edge from rate-limiting us.
  const sources = [...(config.sources ?? []), ...(london === "all" ? config.londonSources ?? [] : [])];
  const perSource = new Array(sources.length);

  async function runSource(rawSource, index) {
    const provider = providers[rawSource.provider];
    if (!provider) {
      perSource[index] = { report: { ...rawSource, fetched: 0, kept: 0, error: "unknown provider" }, candidates: [] };
      return;
    }
    const sourceTier = tierResolver(rawSource.company);
    const bridge = sourceTier.bridge && rawSource.provider !== "jobsch";
    // Large Workday boards are read through keyword queries, some of them city names.
    const source = london === "all" && rawSource.queries?.includes("Zurich")
      ? { ...rawSource, queries: [...rawSource.queries, "London"] }
      : rawSource;
    // A source may set its own, wider location scope with `locationFilters`. Those rows sort
    // after the primary region and carry a scopeNote; the run's scope decides whether they count.
    const wider = Array.isArray(source.locationFilters) && source.locationFilters.length > 0;
    const sourceFilters = {
      ...filters,
      locationFilters: wider ? source.locationFilters.map((s) => s.toLowerCase()) : filters.locationFilters,
      bridge,
      // A source with its own location scope is not subject to the London option.
      london: wider ? "off" : london
    };
    const t0 = Date.now();
    const { jobs, error, facetUsed } = await provider(source, sourceFilters);
    if (error) {
      perSource[index] = { report: { company: source.company, provider: source.provider, fetched: 0, kept: 0, error }, candidates: [] };
      return;
    }
    const kept = jobs.filter((j) => matches(j, sourceFilters));
    const trackOf = (j) => londonTrack({ region: regionOf(j.location), bridge, london: sourceFilters.london });
    perSource[index] = {
      candidates: kept.map((j) => ({
        // Aggregator rows carry their own employer; ATS rows take it from the source.
        company: j.company || source.company,
        provider: source.provider,
        ...(j.sourceType ? { sourceType: j.sourceType } : {}),
        ...(j.postedAt ? { postedAt: j.postedAt } : {}),
        ...(j.languageSkills?.length ? { languageSkills: j.languageSkills } : {}),
        ...(j.canApply === false ? { canApply: false } : {}),
        role: j.role,
        location: j.location,
        internalId: j.internalId,
        link: j.link,
        // Full JD text (Greenhouse/Lever/Ashby) so agents can score/verify/write
        // cover letters without web fetches. Empty for sources that don't expose it.
        description: j.description || "",
        comp: j.comp || "",
        ...(trackOf(j) ? { track: trackOf(j) } : {}),
        ...(wider
          ? { scopeNote: "Outside the default region. In scope only when the run prompt widens the search for this employer; otherwise skip." }
          : {})
      })),
      // Record EVERY fetched requisition id, not just the kept ones. A tracked role
      // that is absent from `candidates[]` but present here was filtered out (wrong
      // city/title), NOT closed — reading filtered-absence as closure has repeatedly
      // caused live roles to be archived by mistake.
      report: {
        company: source.company,
        provider: source.provider,
        fetched: jobs.length,
        kept: kept.length,
        ms: Date.now() - t0,
        ...(bridge ? { bridge: true } : {}),
        ...(facetUsed ? { facetUsed } : {}),
        allInternalIds: [...new Set(jobs.flatMap((j) => [j.internalId, j.postingId]).map((x) => String(x || "")).filter(Boolean))]
      }
    };
  }

  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(SOURCE_CONCURRENCY, sources.length) }, async () => {
      while (next < sources.length) {
        const index = next++;
        await runSource(sources[index], index);
      }
    })
  );

  const candidates = perSource.flatMap((s) => s.candidates);
  const sourceReport = perSource.map((s) => s.report);

  // Dedupe within this harvest. Two passes, because an aggregator re-lists roles we
  // already pull straight from the employer's ATS under a different URL and a different
  // legal-entity name ("On AG" vs "On (On Running)"), which the old link-only key could
  // never catch. Employer-direct rows always win: they carry the real apply link.
  const seen = new Set();
  const byIdentity = new Map();
  const rank = (c) => (c.sourceType === "aggregator" ? 0 : 1);
  for (const c of candidates) {
    const exact = c.link || `${c.company}|${c.role}|${c.internalId}`;
    if (seen.has(exact)) continue;
    seen.add(exact);
    const identity = `${normalizeCompany(c.company)}|${String(c.role || "").toLowerCase().replace(/[^a-z0-9]+/g, "")}`;
    const held = byIdentity.get(identity);
    if (!held || rank(c) > rank(held)) byIdentity.set(identity, c);
  }
  const deduped = [...byIdentity.values()];

  // Primary-region-first ordering. `primaryLocationFilters` (config) names the
  // candidate's top-tier target region; everything else in `locationFilters` is the
  // backup tier. Sorting here means agents curating top-down exhaust the primary
  // region before spending budget on the backup tier. Candidate-agnostic: the terms
  // live in ats_sources.json, never in this file.
  const primaryFilters = (config.primaryLocationFilters ?? []).map((s) => s.toLowerCase());
  const isPrimary = (c) => locationMatches(String(c.location || "").toLowerCase(), primaryFilters);
  // Queue bands: primary region, then London, then the backup tier.
  const band = (c) => (isPrimary(c) ? 0 : c.track ? 1 : 2);

  // Carry `firstSeen` across harvests and mark what is genuinely new. Without this the
  // file looks identical every run and an agent has no way to tell a posting it already
  // rejected last week from one that appeared this morning.
  const previous = await readJsonSafe(outPath, { candidates: [] });
  const firstSeenByKey = new Map();
  for (const c of [...(previous.candidates ?? []), ...(previous.excluded ?? [])]) {
    if (c.firstSeen) firstSeenByKey.set(c.key || candidateKey(c), c.firstSeen);
  }
  // Rows seen earlier but outside that harvest's London scope: without these, switching
  // London on and off would present every London row as new each time.
  for (const [key, date] of Object.entries(previous.outOfScopeFirstSeen ?? {})) {
    if (!firstSeenByKey.has(key)) firstSeenByKey.set(key, date);
  }
  // Verdicts agents already reached. Stamped onto the row so the prompt can say
  // "skip what you have already rejected unless it changed".
  const decisions = await readJsonSafe(decisionsPath, {});
  const today = new Date().toISOString().slice(0, 10);
  const consultancyKeys = new Set((config.consultancyEmployers ?? []).map(normalizeCompany));

  // Tier bonus: for a candidate who needs a Swiss permit, the employer's willingness to
  // run a third-country case matters as much as the posting fit. Applied to Swiss rows
  // only — in Munich/Paris the permit is a formality, and London needs none.
  const TIER_BONUS = { A: 2, IO: 2, B: 0, C: -2 };

  let newCount = 0;
  const kept = [];
  const excluded = [];
  const excludedByRule = {};
  for (const c of deduped) {
    const key = candidateKey(c);
    c.key = key;
    c.firstSeen = firstSeenByKey.get(key) ?? today;
    c.isNew = !firstSeenByKey.has(key);
    const prior = decisions[key];
    if (prior) {
      c.priorVerdict = prior.verdict;
      if (prior.reason) c.priorReason = prior.reason;
      if (prior.roleId) c.priorRoleId = prior.roleId;
      if (prior.date) c.priorDate = prior.date;
    }
    const tierInfo = tierResolver(c.company, { aggregator: c.sourceType === "aggregator" });
    const region = regionOf(c.location);
    c.employerTier = tierInfo.tier;
    if (!tierInfo.known) c.tierInferred = true;
    if (tierInfo.bridge) c.bridge = true;
    if (tierInfo.swissHub) c.swissHub = tierInfo.swissHub;
    c.route = routeFor({ tier: tierInfo.tier, region, bridge: tierInfo.bridge, needsSponsorship });

    // Tag on the FULL description, before the region clamp truncates it.
    const { tags, fitScore } = tagCandidate(c, consultancyKeys);
    if (permitBlocked(c, { needsSponsorship, region })) tags.push("permit-required");
    if (tags.length) c.tags = tags;
    c.fitScore = fitScore + (c.isNew ? 1 : 0) + (needsSponsorship && region === "CH" ? TIER_BONUS[tierInfo.tier] ?? 0 : 0);
    delete c.languageSkills; // structured input to the tags; no need to ship it onward

    const reasons = hardExcludeReasons(c, hardRules, { needsSponsorship, region, tier: tierInfo.tier, managerTitleRe });
    if (reasons.length) {
      for (const r of reasons) {
        const rule = r.split(":")[0];
        excludedByRule[rule] = (excludedByRule[rule] ?? 0) + 1;
      }
      excluded.push({
        key, company: c.company, role: c.role, location: c.location, link: c.link,
        internalId: c.internalId, employerTier: c.employerTier, firstSeen: c.firstSeen, reasons
      });
      continue;
    }
    if (c.isNew) newCount++;
    kept.push(c);
  }

  // Band (primary > London bridge > backup) dominates; fitScore only breaks ties within a
  // band, so the developer-first, sponsor-likely rows rise above the ops/consultancy
  // volume instead of being buried by source order.
  const ordered = [...kept].sort((a, b) =>
    (primaryFilters.length ? band(a) - band(b) : 0)
    || b.fitScore - a.fitScore
    || Number(b.isNew) - Number(a.isNew)
  );
  const primaryCount = primaryFilters.length ? ordered.filter(isPrimary).length : 0;
  const bridgeCount = ordered.filter((c) => c.track === "london-bridge").length;
  const londonCount = ordered.filter((c) => c.track === "london").length;
  const outOfScopeFirstSeen = { ...(previous.outOfScopeFirstSeen ?? {}) };
  for (const c of previous.candidates ?? []) if (c.track && c.firstSeen) outOfScopeFirstSeen[c.key] = c.firstSeen;
  for (const c of [...ordered, ...excluded]) delete outOfScopeFirstSeen[c.key];

  // Clamp descriptions only now that primary/backup is known, so top-region rows keep
  // more of their text than the backup tier.
  for (const c of ordered) {
    c.description = clampJd(c.description, band(c) <= 1 ? JD_PRIMARY_MAX : JD_BACKUP_MAX);
  }

  const failed = sourceReport.filter((s) => s.error);
  const out = {
    meta: {
      fetchedAt: new Date().toISOString(),
      sourceCount: sources.length,
      london,
      sourcesFailed: failed.map((s) => `${s.company}: ${s.error}`),
      candidateCount: ordered.length,
      primaryCount,
      bridgeCount,
      londonCount,
      newCount,
      excludedCount: excluded.length,
      excludedByRule,
      needsSponsorship,
      http: httpStats,
      note: "Live ATS-API candidates for the search agent to curate (rubric/dedupe/salary). Not yet filtered against roles[] — cross-check before logging. QUEUE ORDER: primary region first (the first `primaryCount` rows), then LONDON (`track:\"london-bridge\"`, `bridgeCount` rows: employers that also have a real Swiss engineering hub; and, only when `meta.london` is \"all\", `track:\"london\"`, `londonCount` rows: every other employer), then the backup tier (Munich/Paris). Within a band rows are sorted by `fitScore`, which includes the employer's sponsorship tier for Swiss rows. EMPLOYER TIER (`employerTier`, from dashboard/scripts/employer_tiers.json; `tierInferred:true` = default guess): A = sponsors third-country hires routinely, IO = international organisation outside the quota system, B = sponsors selectively (referral/recruiter first), C = rarely sponsors (warm intro only). `route` is the recommended way in (APPLY / REFERRAL_FIRST / WARM_INTRO_ONLY / LONDON_BRIDGE / UK_DIRECT / EU_TRACK). HARD EXCLUSIONS: rows matching a family rule (permit-required, german-only, fixed-term, years above the limit, people-manager title, ATS-closed) are NOT in candidates[] — they are listed in `excluded[]` with `reasons`, so nothing is silently lost; do not log them unless you read the ad and the rule clearly misfired (say so in the run summary). `sourceReport[].allInternalIds` lists every requisition id fetched per source — an id present there but absent from candidates[] was FILTERED OUT or EXCLUDED, NOT closed; do not archive on that basis. `meta.sourcesFailed` lists sources that errored this harvest — absence from those employers means nothing. `description` keeps the START and the END of the job ad; a long one has its MIDDLE replaced by '[… middle of description elided …]' — judge level/language/permit from the text AFTER the marker. `isNew` marks postings not present in the previous harvest — work those FIRST. `priorVerdict`/`priorReason` carry a decision already recorded in tracking/candidate_decisions.json: do NOT re-litigate a REJECTED row unless its title or description changed. `tags` are deterministic hints — developer-first, senior, ops-shaped, consultancy, language-bar, german-only, contract, weak-language, permit-required, aggregator. `aggregator` rows come from a job board: log them with linkStatus UNVERIFIED and resolve the employer link later."
    },
    sourceReport,
    candidates: ordered,
    excluded,
    outOfScopeFirstSeen
  };

  await writeJsonAtomic(outPath, out);

  const ok = sourceReport.length - failed.length;
  console.log(
    `ATS harvest: ${ordered.length} candidates (${primaryCount} primary, ${bridgeCount} London at Swiss-linked employers, ${londonCount} other London) + ${excluded.length} auto-excluded from ${ok}/${sourceReport.length} sources -> tracking/ats_candidates.json`
  );
  console.log(`  HTTP: ${httpStats.requests} requests, ${httpStats.rateLimited} rate-limited responses, ${httpStats.retries} retries`);
  if (Object.keys(excludedByRule).length) console.log(`  Excluded by rule: ${JSON.stringify(excludedByRule)}`);
  for (const s of sourceReport) {
    console.log(`  ${s.error ? "✗" : "✓"} ${s.company} (${s.provider}): ${s.error ? s.error : `${s.kept}/${s.fetched} kept`}${s.facetUsed ? ` [facet ${s.facetUsed}]` : ""}`);
  }
}

main().catch((err) => {
  console.error("fetch_ats failed:", err.message);
  process.exit(1);
});
