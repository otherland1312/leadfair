# Architecture

leadfair is a TypeScript monorepo (pnpm workspaces, Turborepo). The architecture follows the C4 model
([c4model.com](https://c4model.com)): one **system** (leadfair), its **containers** (each runs or stores data on its own),
their **components** (groups of functions inside one container) and **units** (modules with one job, the code level).
All state lives in Postgres. The phone app keeps its own encrypted copy of what it needs and works without a connection.

<p align="center">
<img src="img/architecture.svg" width="900" alt="Booth staff capture leads in the mobile app, which works offline and writes through the API. PowerSync streams changes from Postgres back to the phones. The API and the job worker share one Postgres with row-level security, and the worker pushes leads to the CRM, calls the LLM for card extraction, sends mail and delivers webhooks.">
</p>

## Containers

| Container | Runs as | Where | Decisions and specs |
|---|---|---|---|
| Phone app (Expo, React Native) | Android app on the booth phones | `apps/mobile`, device logic in `packages/capture-core`, native camera module in `apps/mobile/modules/card-capture` | [ADR-002](adr/002-client-platform-expo.md), [ADR-007](adr/007-card-ocr-on-device-first.md), [SPEC-01](spec/SPEC-01-mobile-capture-app.md), [SPEC-02](spec/SPEC-02-on-device-capture-pipeline.md) |
| Web console (React, Vite) | single-page app in the browser, its files served by the API server under `/console` | `apps/console` | [ADR-033](adr/033-console-spa-served-by-the-api.md), [SPEC-04](spec/SPEC-04-web-console.md) |
| API server (Hono) | Node process `apps/api/src/server.ts` | `apps/api` and most of `packages/`, `connectors/` | [ADR-019](adr/019-node-runs-typescript-directly.md), [ADR-038](adr/038-single-api-process-limits.md), [SPEC-06](spec/SPEC-06-core-domain-api.md) |
| Job worker (graphile-worker) | second Node process of the same program, `apps/api/src/worker.ts`. Without `WORKER=off` the API server runs the jobs itself | `apps/api/src/jobs`, `packages/jobs` | [ADR-005](adr/005-durable-workflow-engine.md), [ADR-006](adr/006-event-bus-outbox.md) |
| Schema migration job | runs once on every start of the stack, then exits | `packages/db/src` | [ADR-020](adr/020-sql-first-data-layer.md) |
| PowerSync service | the unchanged PowerSync image with the sync rules of leadfair | `infra/powersync` | [ADR-003](adr/003-offline-first-sync-and-conflict-model.md), [ADR-021](adr/021-sync-projections-and-sync-database.md), [sync contract](sync-contract.md) |
| Postgres database | Postgres 17: main database, sync database, PowerSync storage | `packages/db/migrations` | [ADR-004](adr/004-database-and-multi-tenancy.md), [ADR-020](adr/020-sql-first-data-layer.md) |

Libraries that several containers run (domain schemas, questionnaire engine, sync contract, role policy, badge
decoder, design tokens) are components of one home container and name the others. The CRM connectors
(`packages/connector-sdk`, `connectors/hubspot`, `connectors/salesforce`,
[ADR-012](adr/012-connector-framework.md), [ADR-029](adr/029-crm-push-step-journal.md), [connectors.md](connectors.md)),
the card reading (`packages/llm-gateway`, `packages/extraction`, [ADR-008](adr/008-llm-provider-and-model-tiering.md),
[ADR-009](adr/009-eu-residency-for-llm-calls.md), [SPEC-08](spec/SPEC-08-ai-extraction-pipeline.md),
[SPEC-26](spec/SPEC-26-llm-gateway.md)), roles and permissions (`packages/policy`,
[ADR-024](adr/024-role-action-policy-table.md), [ADR-025](adr/025-auth-providers-and-core-sessions.md)) and the public
API and webhooks (`apps/api/src/v1`, `apps/api/src/webhooks`, [SPEC-17](spec/SPEC-17-public-rest-api.md),
[SPEC-18](spec/SPEC-18-outbound-webhooks.md), [public-api.md](public-api.md)) are components of the API server, and their
jobs run in the job worker. The extraction eval (`eval/`) and the CI belong to the development tooling, not to the
running system.

## A lead from the booth to the CRM

1. **Capture.** The phone stores the lead in its local SQLite database (SQLCipher, key in the platform keystore). A
   card photo is cropped on the phone and its text is read on the device, so the name shows at once, even offline.
2. **Upload.** The uploader sends changes as mutations to `POST /api/sync/mutations`, in batches, idempotent per
   mutation. Every field carries a hybrid logical clock, and the server merges per field (last writer wins, maps,
   append-only sets, a state machine for the status). A write never goes through PowerSync.
3. **Check.** For each mutation the API checks the session, the event scope and the role, and writes as the database
   role `leadfair_app`. Row-level security limits every query to the caller's workspace.
4. **Read back.** Triggers keep a projection of the device-visible columns current. It is replicated into a separate
   sync database that PowerSync reads, so the replication role can never decode the base tables. The phone gets
   changes through sync rules keyed by workspace, event and user.
5. **Extract.** The card image and the OCR text go to the LLM gateway. A fast model reads the card, and unsure cards
   go to a stronger model or to a person. Every model call goes through one gateway with a residency rule per
   workspace, a cost budget and recorded replays for tests.
6. **Push.** When a conversation is complete, a job matches the person against the CRM, creates or updates contact,
   company and activity, and records each step in a journal, so a retry never writes twice. Unsure matches wait in a
   review queue.

## Tenancy and security

- Every row carries `tenant_id`. The app role has no `BYPASSRLS`. Cross-tenant tests probe every route.
- Secrets that leadfair stores (CRM tokens, webhook secrets, second-factor seeds, signing keys) are sealed with per
  workspace keys derived from one master key ([ADR-031](adr/031-per-tenant-keys-and-sealed-secrets.md)).
- Outbound HTTP (CRM, badge providers, webhooks) goes through an egress guard that refuses private addresses and pins
  DNS ([ADR-030](adr/030-egress-guard.md)).
- The audit log is a hash chain that cannot be changed without detection ([ADR-026](adr/026-tamper-evident-audit-log.md)).
- Personal data is listed per table, and erasure covers every table and the sync database
  ([ADR-032](adr/032-pii-inventory-and-erasure.md)).

## Element view

[requirements/architecture.sdoc](requirements/architecture.sdoc) breaks the containers above down into components and
units ([web page](https://otherland223.github.io/leadfair/requirements/leadfair/docs/requirements/architecture.sdoc.html)).
Its introduction defines the four levels and the rule for shared code. Each element names the paths that implement it
and each unit the requirements it carries. Each interface names its provider, its consumers, the technology when another
container calls it, and the integration tests of each use. Generated diagrams show the system context, the container
view, a component view per container and the context of each component. A deployment view shows the self-hosting
stack, and cross-cutting views list the elements of one concern (offline sync, CRM integration, LLM use, jobs and
notifications, data, security and privacy). Sequence and state diagrams show the main flows (capture to CRM, consent and
double opt-in, erasure) and the state machines of the code. The architecture gate (`node tools/trace/arch.ts --gate`, run
in CI) keeps it in step with the code and the levels.

All decisions: [adr/README.md](adr/README.md). All specs: [spec/README.md](spec/README.md). Requirements and
user stories: [requirements](requirements) (also as [web pages](https://otherland223.github.io/leadfair/requirements/)).
