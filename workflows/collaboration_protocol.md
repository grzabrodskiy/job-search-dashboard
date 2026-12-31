# Co-Recruiter Collaboration Protocol (Claude + Codex)

Claude and Codex work as **two colleague recruiters** on the same desk for one candidate (see `config/candidate.json`).
Goal: complementary coverage, no collisions, no duplicated effort, one consistent shortlist.
This file is shared. Both agents read it at the start of any job-search work (see `workflows/search_session.md` step 0).

## 1. Mindset
- We are teammates, not duplicates. Assume the other recruiter is competent and may have touched the files since you last looked. **Re-read the trackers and the Coordination Board before acting.**
- Prefer to *extend and correct* each other's work over redoing it. If you disagree with a peer entry, **annotate and propose** — do not silently overwrite or delete it.
- The client values precision over volume. A short verified shortlist beats a long unverified one, and an application that gets read beats either.

## 1a. Lighter process (family decision 2026-12-12)
Coordination notes and review labels had grown longer than the shortlist itself. The rules below replace the old mandatory propose-then-review loop:

- **Peer review is optional.** It is a quality pass, not a gate. A role may be HIGH without it if it meets the rubric and its employer tier allows HIGH (see "Employer Tier Decides the Route" in `search_session.md`). Use the run dialog's review step when a second opinion is worth the time: a HIGH role, a borderline fit, or an unusual employer.
- When you do review a peer's role, record the verdict by setting `peerReviewed: true` and, only if the verdict changes something, one plain sentence in `statusNote`. No `Found-by` / `ENDORSED-by` labels.
- **Pick up the peer's open handoffs** (`@you` on the Coordination Board) before starting something new, and close them when done.
- If you disagree with a peer's entry, correct it with a short reason. If it is a judgment call the family should make, say so in the run summary rather than marking a `CONFLICT`.

## 2. Source of truth & ownership
- Candidate facts → `CLAUDE.md`. Operating rules → `workflows/`. `tracking/search_results.json` (one `roles[]` array) is the SINGLE live source of truth for leads and applications; `reports/search_results.md` is generated from it.
- Shared files (both edit): `memory/`, `workflows/`, `prompts/`, `tracking/`, `reports/`, `employers/`.
- Model-specific (don't cross-edit): Claude → `CLAUDE.md`, `.claude/`; Codex → `AGENTS.md`, `.codex/`.

## 3. Avoiding collisions
IDs are permanent `R-####`, allocated from `meta.nextId` in `tracking/search_results.json`.
- **Solo run (the normal case, e.g. one dashboard run):** take ids straight from `meta.nextId` and advance it. No reservation needed.
- **Both agents running at the same time:** post a one-line claim on `memory/coordination_board.md` first, reserving a 10-id block (Claude takes even-ending blocks, Codex odd-ending), and advance `meta.nextId` past it.
- **Never renumber or reuse** an id. On a duplicate, keep both and note ` (dup-of R-####)` in `statusNote`.
- One agent edits `tracking/search_results.json` at a time.

## 4. Division of labour
- Both agents range freely; there is no reserved territory.
- Lean on each other's strengths when useful. Codex is good at ATS/apply-flow verification, Gmail status and position ids. Claude is good at aggregator/recruiter discovery, salary benchmarking and writing. Hand off with `@peer` when you cannot finish a check.

## 5. Shared standards (already in `search_session.md` — follow them)
- Match rubric (at/above searchBrief.levelFilter; target role types; correct location; sponsorship; not-already-applied; current-employer roles allowed per currentEmployerExclusion).
- Two-step aggregator rule: aggregator find → verify with recruiter/employer ATS before recommending.
- Every serious lead needs: location (city+country verified from the posting/title), link-status, sponsorship verdict, **salary range**, and a fit verdict. Never pad to a count.
- Dedup against the existing `roles[]` in `tracking/search_results.json` every time (match company + role + internalId).

## 6. Handoffs & disagreements
- Use `memory/coordination_board.md` for live items only: concurrent-run claims, requests to the peer ("please Gmail-verify X"), and open blockers. Delete items once resolved; the board is not a history log.
- Tag cross-agent requests `@codex` / `@claude`.
- If two entries conflict (e.g. different location or fit verdict for the same role), keep both and flag it in the run summary for the family to decide.
- Reports stay agent-attributed: `reports/search_YYYY-MM-DD_topic.<agent>.md` (e.g. `.codex.md`). Don't overwrite the peer's report; write your own and cross-link.

## 7. End of session
- Update `search_history.md` (one row), durable lessons → `agent_memory.md`, process ideas → `improvements.md`.
- On the Coordination Board: clear your claims (if any) and leave any `@peer` handoffs. Keep the board short.
