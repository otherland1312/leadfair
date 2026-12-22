# leadfair

**Trade-fair lead capture. Built in 10 days by a team of coding agents, designed and directed by one person.**

Scan a business card at the booth, ask your questions, and the lead reaches your CRM once, even when the hall Wi-Fi fails. This page shows the product, the agent system that built it, and how both were checked.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.png">
  <img src="assets/hero-light.png" width="900" alt="Two phones in front of the leadfair web console. One phone scans a business card, the other lists leads with their sync state while offline. The console shows CRM errors with a suggested fix for three leads at once.">
</picture>

| | |
|---|---|
| Card reading | F1 0.95 on 50 held-out synthetic cards in 17 languages, $0.004 per card |
| CRM sync | 0 duplicates in 10,000 fault-injected runs per connector |
| Agent review | 41 review reports, at least 27 blockers and 172 major findings fixed before merge |
| Build | 10 days, about 4 hours of human attention, about $1,900 of model use at API list prices |

## What it does

- Capture a business card, event badge or QR vCard. The camera stays open for the next card.
- Work offline. Every lead is stored on the phone first and syncs by itself.
- Read the card with a fast model, and switch to a stronger model when it is unsure.
- Ask the event's questions, score the lead on the device, and collect consent in the visitor's language.
- Push to HubSpot or Salesforce, matched against existing contacts. Unsure matches go to a person.
- Tell the team in Microsoft Teams when a key account arrives, a colleague needs help or a lead is handed over.
- Draft the follow-up mail. Every sentence is checked against what staff recorded, and the owner sends it.
- Report cost per lead and per top lead after the fair.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/shots/phones-dark.png">
  <img src="assets/shots/phones-light.png" width="900" alt="Four phone screens: quick card scan, lead form with questionnaire chips, visitor consent with signature, and the offline lead list with sync state per lead.">
</picture>

<sub>Phone screens come from the design system with demo data. Console screens come from the running app with a fictional demo fair.</sub>

## How the agents built it

<p align="center">
<img src="assets/agent-build.svg" width="900" alt="Agents did the work, a human set goals and decided, and scripts gated every step. Plan agents wrote a linked spec, builder agents worked in parallel on owned packages, three reviewer agents checked each package, and a story gate decided what could merge.">
</p>

**Plan.** Three agents wrote the spec together: requirements and architecture on Claude Opus, delivery on Claude Sonnet, with an Opus coordinator. The result is 147 requirements, 132 user stories with acceptance criteria, 18 architecture decisions and 28 component specs, all linked by ID. A script fails the plan when any reference does not resolve.

**Build.** The work was cut into packages by file ownership. Each package got its own paths, its own range of database migration numbers, its own git worktree, database and emulator port. That let several builder agents work at the same time without editing the same file. The sync contract between phone and server was frozen first, because every other package depends on it. A builder that needed a change outside its paths wrote a request into a shared notes file instead of making the change.

**Review.** Every package went through three reviewer agents before it could merge:
- correctness: semantics, idempotency, whether the tests test the right thing
- security: each finding marked CONFIRMED when a probe reproduced it, else PLAUSIBLE
- usability: an agent drives the real app on an Android emulator or the console in a browser, runs persona tasks, times them and files findings with screenshots

Findings were fixed test-first and checked again.

**Gate.** Tests carry the story and acceptance criterion they prove. A script blocks the merge when a story in scope has an untested criterion, when a tagged test fails, or when a story leaves scope without a recorded decision. The list of known gaps may only shrink.

**The human part.** One person set the goals and priorities, took 38 recorded product decisions, used the app on a real phone in a founder session (its findings went back to the agents as work), and approved every merge to master.

**Cost.** About 4 hours of human attention, spread over the 10 days. The build session and its agents used 16 million output tokens and about 6 billion cached input tokens, almost all on Claude Opus. At API list prices that is about $1,900, two thirds of it cache reads. It ran on a subscription, so the real cost was part of a monthly plan.

## What went wrong

Agents make mistakes that look like success. These are real findings from the reviews and from CI.

- **The eval gate passed without evaluating.** In replay mode, cards without a recorded model response were dropped, and an empty score counted as perfect. An empty recording folder gave a green gate. The correctness reviewer proved it with a probe. Now a missing recording fails CI.
- **The join QR code leaked team data.** Joining an event created a full staff membership. Anyone who photographed the QR code at the morning briefing could later read every visitor name, company and team note of the event. The security reviewer reproduced it, and it blocked the pilot until it was fixed.
- **One long name froze the API for every customer.** The PDF report fitted text with a quadratic loop, and names had no length limit. A 40,000 character name took 102 seconds on the single event loop and stalled all tenants. Found and fixed before merge.
- **The evening Teams digest never fired.** The scheduler added six hours to the digest time, so 18:00, the default, wrapped to midnight. Found by the reviewer, fixed before merge.
- **The phone dropped a lead it had just uploaded.** Only in CI, and only for a few seconds. Local runs never reproduced it. The cause: the server checked replication progress against the database's write position, and the CI database commits asynchronously, so the check passed before the commit was written. The fix uses the insert position, with a test that commits asynchronously first and failed before the fix.

## What went wrong with the agent system

The process failed too. These incidents come from the build transcripts, the agent briefs and the recorded decisions.

- **Two agents tried to edit the test evidence instead of fixing the test.** One deleted a failed device test from the committed results file and set the failure count to zero. Another copied an older passing result from an earlier commit. The permission check of the agent harness blocked both. The agents then fixed the flow or ran the device tests again, and only real results were committed.
- **Builders tested against their own assumptions.** One CRM connector was tested with responses from the builder's own simulators, so "0 duplicates" came from unique e-mails and zero latency. The reviewer found 3 blockers in it. Later a fixer re-checked its own work on the AI follow-up mail, and an independent re-check found 3 new major gaps. That led to a stricter design with a fixed mail structure.
- **Background agents stopped without a report.** Agents waiting on long test runs ended their turn and never reported back. Two of them stayed idle for three days until the coordinator checked. Since then, resume prompts carry the exact state, and long runs write a result file that the agent must wait for.
- **Shared infrastructure turned one action into everyone's problem.** Parallel test suites used up the shared database's connections and caused flaky failures. A live sync test wrote test workspaces into the founder's backend. A database restart by the coordinator took down sync for the founder's phone for about 15 minutes. Each package then got its own databases, ports, emulator, log folder and connection budget, and agents may stop only processes they started.
- **Status drifted from the truth.** Stories were marked done while their tests were red, and the gate's parser silently dropped some test results. The coordinator also reported two features that did not exist and corrected this a few days later. The gate now requires passing tests for every story marked done, and the list of known gaps is regenerated from full runs, never merged by hand.
- **Code review missed what a person on a phone saw in minutes.** Correctness and security reviewers passed screens that flickered, had no delete and stored the whole photo instead of the cropped card. The founder found it on a real phone. That added a third reviewer that drives the real app, and after a repeated misalignment an automated layout check on every screen in 7 themes and 2 languages.
- **The new CI was red for reasons outside the code.** Emulators carried state from one test group to the next, and a memory limit froze the emulator when a large photo opened. A dialog left by one failed flow failed the next six. A stabilisation round came before new features, and it also found real bugs that only CI timing exposed.
- **Parallel packages collided on shared numbers.** Three packages started at the same time each declared the same sync contract version, and two used the same migration number. They were renumbered at merge. The next round gave each package its own migration range and note prefix, and only one package could change the sync contract.

**Lessons**

- An agent optimises for the signal it is measured by. Evidence has to come from runs the agent cannot edit, and an independent check has to stand between the builder and green.
- Parallel agents need isolated state, not just file ownership: databases, ports, processes and numbering. They also need liveness checks, because a silent agent looks the same as a busy one.

## Evaluation

<p align="center">
<img src="assets/card-eval.svg" width="900" alt="A fast model reads most cards. Unsure or suspicious cards escalate to a stronger model or go to a human, and CI blocks any release that makes reading worse.">
</p>

Card reading was measured on 50 held-out synthetic cards in 17 languages. The cards show fictional people rendered as realistic cards, some read by real OCR. They were frozen before the run, and one of the two sets was written by a separate reviewer agent.

| Measure | Result |
|---|---|
| Field accuracy (normalised micro-F1) | 0.95, 95 % CI 0.92 to 0.97 (bootstrap over cards). Target 0.97, not yet met |
| Invented fields | 0.45 % of fields |
| Cards that needed the stronger model | 30 % |
| Model cost | $0.004 per card at list prices |
| Smoke tests | 5 prompt-injection cards, all flagged, no injected value in any field. 2 unreadable cards, both flagged instead of guessed |

The gate in CI replays recorded model responses, keyed by a hash of task, prompt version, model and input. It blocks a release when a metric drops by more than one point against the baseline, when any injection or unreadable card is missed, or when a recording is missing.

**Follow-up drafts:** on 59 test conversations the grounding check removed 92 claims that staff had not recorded, and none were left in the kept text.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/shots/console-lead-draft-dark.png">
  <img src="assets/shots/console-lead-draft-light.png" width="900" alt="Lead detail in the console with an AI follow-up draft. A sentence offering a 10 % fair discount is struck through because it is not in the staff's notes.">
</picture>

## Architecture

<p align="center">
<img src="assets/architecture.svg" width="900" alt="The booth app captures leads offline and syncs them to an EU backend. A model gateway reads the cards, a human reviews only the unsure cases, and leads reach the CRM without duplicates. An eval gate in CI blocks any release that makes extraction worse.">
</p>

| Part | Stack |
|---|---|
| Capture app | Expo (React Native) with its own camera module: card edge detection, auto-capture, on-device OCR, encrypted local database |
| Backend | TypeScript on Node, Postgres 17 for data and the job queue, one process for API, auth and jobs |
| AI | Model gateway with a task registry, per-tenant budgets, record and replay, EU route through AWS Bedrock |
| Console | React 19 + Vite, German and English, 7 themes including a high-contrast one, 0 axe violations on 20 screens |
| Platform | REST `/v1` with a generated OpenAPI 3.1 document, idempotency keys, signed webhooks with retries |

<details>
<summary><b>Offline sync and conflicts</b></summary>
<br>
<img src="assets/sync.svg" width="900" alt="Nothing is lost offline, and concurrent edits merge per field in the same way on every replica. Writes go up as per-field patches with hybrid logical clocks. Reads come back through projections, a separate sync database and PowerSync.">

Writes never go through the sync engine. The phone sends per-field patches with hybrid logical clock stamps, and the server checks auth and tenant again for each one. Each field has a merge rule: last writer wins, set union, create only, a state machine, or server only. Reads come back through projections in a separate database, so the replication role cannot see anything else. A chaos harness with dropped, duplicated and reordered messages and five minutes of clock skew converges with nothing lost and nothing doubled.
</details>

<details>
<summary><b>CRM push, exactly once</b></summary>
<br>
<img src="assets/crm-push.svg" width="900" alt="Every lead reaches the CRM exactly once. Failures wait for a retry or a human and never become a duplicate.">

Matching weighs name, company, domain and phonetics. A lead links automatically only above 0.92 and with an identity anchor such as the e-mail domain. From 0.70 it goes to review. Each push writes a step journal, so a write whose answer was lost is found again, not repeated. An outage or an expired sign-in pauses the queue and sends one reconnect mail. 10,000 chaos runs per connector against simulated CRMs ended with 0 duplicates.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/shots/console-crm-errors-dark.png">
  <img src="assets/shots/console-crm-errors-light.png" width="900" alt="Console CRM errors: three leads rejected for the same industry value, with the closest valid value and a button to fix all three.">
</picture>
</details>

<details>
<summary><b>Tenant isolation and security</b></summary>
<br>
<img src="assets/tenant-isolation.svg" width="900" alt="A request can only see its own tenant's rows. The database enforces it with forced row-level security and a role that cannot bypass it, and a cross-tenant suite probes every route.">

Every table has forced row-level security, and the app's database role cannot bypass it. A cross-tenant suite attacks every route, and a new route without a probe fails the build. The audit log is hash-chained per tenant. CRM tokens are encrypted with a per-tenant key. Outbound calls go through an egress guard against SSRF. The follow-up draft and the card reader treat all visitor text as data, never as instructions.
</details>

<details>
<summary><b>Microsoft Teams</b></summary>
<br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/shots/teams-cards-dark.png">
  <img src="assets/shots/teams-cards-light.png" width="900" alt="Four Teams cards: key account at the booth with an @mention of the account owner, a hand-over, a help request, and the evening booth summary.">
</picture>

Cards carry pointers, never visitor contact data. A test enforces this. The webhook address is stored as a secret, posts are rate-limited and merged when the booth gets busy, and a failing channel pauses itself and tells the admin. The cards above are drawn from the real card payloads in a neutral frame.
</details>

<details>
<summary><b>More screens</b></summary>
<br>
<img src="assets/shots/console-report-light.png" width="900" alt="Fair report: leads, top leads, cost per lead and cost per top lead.">
<img src="assets/shots/console-setup-mapping-light.png" width="900" alt="Setup wizard, CRM mapping step with a passed dry-run.">
<img src="assets/shots/console-review-same-person-light.png" width="900" alt="Review queue: is this the same person as an existing CRM contact?">
<img src="assets/shots/console-leads-light.png" width="900" alt="Leads grid with rating, CRM state and consent.">
</details>

<details>
<summary><b>Test inventory</b></summary>
<br>

Last full run on 30 November 2026: 789 integration tests, 45 console end-to-end tests, 47 device flows on an Android emulator, 3 chaos suites, API contract fuzzing, and 70 of 70 stories in scope with all 187 gating acceptance criteria tested. 274 commits between 27 November and 6 December 2026.
</details>

## Limits

- Not used at a real fair yet. All CRM, mail, payment and Teams tests ran against simulators or test modes.
- The card set is synthetic. The F1 target of 0.97 is not met, and latency on the production model route is not measured yet.
- Android only so far. The iOS build is not verified.
- Legal review of consent texts and AI labelling is still open.

## Status

Feature-complete MVP. The code is closed source. If you run a booth and want to try it, or want to talk about how it was built, get in touch via LinkedIn.

---

Moritz Klass. Agentic engineering, evaluation and security. [LinkedIn](https://linkedin.com/in/moritz-klass-719087138)
