// Merge the family's dashboard edits into the tracker. The browser sends only the fields
// that were actually changed ({ roles: [{ id, comments }] }), so an open tab with old data
// cannot overwrite what an agent has written since.

// How an application was made, and how far it got. The funnel view groups by these.
export const CHANNELS = ["COLD", "REFERRAL", "RECRUITER", "INBOUND", "NETWORK"];
export const STAGES = ["SCREEN", "ASSESSMENT", "INTERVIEW", "FINAL", "OFFER"];

// field -> does this value belong there? The agent owns everything else on a role.
const EDITABLE = {
  userApplied: (v) => typeof v === "boolean",
  userRejected: (v) => typeof v === "boolean",
  comments: (v) => typeof v === "string",
  channel: (v) => v === "" || CHANNELS.includes(v),
  stage: (v) => v === "" || STAGES.includes(v)
};

export function mergeDashboardEdits(current, incoming, now = new Date().toISOString()) {
  const today = now.slice(0, 10);
  const byId = new Map((Array.isArray(incoming?.roles) ? incoming.roles : []).map((r) => [r.id, r]));
  const roles = (Array.isArray(current?.roles) ? current.roles : []).map((row) => {
    const edit = byId.get(row.id);
    if (!edit) return row;
    const next = { ...row };
    let changed = false;
    for (const [field, valid] of Object.entries(EDITABLE)) {
      if (!Object.hasOwn(edit, field) || !valid(edit[field])) continue;
      const value = edit[field];
      if (value === (row[field] ?? (typeof value === "boolean" ? false : ""))) continue;
      changed = true;
      if (value === "" && field !== "comments") delete next[field];
      else next[field] = value;
    }
    if (!changed) return row;
    // Stamp an applied date the first time the family marks the role applied.
    if (next.userApplied && !next.appliedDate) next.appliedDate = today;
    return { ...next, lastUpdate: today, updatedAt: now };
  });
  return { ...current, roles };
}
