# ADR-022: Per-field HLC merge rules and the no-loss rule

## Status

Accepted

## Context

ADR-003 chose per-field last-writer-wins with hybrid logical clocks. Building it raised questions the ADR left open: where clocks live, what happens to a write that is refused, how server writes order against offline device edits, and how clock skew is handled.

## Decision

- HLC format: `<wall ms, 15 digits>.<counter, 6 digits>.<node id>`, so string order equals HLC order. The node id breaks ties deterministically (`packages/sync-core/src/hlc.ts`). The node id of a device mutation must equal the device id. `server` is reserved.
- Clocks live in a `field_hlc` jsonb column on the row (path to HLC), not in a separate table. One row lock and one write per mutation, and the clocks travel to the device with the row.
- Merge kinds per field (`packages/sync-core/src/merge.ts`): `lww`, `map_merge` (questionnaire answers, each key LWW), `set_add`, `create_only`, `state` (LWW plus a state machine guard), `server_only` (device patches dropped). Tombstones are an LWW field.
- No-loss rule: business rules never reject device data. A lead with missing required answers stays a draft. Only authentication, authorisation and schema violations reject. A losing or overwritten value is reported and kept in `conflict_log`. A refused mutation stays on the phone with its payload as a sync issue. A rejected create would make PowerSync drop the local row, which is data loss at the booth.
- One function, `applyBatchCore` in `packages/sync-core`, applies a batch for both the API and the chaos harness. Each mutation runs in a savepoint, so one bad mutation never fails the batch.
- Server writes have explicit clock rules. Extraction and provider fills are stamped just below the lead's capture time, so any typed value wins. Edits a person makes in the console, review corrections and error-queue fixes are stamped above every clock on the row, so a delayed upload of an older value cannot undo them. An authoritative re-extraction replaces a value it wrote itself with a stamp just above that field's clock.
- Clock skew: the device measures its offset against the server on every token fetch and upload and stamps with the corrected time. The server refuses HLCs too far in the future with a retryable `clock_skew`. The device then rebases and re-stamps once.

## Consequences

- Property-based and chaos tests (`tests/chaos/`) check convergence, idempotency and that no add-only item is lost.
- Two edits in the same millisecond with counter 0 are ordered by node id, which is random. Tests must not assume that "created first" means "smaller HLC".
