# Job Search Prompt

Use this prompt when running job searches. Before using it, read `workflows/search_session.md` (match rubric, application tips, output format, end-of-session checklist), `memory/agent_memory.md`, `tracking/search_results.json` (single source of truth), and `tracking/dashboard_requests.json`.

**Start discovery from `tracking/ats_candidates.json`** — a pre-fetched list of live postings from employer ATS JSON APIs (not bot-blocked). Refresh with `node dashboard/scripts/fetch_ats.mjs` if stale. A role found any other way is logged only after you open the employer's own posting and confirm title, city and that it is open (see "Log Only Confirmed Openings" in `workflows/search_session.md`).

---

## Candidate

Read `config/candidate.json` for the full profile, core languages, stack, domain, citizenship/
sponsorship, target locations, and CV path. Everything below derives from its `searchBrief` —
do not hard-code candidate details here.

## Search Goal

Roles at or above `searchBrief.levelFilter` in the candidate's `searchBrief.targetLocations`, in the
role types listed in `searchBrief.targetRoles` (priority order). Exclude: below-level/graduate,
roles whose primary language is one of `searchBrief.weakLanguages`, DevOps/SRE/infra/MLOps ops,
research-scientist, mobile-only, roles requiring a language the candidate lacks, and ads written
entirely in German unless they explicitly say German is not required. Current-employer
roles are in scope as standard external applications, but follow `currentEmployerExclusion`.

## Target Employers

Employers are tiered by how likely they are to sponsor a Swiss permit for a non-EU hire. The tiers live in
`dashboard/scripts/employer_tiers.json`, and the route rules are in `workflows/search_session.md`. Start with
the employers that sponsor:

- **Tier A (apply directly):** Google, Microsoft, Apple, Meta, Amazon, Nvidia; Anthropic, OpenAI, Databricks, Datadog, Palantir, Helsing, Mistral, Cohere;
  QRT, Squarepoint, Millennium, Point72, IMC, Man Group, DRW, Jump, Optiver, CFM; Vitol, Trafigura, Gunvor, Mercuria, Glencore, Cargill
- **International organisations (outside the quota):** CERN, BIS, WIPO, ITU, WHO, WTO, UN Geneva, Global Fund, Gavi, ICRC
- **Tier B (referral first):** UBS, Swiss Re, Zurich Insurance, JPMorgan, Morgan Stanley, Citi, Deutsche Bank, BlackRock, Bloomberg, Pictet, Lombard Odier, Proton, SonarSource, Nexthink, Scandit, Celonis
- **Tier C (warm intro only):** Swiss domestic banks and fintechs (Julius Baer, Vontobel, Avaloq, Swissquote, Sygnum, SIX, ZKB…) and most Swiss startups
- **London:** by default, roles at `bridge: true` employers (e.g. Google, Microsoft, Anthropic, OpenAI, QRT, Millennium, UBS, Swiss Re), which have a Swiss hub to transfer into later. A run set to all London employers covers every employer there

See `employers/prospective_employers.md` for the full list. Always search beyond it.

## Quick Search Queries

For web searches, combine:

**Titles:** "Lead Software Engineer" OR "Senior Software Engineer" OR "Staff Software Engineer" OR "Principal Engineer" OR "Applied AI Engineer" OR "Forward Deployed Engineer" OR "Platform Engineer" OR "Quant Developer" OR "VP Engineering"

**Locations:** Zurich OR Zürich OR Zug OR Geneva OR Basel OR Switzerland OR Munich OR München OR Paris

**Domains:** trading systems OR fintech OR distributed systems OR low-latency OR capital markets OR agentic AI OR LLM

**Job boards:** site:swissdevjobs.ch (use visa-sponsorship filter) · efinancialcareers.com · jobs.ch · linkedin.com/jobs
