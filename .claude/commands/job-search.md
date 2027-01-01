# Job Search

Run a job-search session for the candidate in `config/candidate.json`.

Before searching:

1. Read `config/candidate.json` and `CLAUDE.md`.
2. Read `memory/README.md`, `memory/agent_memory.md`, and `workflows/search_session.md`.
3. Read `tracking/search_results.json` (SINGLE source of truth — one `roles[]` array), `tracking/dashboard_requests.json`, `prompts/job_search_prompt.md`, and `employers/prospective_employers.md`. (`tracking/leads.md` and `tracking/applications.md` are retired.)

During the search:

- Use current web data.
- Prefer official employer career-site links. Log a web-found role only after opening the employer's own posting and confirming title, city and that it is open (see "Log Only Confirmed Openings" in `workflows/search_session.md`).
- Apply the language, sponsorship, seniority, and fit filters from `searchBrief` (no DevOps/infra/MLOps). Current-employer roles are in scope as standard external applications per `currentEmployerExclusion`.
- Exclude postings whose ad is written entirely in German unless it explicitly says German is not required (e.g. "no German required", "Deutschkenntnisse nicht erforderlich") — the harvester tags these `german-only`.
- Include approximate salary range and a critical fit verdict for every qualified role.
- Store/display the internal position ID whenever available; write `not exposed` if no req/ATS/posting ID is visible.
- Downgrade or exclude keyword matches that are under-leveled, weak on compensation, duplicate active applications, or recently rejected employers. Set priority and `nextAction` from the employer's tier in `dashboard/scripts/employer_tiers.json` (A/IO apply directly; B referral first, MEDIUM max; C warm intro only, LOW) — see "Employer Tier Decides the Route" in `workflows/search_session.md`. London scope follows the run prompt; without one, only `bridge: true` employers (see "London" in the same file).
- HIGH priority must be developer-first. Architect, manager, customer-solution, implementation, sales engineering, TPM, guild/standards, or strategy-heavy roles are MEDIUM at best unless the candidate explicitly wants that track.
- Add qualified roles to `roles[]` in `tracking/search_results.json` (id from `meta.nextId`, single `status`, `linkStatus` from VERIFIED/DIRECT/SEARCH/UNVERIFIED/STALE, `peerReviewed` true/false). Dedupe against existing roles.
- `reports/search_results.md` is generated from the JSON on dashboard save — do not hand-edit it.
- Check `tracking/dashboard_requests.json` and close or comment on handled dashboard requests.
- Create a dated report under `reports/search_YYYY-MM-DD_topic.<agent>.md` only for large audits or when explicitly requested.

After the search:

- Update `memory/search_history.md`.
- Add durable lessons to `memory/agent_memory.md`.
- Add prompt/workflow improvement ideas to `memory/improvements.md`.
