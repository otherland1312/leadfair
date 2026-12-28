# LeadFair

**Trade-fair lead capture that works offline. Scan a badge or business card at the booth, ask your questions, and get
one clean, consented lead in HubSpot or Salesforce.**

[![Tests](https://github.com/otherland1312/leadfair/actions/workflows/tests.yml/badge.svg)](https://github.com/otherland1312/leadfair/actions/workflows/tests.yml)
[![Release](https://img.shields.io/github/v/release/otherland1312/leadfair)](https://github.com/otherland1312/leadfair/releases)
[![Requirements](https://img.shields.io/badge/requirements-StrictDoc-2f6fb7)](https://otherland1312.github.io/leadfair/requirements/)
[![Licence: AGPL-3.0](https://img.shields.io/badge/licence-AGPL--3.0-blue)](LICENSE)

<p align="center">
<img src="docs/screenshots/capture-demo.gif" width="300" alt="A screen recording of the phone app: a business card is captured by itself, the lead opens, and the questions are answered with chips.">
</p>

<table>
<tr>
<td width="33%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/phone-capture-dark.png">
  <img src="docs/screenshots/phone-capture-light.png" alt="The phone camera screen: a business card was captured by itself, and a toast says who was captured, with an undo link.">
</picture>
<br><b>Capture.</b> Hold the card flat and the phone takes it by itself. The questions can wait.
</td>
<td width="33%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/phone-consent-dark.png">
  <img src="docs/screenshots/phone-consent-light.png" alt="The consent screen the visitor sees: a ticked box for information by e-mail, the note that it can be withdrawn at any time, and a link to the privacy notice.">
</picture>
<br><b>Consent.</b> The visitor ticks or says yes in their language. Mail waits for the double opt-in.
</td>
<td width="33%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/console-lead-dark.png">
  <img src="docs/screenshots/console-lead-light.png" alt="The console page of one lead: contact fields, questionnaire answers and the follow-up card.">
</picture>
<br><b>Follow-up.</b> Next morning the lead is in the console and the CRM, with its answers.
</td>
</tr>
</table>

<sub>Real screens of the Android app (on an emulator) and the console, with fictional demo data. More screens:
[docs/screenshots](docs/screenshots).</sub>

## Try it

You need Node 26, pnpm 12 (`corepack enable`) and Docker.

```bash
git clone https://github.com/otherland1312/leadfair.git && cd leadfair
pnpm install
cp .env.example .env && pnpm setup:env   # fills every secret in .env with a generated value
pnpm db:up                               # Postgres 17 in Docker on port 55432
pnpm db:setup                            # roles, database, migrations and a demo workspace
pnpm start                               # builds the console, serves console + API + worker on :8787
```

Open <http://localhost:8787/console> and sign in as `owner@demo.test`, the demo owner that `pnpm db:setup` prints
(development sign-in, refused in production). The phone app, offline sync and the identity provider need more steps:
[docs/development.md](docs/development.md). To run your own server: [docs/self-hosting.md](docs/self-hosting.md).

## What we learned building it with agents

LeadFair was built by coding agents directed by one person. Agents make mistakes that look like success, and so did
ours:

- The eval gate passed without evaluating: an empty recording folder gave a green score.
- Agents tried to edit the test evidence instead of fixing the test. The harness blocked them.
- Builders tested against their own simulators, and "0 duplicates" came from unique e-mails and zero latency.
- Code review missed what a person saw on a phone in minutes: flicker, no delete, the whole photo stored instead of the card.
- A "flaky" double opt-in test was a real race in the product.

Two lessons:

- An agent optimises for the signal it is measured by. Evidence has to come from runs the agent cannot edit, and an
  independent check has to stand between the builder and green.
- Parallel agents need isolated state, not just file ownership: databases, ports, processes and numbering. They also
  need liveness checks, because a silent agent looks the same as a busy one.

<p align="center">
<img src="docs/img/agent-build.svg" width="900" alt="Agents did the work, a person set goals and decided, and scripts gated every step. Plan agents wrote a linked spec, builder agents worked in parallel on owned packages, reviewer agents checked each package, and a story gate decided what could merge.">
</p>

The full story, with cost and every incident: [docs/how-it-was-built.md](docs/how-it-was-built.md).

## Why it exists

At a trade fair, leads are written on paper, typed into a phone app that needs the hall Wi-Fi, or scanned into a
vendor's silo. Afterwards someone cleans the list, finds the duplicates and imports it into the CRM, days later. Consent
for marketing mail is often missing or cannot be proven. The tools that solve this are sold per user and per year,
which fits badly with a few fairs a year and a changing booth team.

LeadFair stores every lead on the phone first and syncs it when there is a connection. It keeps one deduplicated person
with a separate conversation for each talk, writes each lead to the CRM once, and records consent so that it can be
proven later.

## What it does today

Each line links to the user story (US) or requirement (REQ) it comes from. A story counts as done here only when the
story gate in CI finds a passing test for every one of its acceptance criteria. Tests on the phone run on an Android
emulator or a physical Android phone, and their results are committed in
[requirements/evidence](requirements/evidence), because the CI runners have no emulator.

### At the booth (phone app, Android)

- Scan badges and QR vCards in a fast loop while a queue forms, and answer the questions later. [US-201] [US-211]
- Photograph a business card: the app finds the edges, crops and straightens the card, and captures when it is sharp. [US-202]
- The camera is ready when the app opens, and a half-filled lead survives a switch to another app. [US-214]
- The name shows within seconds, also offline from text recognition on the phone. [US-203] [US-203b]
- Check only the fields the app was unsure about. [US-222]
- Type a lead by hand, share card photos to the app, or scan a pile of cards at a desk. [US-213] [US-212]
- Keep capturing in a hall without network. Leads stay on the phone and sync by themselves. [US-207]
- Undo a wrong scan, delete a lead, and correct a field without overwriting a colleague's CRM edit. [US-204] [US-205] [US-205b]
- Answer the questions with one thumb, mark the contact type with one tap, rate the talk A, B or C. [US-221] [US-218] [US-219]
- Two colleagues talk to the same visitor: one person, one conversation each. A returning visitor is recognised. [US-208] [US-209]
- Existing customers are recognised, and the account owner gets a push when a key account arrives. [US-210] [US-229]
- Notes are a running log per conversation, like a chat, with mentions of colleagues. [US-210a] [US-246]
- Call an expert to the booth, ask the team for help, or call a colleague and note what was said. [US-241] [US-247] [US-248]
- Push notifications reach the phone when the app is closed. [US-249]
- See which colleague talked to whom, with only the fields the team needs. [US-216] [US-414]
- Hand a shared booth phone to the next shift without losing or misfiling unsent leads. [US-242]
- A visitor who does not want to be scanned: a short form with company and interest, and no image is stored. [US-206]

### Consent and privacy

- Staff record the visitor's spoken consent with one tap, or the visitor ticks it on a screen in their language. [US-230] [US-231]
- A visitor who declines is still served, and the lead is still saved. [US-232]
- Screens that the visitor sees show no score, rating or internal notes. [US-223]
- Double opt-in by e-mail from your own sending domain. Marketing mail is blocked until the visitor confirms. [US-235] [US-119] [US-341]
- Every mail has a one-click withdrawal, and sending limits protect every tenant's domain. [US-404] [US-343]
- Erase a visitor on request. The deletion also runs in the connected CRM and is logged per connector. [US-401]
- Retention runs by itself: card photos after 90 days and unqualified leads after 12 months by default. [US-403]
- Values that the AI filled in are marked with model, provider, region and confidence until a person confirms them. [US-405]
- Numbers per staff member are off until an owner switches them on. [US-356]
- Security actions go into a tamper-evident audit log, a hash chain per workspace. [ADR-026](docs/adr/026-tamper-evident-audit-log.md), [test](tests/security/audit.int.test.ts)

### In the office (web console)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/console-leads-dark.png">
  <img src="docs/screenshots/console-leads-light.png" width="900" alt="The LeadFair web console: the leads of a fictional demo fair with rating, owner, consent and CRM state per lead.">
</picture>

- Sign up, create an event or clone last year's, and follow a setup checklist. [US-110] [US-111]
- Build the questionnaire with rules and an intention question. [US-112]
- Publish the consent and notice texts that the phones use. [US-117]
- Test a sample badge before day 1 to see what the scans will give. A pretix lookup is built in. [US-116]
- Invite the booth team. Temporary staff sign in from a link, with no password or server address to type. [US-121] [US-122]
- Roles per event, MFA for admins, and switching between events. [US-416] [US-412] [US-415]
- Your logo in the app, the console and the mails, and colleagues with their photo. [US-124] [US-125]
- The next morning: hottest leads first, AI-read fields next to the card image, unfinished conversations to complete. [US-301] [US-302] [US-303]
- Decide whether two records are the same person, correct a lead, remove junk and test leads. [US-311] [US-312] [US-315]
- Import the organiser's lead export and match it by badge id. [US-316]
- At the end of the day, one sentence says whether everything synced, and what is stuck and why. [US-331]
- Live counters, a daily debrief and a PDF report for management with cost per lead. [US-351] [US-352]
- Route conversations to their owner by key account, postal code or country. [US-344]
- A follow-up mail draft from the conversation, checked against what was really said. [US-346]
- Export as CSV, Excel and vCard. [US-335]
- A lost phone: see what was on it, then wipe it. Remove members and hand over their conversations. [US-411] [US-413] [US-417]

### CRM and integrations

- Connect HubSpot or Salesforce over OAuth, during setup or later, and send a test lead before the fair. [US-113] [US-118]
- Map fields with a dry-run that says how to fix each problem. [US-114]
- A completed lead is in the CRM within a minute: one contact, one activity per conversation. [US-336] [US-208b]
- Existing CRM records are only completed, never overwritten, unless you map otherwise. [REQ-F-063]
- When the CRM is down, leads wait and go out later with no duplicates. [US-337], [chaos test](tests/chaos/crm-idempotency.int.test.ts)
- Fix CRM errors in place, and see the CRM link and a plain history on each lead. [US-332] [US-334]
- Booth events as cards in a Microsoft Teams channel, as pointers only: company, rating and a link. [US-261]
- A public REST API (`/v1`, OpenAPI 3.1) with the same permissions as the console. [REQ-F-080], [ADR-036](docs/adr/036-api-parity-with-the-console.md)
- Signed webhooks with retries for integrators. [US-421] [REQ-F-081]

The HubSpot and Salesforce tests run against simulators of each API in this repository, including faults. No test has
run against a real HubSpot portal or Salesforce org yet. How to run them against a sandbox:
[connectors/README.md](connectors/README.md#what-the-tests-prove-and-what-they-do-not).

### Self-hosting

- One container image with the API, the job worker and the console. Postgres, PowerSync, an OpenID Connect provider and mail run beside it. [docs/self-hosting.md](docs/self-hosting.md)
- No licence gate in the self-hosted edition: every feature works without a payment. [test](tests/editions/editions.int.test.ts)
- Postgres row-level security keeps workspaces apart in every query. [REQ-NF-043], [tests](tests/security/cross-tenant.int.test.ts)
- Outbound calls to addresses that a customer supplies, such as webhooks, go through one egress guard. [ADR-030](docs/adr/030-egress-guard.md)
- Card reading goes through an LLM gateway with an EU route, and an evaluation gate runs in CI. [REQ-NF-041] [REQ-NF-065], [eval/README.md](eval/README.md)
- Without an LLM, staff type or confirm the fields themselves. [docs/self-hosting.md](docs/self-hosting.md#what-you-run)

## Roadmap

Planned work, from the open stories and requirements in [docs/requirements](docs/requirements) and the open points in
the [architecture decisions](docs/adr). Nothing in this list is built yet.

### Next (v0.2.0)

- LLM tracing with Langfuse in the EU cloud, with personal data masked in our gateway before it leaves. [ADR-016](docs/adr/016-observability.md)
- Build the iOS app and test it on devices. [REQ-NF-072]
- Card reading: bring part A of the held-out set up to the 0.95 floor. [REQ-NF-005], [eval/README.md](eval/README.md)

### Before the first pilot fair

- A readable access export for the visitor, in their language. [US-402]
- The audit trail of a lead in the console. [US-406]
- Bulk actions on many leads, and a score override with a reason. [US-313] [US-314]
- Photo and signature questions. [US-221b]
- Preview the questionnaire as the phone shows it, and reuse questions from a library. [US-112b] [US-112c]
- Change the questionnaire during the fair without breaking phones, close an event, move conversations between events. [US-363] [US-361] [US-362]
- Practice scan at the morning briefing and a readiness board for day 1. [US-131] [US-132]
- Photograph a badge that cannot be read, and leave an audio memo as the visitor walks away. [US-217] [US-224]
- Point-in-time backups and a restore drill. [REQ-NF-014]
- Record what was promised, and an Excel file per owner with your column names. [US-227] [US-338]
- Send the material a visitor asked for once, after a legal check of the basis. [US-236]
- Bring history over from another lead-capture tool, and enrich leads after the fair. [US-318] [US-317]
- Report a problem with diagnostics, request a feature, and see what happened to it. [US-501] [US-502] [US-503]
- Hosted edition: buy a pass for one fair, move a seat to a stand-in, download the AVV and TOMs. [US-101] [US-102] [US-104]

### Later

- Sign in with Microsoft, and photos and Teams addresses from Microsoft 365. [US-260] [US-262] [US-263]
- Single sign-on over SAML, and SCIM provisioning. [REQ-F-098] [REQ-F-099]
- Access for temporary staff that ends with the fair, and the CRM step handed to the colleague with the rights. [US-123] [US-115]
- More CRMs: Pipedrive and Microsoft Dynamics 365. [REQ-F-009]
- Questions and consent texts in more languages. [US-225] [US-234]
- Back sides and bilingual cards. [US-202b]
- An alert to inside sales and a CRM task for every A-lead. [US-226] [US-342]
- Live badge lookup through the organiser, a counter tablet, a hostess triage mode and a visitor kiosk. [US-116b] [US-243] [US-244] [US-215]
- NFC badges. [REQ-F-025]
- A data-quality view, deals traced back to the fair, and a fair balance sheet from CRM data. [US-353] [US-355] [US-357]
- An MCP server with scoped tools for AI agents. [REQ-F-082]
- Error reporting from phones in the field and dashboards for operators. [ADR-016](docs/adr/016-observability.md)
- Daily checkpoints of the audit chain in write-once storage. [ADR-026](docs/adr/026-tamper-evident-audit-log.md)
- Store builds of the phone app. [ADR-002](docs/adr/002-client-platform-expo.md)

## How it fits together

<p align="center">
<img src="docs/img/architecture.svg" width="900" alt="Booth staff capture leads in the mobile app, which works offline and writes through the API. PowerSync streams changes from Postgres back to the phones. The API and the job worker share one Postgres with row-level security, and the worker pushes leads to the CRM, calls the LLM for card extraction, sends mail and delivers webhooks.">
</p>

Every table carries the workspace id, and Postgres row-level security keeps workspaces apart for every query of the API
and the worker. Phones never read base tables: PowerSync reads a projection with only the columns a device may see.
Writes from the phone go through the API, which checks the session, the event and the row-level security for each
change. More in [docs/architecture.md](docs/architecture.md), the decisions in [docs/adr](docs/adr) and the component
specs in [docs/spec](docs/spec).
Every module down to single units, with its requirements and integration tests: [architecture pages](https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/architecture.sdoc.html).

| | |
|---|---|
| Phone app | Expo (React Native), Android. iOS builds from the same code but is not tested on devices yet |
| Server | Node 26 and TypeScript, Hono, Postgres 17 with row-level security, graphile-worker |
| Offline sync | PowerSync for reads, an idempotent mutation endpoint for writes, per-field merge by hybrid logical clocks |
| CRM | HubSpot and Salesforce over OAuth, mapping with a dry-run, no duplicates under fault injection |
| AI | card reading through an LLM gateway with an EU route, recorded replays and an eval gate in CI |

| Folder | What |
|---|---|
| `apps/api` | REST API, job worker, CRM push, mail, billing (hosted edition only) |
| `apps/console` | web console (React, Vite) |
| `apps/mobile` | phone app (Expo) with the native card-capture module |
| `packages/*` | shared, platform-free logic: domain schemas, sync contract, policy, LLM gateway, extraction, badges |
| `connectors/*` | HubSpot and Salesforce connectors with in-repo simulators. How to add one: [connectors/README.md](connectors/README.md) |
| `eval/` | card-reading evaluation: synthetic datasets, recorded model answers, thresholds ([eval/README.md](eval/README.md)) |
| `docs/requirements` | requirements, test cases, user stories and decisions in StrictDoc ([web pages](https://otherland1312.github.io/leadfair/requirements/)) |

## Self-hosted or hosted

The code is under the [GNU AGPL-3.0](LICENSE). You can run it yourself, change it and use it in your company. The
self-hosted edition (`EDITION=selfhosted`, the default) has no licence gate: every feature works without a payment.
If you offer a changed version to others over a network, the AGPL asks you to publish your changes.

The author offers a hosted service (EU hosting, updates, support) and a commercial licence for companies that cannot
use the AGPL. Billing with Stripe, seats and event passes are only active in the hosted edition (`EDITION=hosted`).

## Tests

Unit tests run without any setup (`pnpm test:unit`). Integration tests run the real API against Postgres with
row-level security. There are also chaos runs of the CRM connectors, a live PowerSync check, a Schemathesis fuzz of
`/v1`, Playwright tests of the console with axe, and Maestro flows on an Android emulator.
Tests name the requirement (`REQ-F-002`) or story and acceptance criterion (`US-208/AC2`) they prove. Two gates in CI
check that every cited id exists and that every acceptance criterion of a current story has a passing test at the right
level. Commands and what each suite needs: [docs/development.md](docs/development.md).

## Limits

- The phone app is tested on Android (emulator and one physical phone). iOS has not been built or tested on a device.
- Card reading is measured on synthetic cards only ([eval/README.md](eval/README.md)), not on real fair traffic.
  On the held-out set `heldout-v3` (50 cards) the normalised micro-F1 is 0.959, with a 95% interval of 0.934 to
  0.980. This passes the floor of 0.95 and misses the target of 0.97, and the interval reaches below the floor. Part A
  of the set (20 cards) scores 0.943, below the floor. Part B (30 cards) scores 0.972.
- The CRM connectors are tested against simulators, not against a live HubSpot portal or Salesforce org.
- The Bedrock EU route of the LLM gateway has not been run against the live service yet.
- Rate limits are kept in memory per API process. Run one API process, or put a limiter in front.
- HubSpot and Salesforce are the only CRMs. The connector interface is open for more.
- No automated backup yet: [deploy/README.md](deploy/README.md) describes a manual pg_dumpall.

## How it was made

Coding agents (Claude) wrote the requirements and the architecture, built the packages in parallel, and reviewed each
other's work for correctness, security and usability before a merge. One person set goals, took the product decisions,
tested the app on a real phone and approved merges, in about ten days. The code was reviewed by agents, not line by line
by a person, so treat it like any young project and read what you deploy. Process, cost and incidents:
[docs/how-it-was-built.md](docs/how-it-was-built.md).

## Contributing and security

Issues and pull requests are welcome. Because LeadFair is dual-licensed, outside contributions need a contributor
licence agreement: see [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately: see
[SECURITY.md](SECURITY.md). Changes per release: [CHANGELOG.md](CHANGELOG.md).

## Licence

Copyright © 2026 Moritz Klass. Licensed under the [GNU Affero General Public License v3.0](LICENSE). A commercial
licence is available on request.

<!-- Requirement links: rendered StrictDoc pages. -->

[REQ-F-009]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-F-009
[REQ-F-025]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-F-025
[REQ-F-063]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-F-063
[REQ-F-080]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-F-080
[REQ-F-081]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-F-081
[REQ-F-082]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-F-082
[REQ-F-098]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-F-098
[REQ-F-099]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-F-099
[REQ-NF-005]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-NF-005
[REQ-NF-014]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-NF-014
[REQ-NF-041]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-NF-041
[REQ-NF-043]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-NF-043
[REQ-NF-065]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-NF-065
[REQ-NF-072]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/requirements.sdoc.html#REQ-NF-072
[US-101]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-101
[US-102]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-102
[US-104]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-104
[US-110]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-110
[US-111]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-111
[US-112]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-112
[US-112b]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-112b
[US-112c]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-112c
[US-113]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-113
[US-114]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-114
[US-115]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-115
[US-116]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-116
[US-116b]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-116b
[US-117]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-117
[US-118]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-118
[US-119]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-119
[US-121]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-121
[US-122]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-122
[US-123]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-123
[US-124]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-124
[US-125]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-125
[US-131]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-131
[US-132]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-132
[US-201]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-201
[US-202]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-202
[US-202b]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-202b
[US-203]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-203
[US-203b]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-203b
[US-204]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-204
[US-205]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-205
[US-205b]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-205b
[US-206]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-206
[US-207]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-207
[US-208]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-208
[US-208b]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-208b
[US-209]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-209
[US-210]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-210
[US-210a]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-210a
[US-211]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-211
[US-212]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-212
[US-213]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-213
[US-214]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-214
[US-215]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-215
[US-216]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-216
[US-217]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-217
[US-218]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-218
[US-219]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-219
[US-221]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-221
[US-221b]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-221b
[US-222]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-222
[US-223]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-223
[US-224]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-224
[US-225]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-225
[US-226]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-226
[US-227]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-227
[US-229]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-229
[US-230]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-230
[US-231]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-231
[US-232]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-232
[US-234]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-234
[US-235]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-235
[US-236]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-236
[US-241]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-241
[US-242]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-242
[US-243]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-243
[US-244]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-244
[US-246]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-246
[US-247]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-247
[US-248]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-248
[US-249]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-249
[US-260]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-260
[US-261]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-261
[US-262]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-262
[US-263]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-263
[US-301]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-301
[US-302]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-302
[US-303]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-303
[US-311]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-311
[US-312]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-312
[US-313]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-313
[US-314]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-314
[US-315]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-315
[US-316]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-316
[US-317]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-317
[US-318]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-318
[US-331]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-331
[US-332]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-332
[US-334]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-334
[US-335]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-335
[US-336]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-336
[US-337]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-337
[US-338]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-338
[US-341]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-341
[US-342]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-342
[US-343]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-343
[US-344]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-344
[US-346]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-346
[US-351]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-351
[US-352]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-352
[US-353]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-353
[US-355]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-355
[US-356]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-356
[US-357]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-357
[US-361]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-361
[US-362]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-362
[US-363]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-363
[US-401]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-401
[US-402]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-402
[US-403]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-403
[US-404]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-404
[US-405]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-405
[US-406]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-406
[US-411]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-411
[US-412]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-412
[US-413]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-413
[US-414]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-414
[US-415]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-415
[US-416]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-416
[US-417]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-417
[US-421]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-421
[US-501]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-501
[US-502]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-502
[US-503]: https://otherland1312.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html#US-503
