# Job Search Dashboard

Run from the repository root:

```sh
npm run dashboard
```

Then open:

```text
http://localhost:3000
```

## Data model

- `tracking/search_results.json` — the SINGLE source of truth. One `roles[]` array; each role has a permanent `id` (`R-####`, from `meta.nextId`). Job facts, peer review, priority, salary, link status, suitability notes, and the base `status` are agent-owned. The family edits the **Applied** checkbox (`userApplied`), the **Not for us** checkbox (`userRejected`), the **comment** (`comments`) and, on applications, the stage and channel. Only the fields that changed are sent, so an open tab cannot undo an agent's work. All edits **auto-save** (no Save button). Every pipeline run automatically re-verifies all open roles (still live? still a fit?) and acts on each role's comment.
- `tracking/dashboard_requests.json` — action requests created by **Search for jobs** and the daily schedule, plus older rows.
- `reports/search_results.md` — generated from the JSON (Best Jobs / Applications / All Roles / Gmail). Never hand-edited.

`tracking/leads.md` and `tracking/applications.md` are retired — everything lives in `roles[]`. An "application" is simply a role whose displayed status is `APPLIED`.

### Status (five, derived — read-only in the UI)

`NEW` (added by the latest search; the next search demotes prior NEW to OPEN) → `OPEN` (active candidate) → `APPLIED` (you ticked Applied, or recruiter evidence) → `DECLINED` (you ticked Not for us, or the employer rejected) → `ARCHIVED` (closed, or 30+ days idle). The status pill is read-only; you move a role by ticking **Applied** or **Not for us**. The agent sets the base status and writes the reason in the status note. `linkStatus`: `VERIFIED`, `DIRECT`, `SEARCH`, `UNVERIFIED`, `STALE`. Your comments are read by the search agents to improve future searches.

The dashboard saves each edit as you make it and regenerates the markdown report.

## Views

- **Today** — roles in process, follow-ups due, and the best open roles in Switzerland and in London. The label on each says whether to apply directly or find a referral first.
- **Jobs** — every role, with search, location, status and sort. Low-priority roles are left out of the open list; the line above the list says how many and shows them.
- **Applications** — what was sent and how far it got, with comparison tables by location, employer tier, channel and month.
- **People** — contacts who can refer or introduce, and employers behind good open roles where there is no contact yet.
- **Runs** — the latest search, automatic searches, history, and a check of recent run logs that also catches crashes.

Click a role to see its details, comment on it, or write a cover letter.

## Cover letters & form answers

Expand any role — there are three writing actions:

- **Cover letter** — a standard cover letter; pick the length in paragraphs.
- **Form answers** — for applications that ask specific questions (e.g. "biggest achievement", "why this company"). Add each question with its own paragraph length; each is answered and labelled.
- **Outreach messages** — a referral request, a LinkedIn note to the hiring manager and a recruiter email.

Both let you add extra instructions, **Generate** (Claude tailors the text using the role's harvested job description), **edit the result inline**, then **Copy**, **Save**, or **Download PDF** — all use your edited text. Nothing is written to disk until you click **Save**, which stores it under `cover_letters/` (`cover_letter_*` vs `answers_*`) for future reference.

## Search for jobs

One button opens a dialog with:

- **Where to search** — Switzerland, London, Munich and Paris, and the current employer anywhere in Europe. London has two settings: only employers with a Swiss office (`bridge: true` in `employer_tiers.json`), or all London employers.
- **Focus** — an optional instruction for this run. It outranks the places above.
- **Search with** — Claude or Codex. Each runs alone, so one agent's crash or quota limit does not affect the other. The same agent cannot be started twice at once.
- **Advanced** — model, thinking level and steps.

Each run:

0. **ATS harvest** — `dashboard/scripts/fetch_ats.mjs` pulls live postings from employer ATS JSON APIs (Greenhouse/Lever/Ashby/SmartRecruiters/Workday/Brassring) + Google Careers into `tracking/ats_candidates.json`. These APIs are **not bot-blocked** like rendered career pages (`WebFetch` gets HTTP 403 on Google/Lever/Ashby/etc.), so the agent starts from real, live leads. Each candidate also carries the **full job-description text** (`description`, from Greenhouse/Lever/Ashby) so agents score fit, detect language/comp, write pros/cons, and tailor cover letters **without web fetches**. Add employers to `dashboard/scripts/ats_sources.json` to widen coverage. (Log: `reports/agent_runs/<id>-harvest.log`.) Run manually with `npm run harvest`.
1. The agent updates statuses from email, curates the harvest into NEW roles, does limited gap-filling web search, **self-reviews** its own finds (no peer model in a solo run), and writes a holistic run summary.

**Optional browser harvester (`npm run harvest:browser`, NOT wired into a run):** `dashboard/scripts/fetch_browser.mjs` (Playwright) handles employers whose own sites are bot-blocked — it tries the direct site, then falls back to the **jobs.ch** aggregator filtered to that exact company, marking aggregator results clearly (`aggregator:true`, verify note). Config: `dashboard/scripts/browser_sources.json`. NOTE: the three currently configured (UBS, Swiss Re, Zurich Insurance) yield ~0 because they don't syndicate to jobs.ch *and* their own sites are bot-walled — kept as scaffolding for future employers that do syndicate. For UBS/Swiss Re specifically, the robust route is employer job-alert emails forwarded to the monitored Gmail.

Runs write logs to `reports/agent_runs/`, and **Runs** shows the state of each run and a log link. It also scans these logs and reports any failures/deficiencies (via `GET /api/run-health`), so a crash that prevented a summary still surfaces. These runs can consume Codex/Claude credits and depend on the local CLI profiles having the required tools configured.
