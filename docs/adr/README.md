# Architecture decision records

Each file records one architecture decision: the context, what was decided, the consequences and, where the code differs from the original plan, what was actually built. The code is the source of truth. When an ADR and the code disagree, fix the ADR.

Component specifications are in [`../spec/`](../spec/README.md).

| ID | Title | Status |
|---|---|---|
| [ADR-001](001-languages-and-monorepo.md) | Languages and monorepo | Accepted, amended |
| [ADR-002](002-client-platform-expo.md) | Client platform: native mobile with Expo | Accepted, amended |
| [ADR-003](003-offline-first-sync-and-conflict-model.md) | Offline-first sync engine and conflict model | Accepted, amended |
| [ADR-004](004-database-and-multi-tenancy.md) | Primary database and multi-tenancy | Accepted, amended |
| [ADR-005](005-durable-workflow-engine.md) | Durable workflow engine | Accepted, amended |
| [ADR-006](006-event-bus-outbox.md) | Event bus | Accepted, amended |
| [ADR-007](007-card-ocr-on-device-first.md) | Card OCR: on-device first, LLM extraction second | Accepted, amended |
| [ADR-008](008-llm-provider-and-model-tiering.md) | LLM provider and model tiering | Accepted, amended |
| [ADR-009](009-eu-residency-for-llm-calls.md) | EU residency route for LLM calls | Accepted, amended |
| [ADR-010](010-speech-to-text.md) | Speech-to-text | Proposed, not built |
| [ADR-011](011-entity-resolution.md) | Entity resolution (dedupe) | Accepted, amended |
| [ADR-012](012-connector-framework.md) | Connector framework | Accepted, amended |
| [ADR-013](013-authentication-and-authorization.md) | Authentication, SSO, SCIM, authorization | Accepted, amended |
| [ADR-014](014-hosting.md) | Hosting | Proposed, not built |
| [ADR-015](015-infrastructure-as-code.md) | Infrastructure as code | Proposed, not built |
| [ADR-016](016-observability.md) | Observability | Accepted, amended |
| [ADR-017](017-metering-and-licensing.md) | Metering and licensing | Accepted, amended |
| [ADR-018](018-ci-cd-and-environments.md) | CI/CD and environments | Accepted, amended |
| [ADR-019](019-node-runs-typescript-directly.md) | Node runs TypeScript directly, no server build step | Accepted |
| [ADR-020](020-sql-first-data-layer.md) | SQL-first data layer: plain SQL migrations, no ORM | Accepted |
| [ADR-021](021-sync-projections-and-sync-database.md) | Sync read path through projections in a separate sync database | Accepted |
| [ADR-022](022-per-field-hlc-merge-rules.md) | Per-field HLC merge rules and the no-loss rule | Accepted |
| [ADR-023](023-versioned-sync-contract.md) | The device-visible schema is a versioned contract | Accepted |
| [ADR-024](024-role-action-policy-table.md) | Authorization as a typed role × action table | Accepted |
| [ADR-025](025-auth-providers-and-core-sessions.md) | Auth provider interface, memberships in Core, Core-issued phone sessions | Accepted |
| [ADR-026](026-tamper-evident-audit-log.md) | Tamper-evident audit log with a per-tenant hash chain | Accepted |
| [ADR-027](027-person-and-conversation.md) | Person is deduplicated, conversation is not | Accepted |
| [ADR-028](028-note-log.md) | Notes are a log of entries, not one text field | Accepted |
| [ADR-029](029-crm-push-step-journal.md) | CRM push: step journal, leases and complement-only writes | Accepted |
| [ADR-030](030-egress-guard.md) | All outbound HTTP to customer-supplied targets goes through one egress guard | Accepted |
| [ADR-031](031-per-tenant-keys-and-sealed-secrets.md) | Per-tenant keys and sealed secrets | Accepted |
| [ADR-032](032-pii-inventory-and-erasure.md) | Every table is classified for personal data, erasure keeps a tombstone | Accepted |
| [ADR-033](033-console-spa-served-by-the-api.md) | The console is a static SPA served by the API | Accepted |
| [ADR-034](034-booth-signals.md) | Booth signals: an outbox with pluggable delivery channels | Accepted |
| [ADR-035](035-single-design-token-source.md) | One design-token source for phone and console | Accepted |
| [ADR-036](036-api-parity-with-the-console.md) | Every console write is also a public API operation | Accepted |
| [ADR-037](037-record-replay-test-seams.md) | External services are tested through record and replay seams | Accepted |
| [ADR-038](038-single-api-process-limits.md) | One API process in v1: in-process limits, bounded pools, tenant fair share | Accepted |
| [ADR-039](039-requirements-traceability-gates.md) | Tests carry requirement and story ids, CI gates on them | Accepted |

## Statuses

- **Accepted**: decided and built as described.
- **Accepted, amended**: decided, but the code differs from the original text. The "As built" section describes the code.
- **Proposed, not built**: the intended direction. Nothing, or almost nothing, exists in the code yet.
- **Superseded by ADR-xxx**: replaced by a later decision. Kept for history.

## Adding an ADR

Take the next free number (one higher than the last file above), create `docs/adr/NNN-short-slug.md` and add a row to the table. The first line must be exactly `# ADR-NNN: Title`, because tooling reads the id from the file name and from that heading. Do not renumber or delete existing ADRs. When a decision changes, amend its "As built" section or write a new ADR and mark the old one "Superseded by ADR-xxx". If code or tests cite the new id, also add it to `requirements/ids.json` (ADR-039). Use this template (MADR style):

```markdown
# ADR-NNN: Title in a few words

## Status

Proposed, not built | Accepted | Accepted, amended | Superseded by ADR-xxx

## Context

What problem or force makes a decision necessary. Facts, not the solution.

## Decision

What we do. Name the alternatives that were considered and why they lost.

## Consequences

What becomes easier or harder. Follow-up work. Risks that remain.

## As built

Only when the code differs from the decision. Where the code lives and what it really does.
```
