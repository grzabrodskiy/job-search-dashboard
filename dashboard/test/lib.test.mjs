import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeStatus, describeScope, isUnconfirmed, normalizeScope, roleScore, scopeIsEmpty, shownPriority } from "../public/shared.js";
import { londonTrack, regionOf, routeFor } from "../lib/employers.mjs";
import { locationScopeText } from "../lib/scope.mjs";
import { mergeDashboardEdits } from "../lib/edits.mjs";
import { refuseReason } from "../lib/guard.mjs";
import { readJson, withLock, writeJsonAtomic } from "../lib/store.mjs";
import { parseJobList, parseJobPage } from "../lib/brassring.mjs";
import { parseSearch } from "../lib/microsoft.mjs";
import { generateMarkdown } from "../lib/report.mjs";

test("regions: London, other UK, and Swiss look-alikes", () => {
  const cases = {
    "London, England, GBR": "LONDON", "GB-London": "LONDON", "Remote (UK)": "LONDON", "United Kingdom": "LONDON",
    "Birmingham, United Kingdom": "UK", "Leeds, UK": "UK",
    "Zug, CH": "CH", "London; Zurich": "CH", "Gland, Switzerland": "CH",
    "Paris, France": "EU", "Shanghai, China": "OTHER", "Kyiv, Ukraine": "OTHER", "": "OTHER"
  };
  for (const [location, region] of Object.entries(cases)) assert.equal(regionOf(location), region, location);
});

test("London scope decides which rows are kept", () => {
  const track = (bridge, london, region = "LONDON") => londonTrack({ region, bridge, london });
  assert.equal(track(true, "off"), "");
  assert.equal(track(true, "bridge"), "london-bridge");
  assert.equal(track(false, "bridge"), "");
  assert.equal(track(false, "all"), "london");
  assert.equal(track(false, "all", "UK"), "");
});

test("a London role never needs the Swiss permit route", () => {
  assert.equal(routeFor({ tier: "C", region: "LONDON", bridge: false }), "UK_DIRECT");
  assert.equal(routeFor({ tier: "C", region: "CH", bridge: false }), "WARM_INTRO_ONLY");
});

test("scope: defaults, old requests and empty choice", () => {
  assert.equal(normalizeScope({}).london, "bridge");
  assert.equal(normalizeScope({ includeLondonBridge: false }).london, "off");
  assert.equal(normalizeScope({ london: "all" }).london, "all");
  assert.equal(normalizeScope({ london: "nonsense" }).london, "bridge");
  assert.ok(scopeIsEmpty(normalizeScope({ includeSwitzerland: false, london: "off" })));
  assert.equal(describeScope({ includeSwitzerland: false, london: "all" }), "London (all employers)");
});

test("prompt text follows the scope", () => {
  const all = locationScopeText({ includeSwitzerland: false, london: "all" });
  assert.match(all, /ALL EMPLOYERS, IN SCOPE/);
  assert.match(all, /SWITZERLAND — OFF/);
  assert.doesNotMatch(all, /London roles at any other employer stay out/);
  assert.match(locationScopeText({}), /London roles at any other employer stay out/);
  assert.match(locationScopeText({}, { hasNotes: true }), /PRIORITY INSTRUCTION/);
});

test("edits change only the fields that were sent", () => {
  const current = { meta: { nextId: "R-0003" }, roles: [{ id: "R-0001", stage: "INTERVIEW", comments: "agent wrote this", status: "OPEN" }, { id: "R-0002", status: "NEW" }] };
  const out = mergeDashboardEdits(current, { roles: [{ id: "R-0001", userApplied: true }, { id: "R-9999", comments: "x" }] }, "2026-12-31T10:00:00.000Z");
  assert.equal(out.roles.length, 2);
  assert.equal(out.meta.nextId, "R-0003");
  assert.deepEqual([out.roles[0].stage, out.roles[0].comments, out.roles[0].appliedDate], ["INTERVIEW", "agent wrote this", "2026-12-31"]);
  assert.equal(out.roles[1], current.roles[1]);
});

test("edits ignore agent-owned fields and bad values", () => {
  const current = { roles: [{ id: "R-0001", status: "OPEN", stage: "SCREEN" }] };
  const out = mergeDashboardEdits(current, { roles: [{ id: "R-0001", status: "ARCHIVED", stage: "HIRED", userApplied: "yes" }] });
  assert.deepEqual(out.roles[0], current.roles[0]);
  assert.equal("stage" in mergeDashboardEdits(current, { roles: [{ id: "R-0001", stage: "" }] }).roles[0], false);
});

test("only local, same-origin requests are served", () => {
  const ask = (method, headers) => refuseReason({ method, headers });
  assert.equal(ask("GET", { host: "127.0.0.1:3000" }), "");
  assert.equal(ask("POST", { host: "localhost:3000", origin: "http://localhost:3000" }), "");
  assert.equal(ask("POST", { host: "localhost:3000" }), "");
  assert.notEqual(ask("POST", { host: "localhost:3000", origin: "https://evil.example" }), "");
  assert.notEqual(ask("POST", { host: "localhost:3000", origin: "null" }), "");
  assert.notEqual(ask("GET", { host: "evil.example:3000" }), "");
});

test("store: a corrupt file is an error, a missing one is not, and updates queue", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jobs-"));
  const file = join(dir, "x.json");
  assert.deepEqual(await readJson(file, { n: 0 }), { n: 0 });
  const bump = () => withLock(file, async () => writeJsonAtomic(file, { n: (await readJson(file, { n: 0 })).n + 1 }));
  await Promise.all(Array.from({ length: 20 }, bump));
  assert.equal(JSON.parse(await readFile(file, "utf8")).n, 20);
  await writeFile(file, "{ half");
  await assert.rejects(readJson(file, {}), /not valid JSON/);
  await assert.rejects(bump(), /not valid JSON/);
  assert.equal(await readFile(file, "utf8"), "{ half");
});

test("status, ranking and the generated texts agree", () => {
  const today = new Date().toISOString().slice(0, 10);
  const roles = [
    { id: "R-0001", company: "SwissCo", role: "Engineer", location: "Zurich", status: "OPEN", priority: "MEDIUM", createdDate: today },
    { id: "R-0002", company: "LondonCo", role: "Engineer", location: "London", status: "OPEN", priority: "MEDIUM", createdDate: today },
    { id: "R-0003", company: "OldCo", role: "Engineer", location: "Zug", status: "OPEN", createdDate: "2020-01-01" }
  ];
  const roleMeta = { "R-0001": { tier: "C", region: "CH", route: "WARM_INTRO_ONLY" }, "R-0002": { tier: "A", region: "LONDON", bridge: true, route: "LONDON_BRIDGE" }, "R-0003": { region: "CH" } };
  assert.equal(computeStatus(roles[2]), "ARCHIVED");
  assert.ok(roleScore(roles[1], roleMeta["R-0002"]) > roleScore(roles[0], roleMeta["R-0001"]));
  const md = generateMarkdown({ roles }, roleMeta);
  const best = md.slice(md.indexOf("## Best Jobs"), md.indexOf("## Applications"));
  assert.ok(best.indexOf("LondonCo") < best.indexOf("SwissCo"));
  assert.doesNotMatch(best, /OldCo/);
});

test("Brassring: job list and job page are read into plain rows", () => {
  const q = (o) => Object.entries(o).map(([QuestionName, Value]) => ({ QuestionName, Value }));
  const [job, both] = parseJobList({ Jobs: { Job: [
    { Link: "https://jobs.example/1", Questions: q({ reqid: "353946", jobtitle: "Architect &amp; Lead", formtext23: "Schweiz - Zürich ", lastupdated: "22-Dec-2026" }) },
    { Link: "https://jobs.example/2", Questions: q({ reqid: "2", jobtitle: "Quant", formtext23: "United Kingdom, United States - New York" }) }
  ] } });
  assert.deepEqual([job.id, job.role, job.location, job.postedAt], ["353946", "Architect & Lead", "Switzerland - Zürich", "2026-12-22"]);
  assert.equal(regionOf(job.location), "CH");
  assert.equal(both.location, "United Kingdom; United States - New York");
  assert.equal(regionOf(both.location), "LONDON");

  const fields = [
    { VerityZone: "formtext2", QuestionName: "City", AnswerValue: "London" },
    { VerityZone: "jobdescription", QuestionName: "Key responsibilities", AnswerValue: '<b>Build "things"</b> &amp; more' },
    { VerityZone: "formtext60", QuestionName: "About us", AnswerValue: "x".repeat(200) }
  ];
  const value = JSON.stringify({ Jobdetails: { JobDetailQuestions: fields } }).replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  const page = parseJobPage(`<input id="preLoadJSON" type="hidden" value="${value}">`);
  assert.equal(page.city, "London");
  assert.match(page.html, /Build "things"<\/b> &amp; more/);
  assert.doesNotMatch(page.html, /About us/);
  assert.equal(parseJobPage("<html></html>"), null);
});

test("a role nobody confirmed is never shown as HIGH", () => {
  for (const linkStatus of ["UNVERIFIED", "SEARCH", "STALE", undefined]) {
    assert.ok(isUnconfirmed({ linkStatus }));
    assert.equal(shownPriority({ priority: "HIGH", linkStatus }), "MEDIUM");
  }
  assert.equal(shownPriority({ priority: "HIGH", linkStatus: "VERIFIED" }), "HIGH");
  assert.equal(shownPriority({ priority: "LOW", linkStatus: "UNVERIFIED" }), "LOW");
  const role = { priority: "HIGH", status: "OPEN", createdDate: new Date().toISOString() };
  assert.ok(roleScore({ ...role, linkStatus: "DIRECT" }) > roleScore({ ...role, linkStatus: "SEARCH" }));
});

test("Microsoft: the job list keeps each job's real city", () => {
  const { count, jobs } = parseSearch({ data: { count: 3, positions: [
    { id: 11, displayJobId: "200000001", name: "Principal Software Engineer", locations: ["Switzerland, Zürich, Zürich"], postedTs: 1797417302 },
    { id: 12, displayJobId: "200000002", name: "Senior Software Engineer", locations: ["United States, Washington, Redmond"] },
    { id: 13, displayJobId: "200000003", name: "Engineer", locations: ["United Kingdom, Multiple Locations, Multiple Locations", "United Kingdom, London, London"] }
  ] } });
  assert.equal(count, 3);
  assert.deepEqual(jobs.map((j) => j.location), ["Zürich, Switzerland", "Redmond, United States", "United Kingdom; London, United Kingdom"]);
  assert.deepEqual(jobs.map((j) => regionOf(j.location)), ["CH", "OTHER", "LONDON"]);
  assert.deepEqual([jobs[0].internalId, jobs[0].link, jobs[0].postedAt], ["200000001", "https://apply.careers.microsoft.com/careers/job/11", "2026-12-16"]);
  assert.equal(parseSearch({ error: "changed" }), null);
});
