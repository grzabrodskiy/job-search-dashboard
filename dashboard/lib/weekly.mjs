// Weekly summary: a plain-text email built deterministically from the tracker, so the
// numbers are exact and nothing is left to an LLM. Claude only delivers it (Gmail).

import { computeStatus, roleScore } from "../public/shared.js";

const ROUTE_LABELS = {
  APPLY: "apply directly",
  REFERRAL_FIRST: "referral first",
  WARM_INTRO_ONLY: "warm intro only",
  LONDON_BRIDGE: "London bridge",
  UK_DIRECT: "UK, apply directly",
  EU_TRACK: "EU track"
};
const STAGE_LABELS = { SCREEN: "recruiter screen", ASSESSMENT: "assessment", INTERVIEW: "interviews", FINAL: "final round", OFFER: "offer" };

const iso = (d) => d.toISOString().slice(0, 10);
const daysAgo = (dateStr, now) => {
  const t = new Date(dateStr).getTime();
  return Number.isNaN(t) ? null : Math.floor((now.getTime() - t) / 86400000);
};
const fmtDay = (d) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/**
 * @param {object} p
 * @param {object[]} p.roles      tracker roles
 * @param {object}   p.roleMeta   id -> {tier, route, region, bridge, linkHealth}
 * @param {object[]} p.contacts
 * @param {object[]} p.requests   dashboard run requests
 * @param {object}   p.harvest    harvest meta (sourcesFailed, …)
 * @param {string}   p.displayName
 * @param {string}   p.dashboardUrl
 * @param {Date}     [p.now]
 */
export function buildWeeklySummary({ roles = [], roleMeta = {}, contacts = [], requests = [], harvest = null, displayName = "", dashboardUrl = "", now = new Date() }) {
  const weekStart = new Date(now.getTime() - 7 * 86400000);
  const inWeek = (d) => d && d >= iso(weekStart) && d <= iso(now);
  const meta = (r) => roleMeta[r.id] ?? {};
  const line = (r, extra = "") => {
    const m = meta(r);
    const tag = [m.tier && m.region === "CH" ? `Tier ${m.tier}` : "", ROUTE_LABELS[m.route] || ""].filter(Boolean).join(", ");
    return `- ${r.company}: ${r.role} (${r.location || "location n/a"})${tag ? ` [${tag}]` : ""}${extra}${r.link ? `\n  ${r.link}` : ""}`;
  };

  const newRoles = roles.filter((r) => inWeek(r.createdDate));
  const applied = roles.filter((r) => (r.userApplied || r.status === "APPLIED") && inWeek(r.appliedDate));
  const rejected = roles.filter((r) => r.status === "DECLINED" && inWeek(r.lastUpdate));
  const live = roles.filter((r) => r.stage && (r.stage === "OFFER" || computeStatus(r, now.getTime()) !== "DECLINED"))
    .filter((r) => (daysAgo(r.lastUpdate || r.createdDate, now) ?? 0) <= 60);
  const active = roles.filter((r) => ["NEW", "OPEN"].includes(computeStatus(r, now.getTime())));
  const best = active.filter((r) => meta(r).linkHealth !== "MISSING").sort((a, b) => roleScore(b, meta(b), now.getTime()) - roleScore(a, meta(a), now.getTime())).slice(0, 6);
  const gone = active.filter((r) => meta(r).linkHealth === "MISSING");
  const soon = iso(new Date(now.getTime() + 7 * 86400000));
  const followContacts = contacts.filter((c) => c.status !== "DORMANT" && c.nextDate && c.nextDate <= soon);
  const silent = roles.filter((r) => computeStatus(r, now.getTime()) === "APPLIED" && !r.stage && r.appliedDate)
    .map((r) => ({ r, d: daysAgo(r.appliedDate, now) })).filter(({ d }) => d !== null && d >= 7 && d <= 45);
  const outreach = contacts.filter((c) => inWeek(c.lastContact));

  const runs = requests.filter((q) => inWeek(String(q.startedAt || q.createdAt || "").slice(0, 10)) && /FULL_RUN$/.test(q.type || ""));
  const runsOk = runs.filter((q) => q.status === "COMPLETED").length;
  const runsFailed = runs.filter((q) => ["FAILED", "STOPPED_BY_USER"].includes(q.status));

  const subject = `Job search, week to ${fmtDay(now)}: ${newRoles.length} new role${newRoles.length === 1 ? "" : "s"}, ${applied.length} application${applied.length === 1 ? "" : "s"}, ${live.length} live process${live.length === 1 ? "" : "es"}`;

  const out = [];
  out.push(`Weekly job-search summary${displayName ? ` for ${displayName}` : ""}, ${fmtDay(weekStart)} to ${fmtDay(now)}.`, "");
  out.push("THIS WEEK");
  out.push(`- New roles found: ${newRoles.length}`);
  out.push(`- Applications sent: ${applied.length}`);
  out.push(`- Rejections received: ${rejected.length}`);
  out.push(`- People contacted: ${outreach.length}`);
  out.push(`- Live processes (screen, test or interview): ${live.length}`);
  out.push(`- Automatic search runs: ${runsOk} completed${runsFailed.length ? `, ${runsFailed.length} failed` : ""}`);
  out.push("");

  if (live.length) {
    out.push("LIVE PROCESSES");
    live.forEach((r) => out.push(line(r, `: ${STAGE_LABELS[r.stage] || r.stage}`)));
    out.push("");
  }
  out.push("DO THIS WEEK");
  const todo = [];
  followContacts.forEach((c) => todo.push(`- Follow up with ${c.name || "contact"}${c.company ? ` (${c.company})` : ""}: ${c.nextStep || "next step"}${c.nextDate ? `, due ${c.nextDate}` : ""}`));
  silent.slice(0, 5).forEach(({ r, d }) => todo.push(`- No reply from ${r.company} after ${d} days (${r.role}). Nudge the recruiter or ask a contact there to flag it.`));
  if (!todo.length) todo.push("- No follow-ups due.");
  out.push(...todo, "");

  out.push("BEST OPEN ROLES");
  if (best.length) best.forEach((r) => out.push(line(r)));
  else out.push("- None open right now.");
  out.push("");

  if (newRoles.length) {
    out.push("NEW THIS WEEK");
    newRoles.slice(0, 10).forEach((r) => out.push(line(r)));
    if (newRoles.length > 10) out.push(`- …and ${newRoles.length - 10} more on the dashboard.`);
    out.push("");
  }
  if (rejected.length) {
    out.push("REJECTIONS");
    rejected.forEach((r) => out.push(`- ${r.company}: ${r.role}`));
    out.push("");
  }

  const notes = [];
  if (gone.length) notes.push(`${gone.length} open role(s) are no longer listed by the employer and are probably closed.`);
  if (runsFailed.length) notes.push(`Failed runs: ${runsFailed.map((q) => `${String(q.startedAt || "").slice(0, 10)} (${q.error || q.status})`).join("; ")}.`);
  const failedSources = harvest?.sourcesFailed ?? [];
  if (failedSources.length) notes.push(`${failedSources.length} employer job sources could not be read in the last harvest (mostly Workday rate limits); those employers need a manual check.`);
  if (notes.length) {
    out.push("SYSTEM NOTES");
    notes.forEach((n) => out.push(`- ${n}`));
    out.push("");
  }
  if (dashboardUrl) out.push(`Dashboard (on the home Mac): ${dashboardUrl}`);
  out.push("This email was generated automatically from the job-search tracker.");

  return { subject, text: out.join("\n"), stats: { newRoles: newRoles.length, applied: applied.length, rejected: rejected.length, live: live.length, runsOk, runsFailed: runsFailed.length } };
}
