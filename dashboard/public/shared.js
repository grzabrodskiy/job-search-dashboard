// Rules shared by the browser (public/app.js) and the server (server.mjs): how a role's
// displayed status is derived, how roles are ranked, and which locations a run covers.
// Plain ES module, no dependencies.

export const ARCHIVE_AGE_DAYS = 30;
export const ACTIVE_STATUSES = new Set(["NEW", "OPEN"]);
export const STATUS_LABELS = new Map([
  ["NEW", "New"],
  ["OPEN", "Open"],
  ["APPLIED", "Applied"],
  ["DECLINED", "Declined"],
  ["ARCHIVED", "Archived"]
]);
export const LINK_STATUS_LABELS = new Map([
  ["VERIFIED", "Apply verified"],
  ["DIRECT", "Direct posting"],
  ["SEARCH", "Search page"],
  ["UNVERIFIED", "Unverified"],
  ["STALE", "Stale / filled"]
]);

// Age is measured from when the role was added (createdDate), NOT lastUpdate, so a family
// comment or checkbox edit can't reset the auto-archive clock.
export function ageDays(role, now = Date.now()) {
  const ref = role.createdDate || role.updatedAt;
  const then = ref ? new Date(ref).getTime() : NaN;
  return Number.isNaN(then) ? 0 : (now - then) / 86400000;
}

// Displayed status, derived from the agent's base status + family checkboxes + age.
export function computeStatus(role, now = Date.now()) {
  if (role.userRejected || role.status === "DECLINED") return "DECLINED";
  if (role.userApplied || role.status === "APPLIED") return "APPLIED";
  if (role.status === "ARCHIVED" || ageDays(role, now) >= ARCHIVE_AGE_DAYS) return "ARCHIVED";
  return role.status === "NEW" ? "NEW" : "OPEN";
}

// Nobody has opened the employer's own posting for this role, so it may be closed or in
// another city. It is labelled in every list and never shown as HIGH.
export const isUnconfirmed = (role) => !["VERIFIED", "DIRECT"].includes(role.linkStatus);
export const shownPriority = (role) => (role.priority === "HIGH" && isUnconfirmed(role) ? "MEDIUM" : role.priority);

const PRIORITY_WEIGHT = { HIGH: 3, MEDIUM: 2, LOW: 1 };
const TIER_WEIGHT = { A: 2, IO: 2, B: 1, C: -1 };

// Ranking: priority, freshness, then how reachable the job is. A Swiss role depends on the
// employer's willingness to run a permit case; a London role needs no Swiss permit, and
// one at an employer with a Swiss hub (bridge) also opens an internal move later.
export function roleScore(role, meta = {}, now = Date.now()) {
  const place = meta.region === "CH" ? 2 + (TIER_WEIGHT[meta.tier] ?? 0)
    : meta.region === "LONDON" ? (meta.bridge ? 2 : 1)
    : 0;
  return (PRIORITY_WEIGHT[shownPriority(role)] ?? 1) + (computeStatus(role, now) === "NEW" ? 1 : 0) + place;
}

// ---- Search scope of a run ----

// How much of London a run covers:
//   off    — no London roles
//   bridge — only employers that also have a Swiss engineering hub
//   all    — every employer the harvester or the agent can find
export const LONDON_SCOPES = ["off", "bridge", "all"];

// Accepts today's payload, plus requests and saved preferences from before the London
// option existed, which carried a yes/no `includeLondonBridge`.
export function normalizeScope(input) {
  const x = input ?? {};
  const legacy = x.includeLondonBridge === false ? "off" : "bridge";
  return {
    includeSwitzerland: x.includeSwitzerland !== false,
    london: LONDON_SCOPES.includes(x.london) ? x.london : legacy,
    includeMunichParis: x.includeMunichParis === true,
    includeEmployerEurope: x.includeEmployerEurope === true
  };
}

export function scopeIsEmpty(scope) {
  return !scope.includeSwitzerland && scope.london === "off" && !scope.includeMunichParis && !scope.includeEmployerEurope;
}

export function describeScope(input) {
  const s = normalizeScope(input);
  return [
    s.includeSwitzerland && "Switzerland",
    s.london === "all" && "London (all employers)",
    s.london === "bridge" && "London (Swiss-linked employers)",
    s.includeMunichParis && "Munich & Paris",
    s.includeEmployerEurope && "current employer, Europe-wide"
  ].filter(Boolean).join(" + ") || "no location";
}
