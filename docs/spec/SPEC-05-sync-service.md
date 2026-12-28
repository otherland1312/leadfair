# SPEC-05: Sync service and conflict resolution

## Purpose

Replicate the authorised subset of data to phones, accept and validate device mutations, resolve conflicts, and keep what phones see inside what RLS allows.

## Interfaces

- PowerSync service (self-hosted) streaming buckets from the sync database (ADR-021). Rules: `infra/powersync/sync-rules.yaml`. Buckets include `event_config`, `own_leads`, `event_leads`, `team_view`, `team_notes`, `event_notes`, `own_notes`, `team_help`, `consent_texts`.
- `GET /api/sync/token`: signed PowerSync token with bucket parameters computed from policy, plus the server time for skew measurement.
- `POST /api/sync/mutations`: batch of mutations `{entity, id, patches[{path, value, hlc, base}]}`, idempotent per mutation id. Answer: applied and rejected lists with codes.
- `POST /api/sync/person-lookup` and team routes for the return-visit and team features.
- The device-visible schema: `docs/sync-contract.md` (ADR-023).

## Data owned

`field_hlc` per row, `conflict_log`, device registrations, the `sync.*` projections and the sync database.

## Behaviour and rules

- Merge per field by HLC with the merge kinds and the no-loss rule of ADR-022. One batch function serves the API and the chaos harness.
- Per mutation: schema check, idempotency, HLC node equals device id, clock-skew check, then lock, authorise, merge and persist inside a savepoint.
- Refusal codes are documented in the contract. Retryable refusals (`clock_skew`, scope changes) are not final.
- Upload rate limit per device with 429 and `Retry-After`.
- The server answers an upload once the projection change has reached the sync database, so the phone does not briefly lose a row it just uploaded.
- A test checks that the sync rules never send more than RLS allows, for a matrix of roles and events.

## Requirements

REQ-F-035, REQ-F-036, REQ-F-037, REQ-F-038, REQ-F-039, REQ-F-118, REQ-F-119, REQ-F-124, REQ-F-130, REQ-NF-001, REQ-NF-002, REQ-NF-012, REQ-NF-043, REQ-NF-046, REQ-NF-047

## Status

Built. Sync Rules are not migrated to PowerSync Sync Streams. Upgrade tests (old app, new server) do not exist.

## Code

`packages/sync-core/`, `apps/api/src/sync/`, `packages/db/src/sync-db.ts`, `infra/powersync/`, `tests/sync/`, `tests/powersync/`, `tests/chaos/sync-chaos.test.ts`
