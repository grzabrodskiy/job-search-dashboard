// Generates reports/search_results.md from the tracker. Used by the server after each save
// and by scripts/regen-report.mjs.

import { ACTIVE_STATUSES, LINK_STATUS_LABELS, STATUS_LABELS, computeStatus, roleScore, shownPriority } from "../public/shared.js";

function escapeCell(value = "") {
  return String(value)
    .replace(/\r?\n/g, "<br>")
    .replace(/\|/g, "\\|")
    .trim();
}

function linkCell(label, url) {
  if (!url) return "";
  return `[${escapeCell(label || "Link")}](${url})`;
}

function statusLabel(value) {
  return STATUS_LABELS.get(value) ?? value ?? "";
}

function statusCell(role) {
  const label = statusLabel(computeStatus(role));
  const note = String(role.statusNote ?? "").trim();
  if (!note) return label;
  const upperNote = note.toUpperCase();
  if (upperNote === label.toUpperCase() || upperNote.startsWith(`${label.toUpperCase()} -`)) return note;
  return `${label} - ${note}`;
}

function markdownRow(cells) {
  return `| ${cells.join(" | ")} |`;
}

function dateOnly(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 10);
}

function currentDateZurich() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Zurich",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function isApplication(role) {
  return computeStatus(role) === "APPLIED";
}

function bestJobsSorted(roles, roleMeta) {
  return roles
    .filter((role) => ACTIVE_STATUSES.has(computeStatus(role)))
    .sort((a, b) => roleScore(b, roleMeta[b.id]) - roleScore(a, roleMeta[a.id]) || String(b.lastUpdate || "").localeCompare(String(a.lastUpdate || "")));
}

function roleMarkdownRow(role) {
  return markdownRow([
    escapeCell(role.id),
    escapeCell(role.lastUpdate || role.createdDate),
    escapeCell(role.company),
    escapeCell(role.role),
    escapeCell(role.internalId),
    escapeCell(role.location),
    linkCell("Link", role.link),
    escapeCell(statusCell(role)),
    role.peerReviewed ? "Yes" : "No",
    escapeCell(shownPriority(role)),
    escapeCell(LINK_STATUS_LABELS.get(role.linkStatus) ?? role.linkStatus),
    escapeCell(role.salaryRange),
    escapeCell(role.fitRiskSummary || role.nextAction),
    escapeCell(role.comments)
  ]);
}

export function generateMarkdown(data, roleMeta = {}) {
  const updated = data.meta?.updatedLabel || currentDateZurich();
  const roles = data.roles ?? [];
  const header = "| ID | Updated | Company | Role | Internal ID | Location | Link | Status | Peer reviewed | Priority | Link Status | Salary Range | Fit / Next | Comments |\n|----|---------|---------|------|-------------|----------|------|--------|---------------|----------|-------------|--------------|------------|----------|";
  const emptyRow = "| | | | | | | | | | | | | | |";

  const best = bestJobsSorted(roles, roleMeta).slice(0, 20).map(roleMarkdownRow);
  const apps = roles.filter(isApplication)
    .sort((a, b) => String(b.appliedDate || b.lastUpdate || "").localeCompare(String(a.appliedDate || a.lastUpdate || "")))
    .map(roleMarkdownRow);
  const all = [...roles]
    .sort((a, b) => String(b.lastUpdate || "").localeCompare(String(a.lastUpdate || "")))
    .map(roleMarkdownRow);

  const gmailRows = (data.gmailUpdates ?? []).map((row) =>
    markdownRow([
      escapeCell(row.date),
      escapeCell(row.company),
      escapeCell(row.roleOrId),
      escapeCell(row.result),
      escapeCell(row.trackerUpdate)
    ])
  );

  const latest = latestRunSummary(data.runSummaries);
  const latestRunMd = latest
    ? `- Date: ${escapeCell(latest.date)}${latest.agent ? ` (${escapeCell(latest.agent)})` : ""}
- New roles: ${latest.newRoles ?? "—"}; Archived: ${latest.archived ?? "—"}; Removed: ${latest.removed ?? "—"}
- Emails — applications: ${latest.emails?.applications ?? "—"}; replies: ${latest.emails?.replies ?? "—"}; rejections: ${latest.emails?.rejections ?? "—"}; interviews: ${latest.emails?.interviews ?? "—"}
- Highlights: ${escapeCell(latest.highlights || "—")}
- Market state: ${escapeCell(latest.marketNotes || "—")}`
    : "_No run summary recorded yet._";

  return `# Consolidated Search Results

Last updated: ${updated}
Canonical source: \`tracking/search_results.json\`. This file is generated from the JSON — do not hand-edit. Each role is one row with a permanent ID (\`R-####\`) and a single shared status.

## Latest Run Summary

${latestRunMd}

## Status Model

Five statuses: \`NEW\` (recently added; stays NEW for 7 days from createdDate, then demoted to OPEN on the next scheduled run), \`OPEN\` (active candidate), \`APPLIED\` (family ticked Applied or recruiter evidence), \`DECLINED\` (rejected by the candidate/family or by the employer), \`ARCHIVED\` (closed, or 30+ days idle). The agent sets the base \`status\`; the family ticks \`userApplied\`/\`userRejected\`; the display status is derived. \`Link Status\`: VERIFIED, DIRECT, SEARCH, UNVERIFIED, STALE. \`Peer reviewed\` means the other model checked it.

## Best Jobs (ranked)

Active roles (NEW/OPEN) by priority, location and how likely the employer is to sponsor.

${header}
${best.length ? best.join("\n") : emptyRow}

## Applications (applied / in pipeline)

${header}
${apps.length ? apps.join("\n") : emptyRow}

## All Roles

Most recently updated first.

${header}
${all.length ? all.join("\n") : emptyRow}

## Latest Gmail Status Updates

| Date | Company | Role / ID | Result | Tracker Update |
|------|---------|-----------|--------|----------------|
${gmailRows.length ? gmailRows.join("\n") : "| | | | | |"}
`;
}

// Several runs share a date, so date alone does not identify the newest one: sorting
// by date is stable, which handed the generated report the FIRST (oldest) summary of
// the newest date while the dashboard showed the last. Break ties on array position —
// later index = newer, since summaries are appended. MUST match renderRunSummary() in
// public/app.js, which ranks the same way.
function latestRunSummary(runSummaries) {
  return (runSummaries ?? [])
    .map((s, i) => ({ s, i }))
    .sort((a, b) => String(b.s.date || "").localeCompare(String(a.s.date || "")) || b.i - a.i)[0]?.s;
}
