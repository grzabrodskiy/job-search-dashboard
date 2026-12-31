# Job Search Dashboard

A local, agent-driven job-search cockpit. It harvests live postings from employer ATS APIs, curates
them against one candidate's brief, tracks applications, generates tailored cover letters, and runs
Claude/Codex search sessions — all backed by a single JSON source of truth and a small web dashboard.

The app is **candidate-agnostic**: every personal detail lives in one gitignored file
(`config/candidate.json`). Point it at any candidate and the whole app retargets.

## Quick start

```bash
npm install
npm run setup       # seeds config/candidate.json + tracking data from the *.example files
npm run dashboard   # → http://127.0.0.1:3000
```

Then edit **`config/candidate.json`** with the real candidate's details (name, contact, CV path,
current employer, and a `searchBrief` of target roles/locations/languages/sponsorship). See
`config/candidate.example.json` for the schema. Fresh clones run out of the box with a fake sample
candidate ("Amber Russian Gold") and a few sample roles.

Optional: `npm run harvest` refreshes the ATS candidate pool (`tracking/ats_candidates.json`) from the
sources in `dashboard/scripts/ats_sources.json`.

## Architecture

- **`config/candidate.json`** — the single source of candidate facts (gitignored). Loaded by the
  server and injected into every prompt, cover letter, and the dashboard header.
- **`tracking/search_results.json`** — the single source of truth for roles: one `roles[]` array with
  status, priority, links, pros/cons, and `runSummaries[]`. The dashboard reads/writes it; the
  Markdown report is regenerated from it (never hand-edited).
- **`dashboard/`** — a dependency-light Node HTTP server (`server.mjs`) + a vanilla-JS front end
  (`public/`). It serves the tracker, runs the ATS harvest, spawns Claude/Codex runs, and generates
  cover letters. "Search for jobs" opens one dialog to choose the places to search, the agent and,
  under Advanced, the model and steps. The server answers local, same-origin requests only.
- **`dashboard/scripts/`** — the ATS harvesters (`fetch_ats.mjs`, `fetch_browser.mjs`) and their
  source config. `employer_tiers.json` rates each employer's likelihood of sponsoring a work permit
  (A / IO / B / C) and whether it has a Swiss hub reachable from London (`bridge`). The harvester and
  dashboard use it to rank Swiss roles and suggest a route (apply directly, referral first, warm intro
  only). The harvester throttles per host, backs off on HTTP 429, and moves rows that break
  family rules (`hardExcludes`) into `excluded[]` with a reason.
- **Dashboard views** — *Today* (roles in process, follow-ups due, best roles in Switzerland and
  London), *Jobs* (every role, filtered by location and status), *Applications* (what was sent and
  what converts), *People* (referral contacts in `tracking/contacts.json`) and *Runs* (latest
  search, automation, history). Each role has cover letters, form answers and outreach messages.
- **London** — each search can skip London, cover only employers that also have a Swiss office
  (default), or cover all London employers. The last option also harvests the boards listed under
  `londonSources` in `ats_sources.json`. By hand: `npm run harvest -- --london=all`.
- **`dashboard/public/shared.js`** — status, ranking and scope rules used by the browser, the server
  and the weekly email. `npm test` covers these and the other shared modules.
- **`dashboard/lib/employers.mjs`** — shared company-name normalisation, tier lookup, region and
  route logic used by both the harvester and the server.
- **`workflows/`, `prompts/`, `.claude/`, `.codex/`** — the shared agent playbooks, the reusable
  search prompt, and thin Claude/Codex wrappers. All read the candidate from `config/candidate.json`.
- **`memory/`** — durable agent memory (data files are gitignored; the README + protocols are not).

## Automatic daily run and weekly email

The dashboard server runs the schedule itself, so nothing needs to be started by hand.

1. Edit `tracking/automation.json` (seeded from `tracking/automation.example.json`):
   set `"enabled": true` and `weeklyEmailTo`. The defaults are a Codex run every day at 07:00
   and a weekly summary email on Fridays at 09:00, sent by Claude through its Gmail connector.
   `dailyLondon` sets the daily run's London scope: `off`, `bridge` or `all`.
2. Run `scripts/automation.sh install`. This keeps the server running in the background
   (macOS LaunchAgent) and restarts it at login.

The server checks once a minute whether today's run has happened. If the Mac was asleep at
07:00, the run starts when it wakes. The weekly summary is built from the tracker without an
LLM, so its numbers are exact, and a copy is saved in `reports/weekly/`. **Runs** in the
dashboard shows the schedule, the last run and email, and a preview of this week's email.
`scripts/automation.sh uninstall` stops it.

## Privacy

All personal data and identity are gitignored and never committed:

- `config/candidate.json` — the candidate's profile and PII
- `tracking/*.json` — real trackers, applications, and harvested postings (only `*.example.json` is committed)
- `reports/` — generated run reports and agent logs
- `cover_letters/` — generated letters
- personal `memory/*.md` data files
- `.claude/settings.local.json`

See `.gitignore` for the full list. The committed tree contains only the reusable application and
anonymized sample data.

## License

MIT
