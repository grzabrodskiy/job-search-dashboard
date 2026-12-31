// Turns the run dialog's "where to search" choices into the location rule in the prompt.

import { normalizeScope } from "../public/shared.js";

const LONDON_TEXT = {
  off: "LONDON — OFF THIS RUN: do not log London roles.",
  bridge: "LONDON — SWISS-LINKED EMPLOYERS ONLY: London roles at employers flagged `bridge: true` in dashboard/scripts/employer_tiers.json (harvest rows with track:\"london-bridge\") are in scope. Apply the normal rubric; prefer teams that also exist at the Swiss hub; cap them at MEDIUM unless the fit is exceptional; and say in statusNote which Swiss hub the employer has. London roles at any other employer stay out of scope.",
  all: "LONDON — ALL EMPLOYERS, IN SCOPE THIS RUN: log qualifying London roles at ANY employer (harvest rows with track:\"london\" and track:\"london-bridge\"). This overrides every instruction elsewhere that limits London to `bridge: true` employers. London roles need no Swiss permit, so employer tier, 'referral first', 'warm intro only' and the MEDIUM cap do NOT apply to them: set priority from the match rubric alone, HIGH included, and set nextAction to apply directly when the fit is good. An ad that says it cannot sponsor UK visas is not a problem if config/candidate.json says the candidate can already work in the UK. For a `bridge: true` employer, mention the Swiss hub in statusNote as a plus. Give salaryRange in GBP. The harvest covers a limited list of London employers, so spend part of the web-search budget on London roles at target employers it misses. State in the run summary how many London rows you read and logged."
};

export function locationScopeText(input, { currentEmployer = "", hasNotes = false } = {}) {
  const s = normalizeScope(input);
  const parts = [];
  if (s.includeSwitzerland) parts.push("SWITZERLAND (primary: Zurich > Zug > Geneva > Basel > Bern/Lausanne/Lugano).");
  if (s.includeMunichParis) parts.push("MUNICH and PARIS (secondary).");
  parts.push(LONDON_TEXT[s.london]);
  if (!s.includeSwitzerland) parts.push("SWITZERLAND — OFF THIS RUN: do not add new Swiss roles.");
  if (!s.includeMunichParis) parts.push("Munich and Paris are out of scope.");
  parts.push("Do NOT log roles in any other location, even a strong fit. Verify the real city on the posting; never infer it.");

  // Opt-in widening for the current employer only: an internal-style move is worth chasing
  // across Europe even though the geography is far outside the default scope.
  if (s.includeEmployerEurope) {
    const e = currentEmployer || "the candidate's current employer";
    parts.push(`${e.toUpperCase()} — EUROPE-WIDE THIS RUN: in addition, ${e} roles in ANY European country are in scope. This applies to ${e} ONLY. Apply the same level/role/language bar, follow the CURRENT EMPLOYER rules stated later in this prompt, and report which ${e} European locations you searched and what you found (including "nothing qualifying").`);
  }
  // The family's per-run note outranks this scope. Without this carve-out the two
  // contradict each other whenever the note names a city the scope omits.
  if (hasNotes) {
    parts.push("EXCEPTION: the PRIORITY INSTRUCTION at the top of this prompt outranks this scope. If it names a city, country, or region not listed above, that location IS in scope for this run — search it, log qualifying roles normally, and state in the run summary what you found there (including \"nothing qualifying\"). The scope above still governs every location the instruction does not name.");
  }
  return parts.join(" ");
}
