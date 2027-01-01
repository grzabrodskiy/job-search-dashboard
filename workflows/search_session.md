# Shared Search Session Workflow

Use this workflow for every job-search run, regardless of whether the agent is Claude or Codex.
The candidate's profile, target roles/locations, language strengths, and sponsorship situation live
in `config/candidate.json` (`searchBrief`) — read it first; everything below is candidate-agnostic.

## Before Searching

0. **Co-recruiter sync:** Read `memory/coordination_board.md`. Post an "in progress" claim only when the other agent may be running at the same time (see `workflows/collaboration_protocol.md`); a solo dashboard run allocates ids straight from `meta.nextId`.
1. Read `config/candidate.json` for the candidate profile, `searchBrief`, and constraints.
2. Read `CLAUDE.md` (and `AGENTS.md` if running in Codex).
3. Read `memory/README.md` and `memory/agent_memory.md`.
4. Read `tracking/search_results.json` (the SINGLE source of truth — one `roles[]` array) and `tracking/dashboard_requests.json` for user comments, status changes, and action requests. Dedupe against `roles[]`.
5. Read `prompts/job_search_prompt.md` and `employers/prospective_employers.md` for target-company context.

## Search Rules

- Use current web data. Job availability, links, and requirements become stale quickly.
- Search official career sites first where practical; use job boards for discovery and then verify on employer sites.
- Every recommended role needs a role link. Link to the posting itself, never to a search page.
- Verify the final apply destination before labeling a role `Direct` or recommending it. Public detail pages can remain live after the ATS/apply flow closes.
- For Workday apply links, check the page source for `postingAvailable: true`; if it is `false`, mark the lead stale even if the employer detail page still renders.
- For embedded job widgets (e.g. Workable), verify the current widget feed or direct job page, not only search snippets or third-party mirrors.
- Exclude roles below `searchBrief.levelFilter`, below about 70% fit, requiring a language the candidate lacks, or explicit no-sponsorship (when sponsorship is needed).
- **German-only ads (family decision 2026-11-22):** exclude any posting whose ad is written entirely in German, unless the ad explicitly says German is not required (e.g. "no German required", "German is not a requirement", "keine Deutschkenntnisse erforderlich"). Silence about German does not count, and neither does "English-speaking team" or "English is our working language" on its own. A bilingual ad, or an English ad with a German benefits line, is not German-only. The harvester tags these rows `german-only`; apply the same rule to untagged and web-found postings.
- **Current-employer roles** are in scope as standard external applications, but follow `currentEmployerExclusion` in `config/candidate.json` (do not use its internal mobility platform; do not surface the candidate's own current role/team).
- Do not infer sponsorship too strongly from silence. Use `likely`, `unclear`, or `excluded`, and take the default from the employer's tier (next section), never from company size.
- Prefer the candidate's target locations in the order given in `searchBrief.targetLocations`.

## Employer Tier Decides the Route (strategy review 2026-12-12)

When the candidate needs a Swiss permit (`searchBrief.needsSponsorship`), the employer matters more than the posting. Cold applications to Tier C Swiss employers are usually filtered on work authorisation before anyone reads the CV. **Tiers apply to Swiss roles only.**

`dashboard/scripts/employer_tiers.json` assigns every known employer a tier. The harvester stamps `employerTier`, `route`, `bridge` and `swissHub` on each row, and the dashboard shows them on each role.

| Tier | Meaning | Route for a Swiss role | Max priority |
|---|---|---|---|
| **A** | Sponsors third-country hires routinely (big tech, AI labs, hedge funds/HFT, commodity traders) | **Apply directly**, and line up a referral in parallel | HIGH |
| **IO** | International organisation (CERN, BIS, WIPO…): legitimation card, outside the quota system | **Apply directly** | HIGH |
| **B** | Sponsors selectively for senior niche hires (global banks, insurers, larger Swiss tech) | **Referral first**: `nextAction` must say to find a referral or recruiter before applying | MEDIUM |
| **C** | Rarely sponsors non-EU hires (Swiss domestic banks, Swiss SMEs, most startups) | **Warm intro only**: `nextAction` says do not cold-apply | LOW (unless the ad explicitly offers sponsorship) |

- Unknown employers default to **B** for direct ATS sources and **C** for aggregator (jobs.ch/jobup.ch) rows. When you learn something concrete (ad text, recruiter reply, a known hire), add or correct the employer in `employer_tiers.json` with a one-line `note`.
- A Tier A/IO Swiss role that fits is the most valuable thing a run can find. Work those rows first.

## London

London roles need no Swiss permit, so employer tiers and routes do not apply to them. How much of London a run covers is chosen in the dashboard's search dialog and stated in the run prompt, which wins over anything written here:

| Choice | In scope | Harvest rows |
|---|---|---|
| **Off** | No London roles | none |
| **Swiss-linked employers** (default) | Employers flagged `bridge: true` in `employer_tiers.json`: they have a Swiss engineering hub, so an internal transfer later is possible and skips the Swiss labour-market test | `track: "london-bridge"` |
| **All employers** | Any London employer | also `track: "london"`, including the boards in `londonSources` |

- On a Swiss-linked run, cap London roles at MEDIUM unless the fit is exceptional, prefer teams that also exist at the Swiss hub, and name the hub in `statusNote`.
- On an all-employers run, set priority from the match rubric alone, HIGH included. Mention a Swiss hub in `statusNote` as a plus.
- Roles elsewhere in the UK are out of scope unless the run's focus note names them.
- To harvest by hand: `node dashboard/scripts/fetch_ats.mjs --london=off|bridge|all`. To add a London-only employer, add its ATS slug to `londonSources` in `ats_sources.json`.

## Hard Exclusions

The harvester moves rows that break a family rule into `excluded[]` (not `candidates[]`), each with `reasons`:
- `permit-required`: the ad demands an existing Swiss/EU permit or says no sponsorship (UK roles are exempt)
- `german-only`: the ad is written entirely in German
- `fixed-term`: contract, temporary, or external payroll
- `years`: the ad asks for more years of experience than `hardExcludes.maxRequiredYears`
- `people-manager`: an Engineering Manager / Head of title
- `closed`: closed in the ATS

Rules are configured in `ats_sources.json` → `hardExcludes`. Do not log excluded rows. If you read one and the rule clearly misfired, you may log it, and you must report the misfire in the run summary's issues so the rule can be fixed.

## ATS Harvest First

`tracking/ats_candidates.json` is a pre-fetched list of **live** postings pulled straight from employer ATS JSON APIs (Greenhouse/Lever/Ashby/SmartRecruiters/Workday/Brassring) plus Google and Microsoft Careers by `dashboard/scripts/fetch_ats.mjs`. It is multi-employer — every employer in `dashboard/scripts/ats_sources.json` is harvested each run. These APIs are **not bot-blocked** the way rendered career pages are (`WebFetch` regularly gets HTTP 403 on Google/Lever/Ashby/SmartRecruiters/Workday pages, which is the main reason past runs "found nothing"). Always start discovery here:

1. If it is missing or `meta.fetchedAt` is older than today, run `node dashboard/scripts/fetch_ats.mjs` to refresh it (the dashboard pipeline does this automatically as step 0).
2. Curate the candidates: apply the rubric below, dedupe against `roles[]`, log the genuine fits.
3. When you find a real role on a page that 403s, **add the employer's ATS slug to `dashboard/scripts/ats_sources.json` and re-run the harvester** rather than abandoning the role.

## Log Only Confirmed Openings (family decision 2027-01-01)

A run once logged jobs from web-search summaries: three were closed or not listed, and one was in another country. So:

- **Harvest rows** are live postings. Log the genuine fits. Aggregator rows (jobs.ch/jobup.ch) are logged as `UNVERIFIED` with the job-board link.
- **Anything found another way** (web search, job board, memory) goes into `roles[]` only if, in this run, you opened the employer's own posting for that exact job and saw all three: the **title**, a **city in scope**, and that it is **still open**. Link to that posting and use `VERIFIED` or `DIRECT`.
- A search-result summary, a job-board copy or a careers search page is not evidence. A 404, or a redirect to a home or search page, means closed.
- **Blocked or not found:** do not log it. Add a line to the run summary's `issues`: "Check by hand: company, title, link".
- If we harvest the employer and the job is not in the harvest, treat it as closed or in another city. Also check `roles[]` for the same job under a slightly different title, including ones already applied to.
- **HIGH requires `VERIFIED` or `DIRECT`.** The dashboard labels every other active role "unverified" and shows it as MEDIUM at most.

## Re-verification Is a Rotating Slice — not all roles every run

Do **not** re-verify every active role on every run; that crowds out discovery. Each run, re-verify the roles that are (a) stalest (`lastUpdate` > 7 days) or (b) carry a family comment. Roles verified in the last few days can be trusted; spend the saved budget finding new leads.

## Sources (priority order)

0. **ATS harvest** (`tracking/ats_candidates.json`) — start here; see above.
1. **Employer career sites** — always preferred; verify the apply flow.
2. **High-signal aggregators** relevant to the candidate's domain and region (e.g. sector-specific boards, curated local dev-job boards with a visa-sponsorship filter, specialist recruiter boards).
3. **Discovery only** (always trace back to the employer-site posting): general boards, LinkedIn, Indeed, Glassdoor.

## Two-Step Aggregator Verification

Anything found on an aggregator is a **candidate, not a confirmed lead**. Step 2 is to verify directly **before** recommending the candidate apply:
- Recruiter-posted role → confirm **with the recruiter**: real role, end employer, exact location, seniority, sponsorship, still open.
- Other aggregator role → confirm on the **employer career site / ATS apply flow**.
- Harvested aggregator rows stay `Unverified` until step 2 is complete. Aggregator finds from a web search are not logged until then (see "Log Only Confirmed Openings").

## Dedup Before Logging (mandatory)

Cross-check every candidate against the existing `roles[]` (match on company + role + internalId):
- **Skip** roles the candidate already applied to (displayed status `APPLIED`) — support those instead of duplicating.
- **Deprioritize** employers that recently **rejected** the candidate (roles at `REJECTED`) unless the new role is a clearly different team.
- Never re-add a role already present in `roles[]`; update the existing row instead.

## Match Rubric (must pass ALL — never pad to hit a count)

- **Level:** at or above `searchBrief.levelFilter`. Exclude graduate, intern, junior.
- **Role type:** the categories in `searchBrief.targetRoles` (typically production/platform/distributed-systems engineering, OR **applied** LLM/agentic/GenAI *product or platform* engineering). Exclude AI research / model pre-/post-training, CV/speech/biology modeling, and mobile/consumer-frontend-only roles unless they are in `targetRoles`.
- **Developer-first evidence:** for HIGH priority, the role must be primarily hands-on software engineering in production systems. Architect, EM, sales engineering, TPM, or guild/standards roles are MEDIUM at best unless the candidate explicitly asks for that track.
- **Applied AI / Forward Deployed is a FIRST-CLASS track (family decision 2026-07-26).** Being customer-facing does NOT by itself cap an FDE/Applied-AI role at MEDIUM — `searchBrief.targetRoles` names this track explicitly. Score it HIGH when the posting's primary deliverable is **building and shipping production software** (agentic/LLM systems, connectors, SDKs, pipelines, backends), even where delivery is embedded with customers. Keep MEDIUM only where the JD reads as pre-sales, solutions-architecture, demo/POC-only, delivery-orchestration or account work with no substantial build share — the 2026-07-11 OpenAI TDL read ("not a management role" but day-to-day is customer-delivery orchestration) is the canonical MEDIUM. This supersedes the blanket "customer-solutions/implementation = MEDIUM at best" rule for this track only.
- **Not DevOps/infra/MLOps:** the test is whether the **primary day-to-day deliverable** is **building software** vs **operating/maintaining** infrastructure. EXCLUDE roles whose main work is production Kubernetes ops, Terraform/Ansible IaC, observability/on-call, or running LLM inference stacks (vLLM/Triton/KServe/Ray Serve). A role that happens to *deploy* on K8s is fine; a role whose *output* IS the cluster/platform is not.
- **Ad language:** not written entirely in German, unless it explicitly says German is not required (see Search Rules).
- **Language/stack fit:** the candidate's core languages are in `searchBrief.strongLanguages`. EXCLUDE or downgrade roles where a `searchBrief.weakLanguages` language is the **primary** language or demands hard senior depth with no ramp-up. A single mention alongside a strong language does **not** trigger exclusion — only roles where a weak language is the core engineering language do.
- **Evidence threshold:** quote or paraphrase the posting's actual responsibilities and requirements. Do not infer fit from title, company, or keywords alone.
- **Location:** verify the posting's actual city — a title containing APAC / EMEA / a city / "remote-US" overrides any assumption. Follow `searchBrief.targetLocations`.
- **Primary-region-first ranking (family decision 2026-07-26).** The first tier of `searchBrief.targetLocations` is the relocation goal; later tiers are a backup, not peers. Location is a **priority input, not just a filter**: at equal role fit, a primary-region role outranks a backup-tier one. A backup-tier role is HIGH only when it is an exceptional fit with no primary-region equivalent currently open — otherwise cap it at MEDIUM. Work the primary slice of the harvest to exhaustion **before** spending curation budget on backup-tier rows (`fetch_ats.mjs` sorts `candidates[]` primary-region-first via `primaryLocationFilters` and reports `meta.primaryCount`, so this is just "start at the top"). Never let the backup tier crowd the shortlist: when this rule was written the backup tier had reached 28 of 44 active roles, which is the failure mode it exists to prevent.
- **Sponsorship:** likely / unclear / excluded, defaulted from the employer tier (see "Employer Tier Decides the Route"). An explicit "no sponsorship" / "valid permit required" in the ad → excluded, whatever the tier.
- **Not** already applied/rejected. Current-employer roles are allowed per `currentEmployerExclusion`.

## Critical Suitability Gate

Before logging or promoting a lead, write a short negative-fit check:

- Does this role under-level the candidate despite a senior-sounding title?
- Is it mainly generic frontend/full-stack, pure research, or management-only work? (Customer-embedded delivery is NOT disqualifying on the Applied-AI/FDE track — see the rubric — but pre-sales/solutions-architecture with no build share still is.)
- Is it an architect role rather than developer-first delivery? If yes, downgrade unless the candidate explicitly wants architecture ownership.
- Is it really a DevOps/SRE/infra/MLOps/model-serving role dressed up as engineering? If yes, exclude or LOW.
- Does the core stack demand a `searchBrief.weakLanguages` language at senior depth with no ramp-up room? If yes, exclude or downgrade.
- Is sponsorship weak, either because the employer is Tier C or because the ad asks for an existing local work permit? If so, apply the tier route; do not rate it as a direct application.
- Is compensation likely materially below the candidate's current-level alternatives?
- Has the candidate recently been rejected by this employer, or is there an active application already in the pipeline?

If any answer is yes, either exclude it or downgrade it with the reason. A keyword match is not enough.

## Evaluation Fields

Capture these for each qualified role: Company, exact Role Title, Internal Position ID (`not exposed` only after checking), Location, Job Link, Link Status, Language Req, Visa Status (likely/unclear/excluded), Skill Match %, Key Match Points, Key Gaps, Salary Range (mark **(stated)** if from the posting, **(est.)** if inferred), Critical Fit Verdict, and Priority (HIGH/MEDIUM/LOW).

## Updating Files

- Add qualified roles to `roles[]` in `tracking/search_results.json`. Allocate the id from `meta.nextId` (`R-####`) and increment `meta.nextId`. Do not recreate the old `results[]`/`applications[]` split.
- Set the base `status` (`NEW`/`OPEN`/`APPLIED`/`DECLINED`/`ARCHIVED`) and put reasons/caveats in `statusNote`. New finds = `NEW`; demote prior `NEW` to `OPEN` only if their `createdDate` is more than 7 days ago. Set base `DECLINED` only for employer rejections, base `APPLIED` only on recruiter evidence — the family's `userApplied`/`userRejected` ticks handle their own actions. Never set `userApplied`, `userRejected`, or `comments`.
- Store the internal position ID in `internalId` whenever exposed (Workday req IDs, Greenhouse/Lever/Ashby IDs, SuccessFactors req IDs, `gh_jid`, numeric IDs in employer URLs); else `not exposed`.
- Set `salaryRange` (ALWAYS — estimate with ` (est.)` if unstated), `pros` (array), `cons` (array), `fitRiskSummary`, `nextAction`, `priority`, and `linkStatus` (`VERIFIED`/`DIRECT`/`SEARCH`/`UNVERIFIED`/`STALE`). Set `peerReviewed` only when the OTHER model reviewed it.
- **`statusNote` is one or two plain sentences (about 300 characters at most)** describing the current state and the next step, written for the family. No run ids, "Found-by" tags, review-protocol labels, or dated history; put longer reasoning in `memory/agent_memory.md` if it is durable.
- **Application stage:** when email evidence shows progress, set `stage` to `SCREEN`, `ASSESSMENT`, `INTERVIEW`, `FINAL` or `OFFER`, and never lower a stage. `channel` (`COLD`/`REFERRAL`/`RECRUITER`/`INBOUND`/`NETWORK`) is family-owned. Set it only when the email makes it unambiguous (e.g. an inbound recruiter approach). The dashboard's Pipeline view is built from these two fields.
- `reports/search_results.md` is GENERATED from the JSON — never hand-edit it (the dashboard regenerates it on save).
- ONLY the final step of a full pipeline run pushes ONE run summary to the **END** of `runSummaries[]` — use `.push()` or `[...existing, newEntry]`, never prepend (intermediate steps must not write summaries — duplicates break the dashboard): `{date, agent, requestId, newRoles, archived, removed, emails:{applications,replies,rejections,interviews}, highlights, marketNotes}` (real counts; 0 when N/A). Powers the dashboard "Latest run" tab.
- Check `tracking/dashboard_requests.json` for user-created action requests and update/close requests you handle.
- Update `memory/search_history.md` (the search report, scope, key outcome), `memory/agent_memory.md` (durable lessons only), and `memory/improvements.md` (process problems / ideas).

## Consolidated Search Results Format

The single source is `tracking/search_results.json` (`roles[]`); `reports/search_results.md` is generated from it (sections: Best Jobs ranked, Applications, All Roles, Latest Gmail Status Updates). Each role must include: `id` (permanent `R-####`), `createdDate`/`lastUpdate`, `company`, `role`, `internalId`, `location`, `link`, `status` (+ `statusNote`), family-owned `userApplied`/`userRejected`/`comments` (never set by agents), `peerReviewed`, `priority`, `linkStatus`, `salaryRange` (always), `pros` (array, green list), `cons` (array, amber list), `fitRiskSummary`, and `nextAction`. Optional: `stage` (agent or family, from evidence) and `channel` (family). Tier, route, region and harvest liveness are **computed** by the dashboard; do not store them on roles.

## Application Tips (consider when recommending a role)

### Before applying
- Check `tracking/contacts.json` (the dashboard's Network tab) for someone at the company. A referral changes who reads the application, which matters most for Tier B/C employers. If there is a contact, name them in `nextAction` ("ask [Name] for a referral"). The dashboard's **Outreach messages** button drafts the note.
- Follow the employer-tier route (Apply directly / Referral first / Warm intro only). Never write "large company, likely sponsors".
- If a role requires a language the candidate lacks, skip unless the posting says the candidate's language is accepted.

### Cover letter — what to lead with
- Tailor the opening to the role type and the candidate's strongest relevant experience (from `config/candidate.json` `profile`), matched to the job description.
- Add 1–2 company-specific facts (engineering blog post, open-source contribution, recent launch).
- State relocation/availability accurately (from the candidate's situation), and never overstate work authorization.
- Use the dashboard cover-letter generator (`/api/cover-letter`), which reads the harvested JD + the candidate's profile. Save output to `cover_letters/<company>_<role>.md`.

### After applying
- If no acknowledgement within 5 business days, one brief follow-up is appropriate. Note it in the role's `comments` field.
- Log any interview invitation immediately in `statusNote`; do not change base `status` (family owns `userApplied`).
- After each interview, note format, key questions, and outcome in `comments`. Store per-company prep in `cover_letters/<company>_interview_prep.md`.

## End-of-Session Checklist

- `tracking/search_results.json` (`roles[]`) updated or explicitly left unchanged; `meta.nextId` incremented for any new roles.
- `reports/search_results.md` regenerated from the JSON (not hand-edited).
- `tracking/dashboard_requests.json` checked and any handled request closed or annotated.
- `memory/search_history.md` updated; durable lessons in `memory/agent_memory.md`; improvements in `memory/improvements.md`.
- **Coordination Board updated** (only if you posted a claim): clear it and leave any `@peer` handoffs. Keep entries to a few lines.
