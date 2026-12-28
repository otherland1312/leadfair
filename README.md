# LeadFair

**Trade-fair lead capture that works offline: scan a badge or business card at the booth, ask your questions, and get
one clean, consented lead in HubSpot or Salesforce.**

[![Tests](https://github.com/otherland1312/leadfair/actions/workflows/tests.yml/badge.svg)](https://github.com/otherland1312/leadfair/actions/workflows/tests.yml)
[![Release](https://img.shields.io/github/v/release/otherland1312/leadfair)](https://github.com/otherland1312/leadfair/releases)
[![Requirements](https://img.shields.io/badge/requirements-StrictDoc-2f6fb7)](https://otherland1312.github.io/leadfair/)
[![Licence: AGPL-3.0](https://img.shields.io/badge/licence-AGPL--3.0-blue)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/console-leads-dark.png">
  <img src="docs/screenshots/console-leads-light.png" width="900" alt="The LeadFair web console: the leads of a fictional demo fair with rating, owner, consent and CRM state per lead.">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/phone-screens-dark.png">
  <img src="docs/screenshots/phone-screens-light.png" width="900" alt="Screenshots of the phone app: quick scan of a business card, the lead form with questions, visitor consent and the lead list while offline.">
</picture>

<sub>Screenshots of the running console and of the phone app on an Android emulator, with fictional demo data. More
screens: [docs/screenshots](docs/screenshots).</sub>

| | |
|---|---|
| Phone app | Expo (React Native), Android. iOS builds from the same code but is not tested on devices yet |
| Server | Node 26 and TypeScript, Hono, Postgres 17 with row-level security, graphile-worker |
| Offline sync | PowerSync for reads, an idempotent mutation endpoint for writes, per-field merge by hybrid logical clocks |
| CRM | HubSpot and Salesforce over OAuth, mapping with a dry-run, no duplicates under fault injection |
| AI | card reading through an LLM gateway with an EU route, recorded replays and an eval gate in CI |
| Licence | AGPL-3.0, commercial licence and hosting available from the author |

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

The full story, with cost and every incident: [docs/how-it-was-built.md](docs/how-it-was-built.md).

## The problem

At a trade fair, leads are written on paper, typed into a phone app that needs the hall Wi-Fi, or scanned into a
vendor's silo. Afterwards someone cleans the list, finds the duplicates and imports it into the CRM, days later. Consent
for marketing mail is often missing or cannot be proven. The tools that solve this are sold per user and per year,
which fits badly with a few fairs a year and a changing booth team.

## The idea

- **Offline first.** Every lead is stored on the phone first and syncs by itself when there is a connection.
- **A person, many conversations.** The contact is deduplicated, each conversation stays its own lead with its own
  questionnaire, rating, owner and follow-up.
- **One write to the CRM.** Leads are matched against existing contacts. Unsure matches go to a person. Writes are
  idempotent and only fill empty fields unless you map otherwise.
- **Consent you can prove.** Spoken or ticked consent at the booth, then double opt-in by e-mail in the visitor's
  language. Marketing mail is blocked until the visitor confirms.
- **Open.** A public REST API (`/v1`, OpenAPI 3.1) with signed webhooks has the same permissions as the console.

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

## How it fits together

<p align="center">
<img src="docs/img/architecture.svg" width="900" alt="Booth staff capture leads in the mobile app, which works offline and writes through the API. PowerSync streams changes from Postgres back to the phones. The API and the job worker share one Postgres with row-level security, and the worker pushes leads to the CRM, calls the LLM for card extraction, sends mail and delivers webhooks.">
</p>

Every table carries the workspace id, and Postgres row-level security keeps workspaces apart for every query of the API
and the worker. Phones never read base tables: PowerSync reads a projection with only the columns a device may see.
Writes from the phone go through the API, which checks the session, the event and the row-level security for each
change. More in [docs/architecture.md](docs/architecture.md), the decisions in [docs/adr](docs/adr) and the component
specs in [docs/spec](docs/spec).

| Folder | What |
|---|---|
| `apps/api` | REST API, job worker, CRM push, mail, billing (hosted edition only) |
| `apps/console` | web console (React, Vite) |
| `apps/mobile` | phone app (Expo) with the native card-capture module |
| `packages/*` | shared, platform-free logic: domain schemas, sync contract, policy, LLM gateway, extraction, badges |
| `connectors/*` | HubSpot and Salesforce connectors with in-repo simulators. How to add one: [connectors/README.md](connectors/README.md) |
| `eval/` | card-reading evaluation: synthetic datasets, recorded model answers, thresholds ([eval/README.md](eval/README.md)) |
| `docs/requirements` | requirements, test cases, user stories and decisions in StrictDoc ([web pages](https://otherland1312.github.io/leadfair/)) |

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

- The phone app is tested on Android (emulator and one physical phone). iOS is not tested on a device.
- Card reading is measured on synthetic cards only ([eval/README.md](eval/README.md)), not on real fair traffic.
  On the held-out set `heldout-v3` (50 cards) the normalised micro-F1 is 0.959 (95% interval 0.934–0.980). This
  passes the floor of 0.95 and misses the target of 0.97, and the interval reaches below the floor. Part A of the set
  (20 cards) scores 0.943, below the floor. Part B (30 cards) scores 0.972.
- The Bedrock EU route of the LLM gateway has not been run against the live service yet.
- Rate limits are kept in memory per API process. Run one API process, or put a limiter in front.
- HubSpot and Salesforce are the only CRMs. The connector interface is open for more.
- Several stories are planned for later rounds (see `ROUND` in [stories.sdoc](docs/requirements/stories.sdoc)).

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
