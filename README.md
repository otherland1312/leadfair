# leadfair

**Trade-fair lead capture that works offline. Scan a badge or business card at the booth, ask your questions, and get
one clean, consented lead in HubSpot or Salesforce.**

[![Tests](https://github.com/otherland223/leadfair/actions/workflows/tests.yml/badge.svg)](https://github.com/otherland223/leadfair/actions/workflows/tests.yml)
[![Release](https://img.shields.io/github/v/release/otherland223/leadfair)](https://github.com/otherland223/leadfair/releases)
[![Requirements](https://img.shields.io/badge/requirements-StrictDoc-2f6fb7)](https://otherland223.github.io/leadfair/requirements/)
[![Licence: AGPL-3.0](https://img.shields.io/badge/licence-AGPL--3.0-blue)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/phone-screens-dark.png">
  <img src="docs/screenshots/phone-screens-light.png" alt="Four screens of the phone app: quick scan of a business card, the lead form with rating and questions as chips, the consent screen that the visitor reads and ticks, and the lead list while the phone is offline.">
</picture>

<sub>Real screens of the Android app on an emulator, with fictional demo data. More screens, the console included:
[docs/screenshots](docs/screenshots).</sub>

## Try it

You need Node 26, pnpm 12 (`corepack enable`) and Docker.

```bash
git clone https://github.com/otherland223/leadfair.git && cd leadfair
pnpm install
cp .env.example .env && pnpm setup:env   # fills every secret in .env with a generated value
pnpm db:up                               # Postgres 17 in Docker on port 55432
pnpm db:setup                            # roles, database, migrations and a demo workspace
pnpm start                               # builds the console, serves console + API + worker on :8787
```

Open <http://localhost:8787/console> and sign in as `owner@demo.test`, the demo owner that `pnpm db:setup` prints
(development sign-in, refused in production). The phone app, offline sync and the identity provider need more steps:
[docs/development.md](docs/development.md). To run your own server: [docs/self-hosting.md](docs/self-hosting.md).

## Why it exists

At a trade fair, leads are written on paper, typed into a phone app that needs the hall Wi-Fi, or scanned into a
vendor's silo. Afterwards someone cleans the list, finds the duplicates and imports it into the CRM, days later. Consent
for marketing mail is often missing or cannot be proven. The tools that solve this are sold per user and per year,
which fits badly with a few fairs a year and a changing booth team.

leadfair stores every lead on the phone first and syncs it when there is a connection. It keeps one deduplicated person
with a separate conversation for each talk, writes each lead to the CRM once, and records consent so that it can be
proven later.

## What it does today

Every feature below is a [user story](https://otherland223.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html)
with acceptance criteria, and each criterion lists the tests that prove it. A story counts as done only when CI finds a
passing test for every criterion. Phone tests run on an Android emulator or phone, and their results are committed in
[requirements/evidence](requirements/evidence).

**At the booth (Android app)**
- badge and QR scan loop
- business card capture: auto edge, crop, sharp shot
- name in seconds, also offline
- works without network, syncs by itself
- undo, delete, correct without overwriting the CRM
- one-thumb questions, contact type, A/B/C rating
- one person, one conversation per colleague
- returning visitors and existing customers recognised
- key-account alert to the account owner
- notes as a chat, mentions, call an expert to the booth
- push notifications
- shared booth phone, shift hand-over
- visitors who refuse a scan

**Consent and privacy**
- spoken or ticked consent, in the visitor's language
- double opt-in from your own sending domain
- one-click withdrawal in every mail
- erasure, also in the connected CRM
- automatic retention
- AI-filled values marked until confirmed
- no per-person numbers unless switched on
- tamper-evident audit log

**In the office (web console)**
- sign-up, events, setup checklist
- questionnaire builder with rules
- badge test before day 1, pretix lookup
- team invites, link sign-in for temporary staff
- roles per event, MFA for admins
- your logo, colleague photos
- hottest leads first the next morning
- AI-read fields next to the card image
- duplicate review, clean-up of junk leads
- organiser export import
- end-of-day sync verdict
- live counters, daily debrief, PDF report with cost per lead
- routing by key account, postal code or country
- follow-up mail drafts, checked against the conversation
- CSV, Excel and vCard export
- lost phone wipe, member removal, hand-over

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/console-leads-dark.png">
  <img src="docs/screenshots/console-leads-light.png" width="900" alt="The leadfair web console: the leads of a fictional demo fair with rating, owner, consent and CRM state per lead.">
</picture>

**CRM and integrations**
- HubSpot and Salesforce over OAuth
- field mapping with a dry-run
- in the CRM within a minute: one contact, one activity per conversation
- completes CRM records, never overwrites them
- CRM outage: leads wait, no duplicates
- CRM errors fixed in place
- Microsoft Teams channel cards
- public REST API (OpenAPI 3.1)
- signed webhooks

The HubSpot and Salesforce tests run against simulators of each API in this repository, including faults. No test has
run against a real HubSpot portal or Salesforce org yet. How to run them against a sandbox:
[connectors/README.md](connectors/README.md#what-the-tests-prove-and-what-they-do-not).

**Self-hosting**
- one container image: API, job worker, console ([docs/self-hosting.md](docs/self-hosting.md))
- no licence gate
- row-level security between workspaces
- egress guard for outbound calls
- LLM gateway with an EU route, eval gate in CI ([eval/README.md](eval/README.md))
- works without an LLM

## Roadmap

Planned, not built yet. Details in the open
[user stories](https://otherland223.github.io/leadfair/requirements/leadfair/docs/requirements/stories.sdoc.html) and
[architecture decisions](docs/adr).

**Next (v0.2.0)**
- LLM tracing with Langfuse (EU), personal data masked
- iOS app
- card reading: part A of the held-out set up to the 0.95 floor

**Before the first pilot fair**
- visitor access export
- audit trail in the console
- bulk actions, score override
- photo and signature questions
- questionnaire preview and library
- questionnaire changes during the fair, closing and moving events
- practice scan, day-1 readiness board
- unreadable badges, audio memos
- backups and a restore drill
- promises, Excel per owner
- material sent once
- import from other lead tools, enrichment
- problem reports and feature requests
- hosted edition: passes, seat moves, AVV and TOMs

**Later**
- Microsoft sign-in and Microsoft 365 photos
- SAML single sign-on, SCIM
- temporary access that ends with the fair
- Pipedrive and Dynamics 365
- more languages
- back sides and bilingual cards
- inside-sales alerts, CRM tasks for A-leads
- organiser badge lookup, counter tablet, hostess mode, kiosk
- NFC badges
- data-quality view, deal attribution, fair balance sheet
- MCP server for AI agents
- field error reporting and operator dashboards
- audit checkpoints in write-once storage
- store builds of the phone app

## How it fits together

<p align="center">
<img src="docs/img/architecture.svg" width="900" alt="Booth staff capture leads in the mobile app, which works offline and writes through the API. PowerSync streams changes from Postgres back to the phones. The API and the job worker share one Postgres with row-level security, and the worker pushes leads to the CRM, calls the LLM for card extraction, sends mail and delivers webhooks.">
</p>

Every table carries the workspace id, and Postgres row-level security keeps workspaces apart for every query of the API
and the worker. Phones never read base tables: PowerSync reads a projection with only the columns a device may see.
Writes from the phone go through the API, which checks the session, the event and the row-level security for each
change. More in [docs/architecture.md](docs/architecture.md), the decisions in [docs/adr](docs/adr) and the
specs in [docs/spec](docs/spec).
Every container, component and unit (C4 model), with its requirements and integration tests: [architecture pages](https://otherland223.github.io/leadfair/requirements/leadfair/docs/requirements/architecture.sdoc.html).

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
| `docs/requirements` | requirements, test cases, user stories and decisions in StrictDoc ([web pages](https://otherland223.github.io/leadfair/requirements/)) |

## Self-hosted or hosted

The code is under the [GNU AGPL-3.0](LICENSE). You can run it yourself, change it and use it in your company. The
self-hosted edition (`EDITION=selfhosted`, the default) has no licence gate: every feature works without a payment.
If you offer a changed version to others over a network, the AGPL asks you to publish your changes.

A hosted service (EU hosting, updates, support) is planned. The author offers a commercial licence for companies that
cannot use the AGPL. Billing with Stripe, seats and event passes are only active in the hosted edition (`EDITION=hosted`).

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

## What we learned building it with agents

Coding agents (Claude) wrote the requirements and the architecture, built the packages in parallel, and reviewed each
other's work for correctness, security and usability before a merge. One person set goals, took the product decisions,
tested the app on a real phone and approved merges, in about ten days. The code was reviewed by agents, not line by line
by a person, so treat it like any young project and read what you deploy. The full story, with cost and every incident:
[docs/how-it-was-built.md](docs/how-it-was-built.md). This repository starts with one commit: the private history of
about 400 commits was squashed for publication, because it held internal names, paths and test hosts.

Agents make mistakes that look like success, and so did ours:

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

## Contributing and security

Issues and pull requests are welcome. Because leadfair is dual-licensed, outside contributions need a contributor
licence agreement: see [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately: see
[SECURITY.md](SECURITY.md). Changes per release: [CHANGELOG.md](CHANGELOG.md).

## Licence

Copyright © 2026 Moritz Klass. Licensed under the [GNU Affero General Public License v3.0](LICENSE). A commercial
licence is available on request.
