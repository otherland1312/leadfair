# ADR-021: Sync read path through projections in a separate sync database

## Status

Accepted

## Context

PowerSync needs a replication role. A replication role can decode the whole write-ahead log of the database it connects to, whatever its grants say. PowerSync also reads whole tables (`SELECT *`) for its initial snapshot, so column grants alone break it. The base tables hold columns phones must never see (card images, OCR text, internals) and every tenant's data.

## Decision

- Triggers maintain device-visible projections in schema `sync` of the main database (`sync.lead_v`, `sync.event_v`, `sync.note_entry_v`, `sync.team_conversation_v`, `sync.consent_text_v`, `sync.help_request_v`). They hold only the columns the sync contract names (ADR-023), plus the bucket keys, and no tombstoned or soft-deleted rows. A tombstone deletes the projection row, which removes the row from the phones.
- The triggers run as SECURITY DEFINER under the owner. An update that touches no projected column writes nothing. One mapping function per table serves the trigger, the backfill and the consistency test. `sync.rebuild()` repairs the projections after a restore.
- The publication `sync_feed` replicates the projections by logical replication into a separate database `<db>_sync` (`packages/db/src/sync-db.ts`, `pnpm sync:setup`). The internal role `leadfair_sync_feed` holds the subscription.
- PowerSync connects as `leadfair_ps_source` (REPLICATION, NOBYPASSRLS) to the sync database only. Its slots can decode nothing but the projections.
- The API computes bucket parameters (tenant, events, managed events) from the same policy as the REST routes and signs the PowerSync token. The device never chooses its buckets. Rules: `infra/powersync/sync-rules.yaml`.

## Consequences

- Two databases and two replication slots to monitor. Alert on any slot that is neither the feed nor PowerSync's.
- Adding a synced column means: migration, `pnpm sync:setup` (additive changes reach the sync database), new sync rules, a contract version (ADR-023). A new NOT NULL column needs a default in the mirror.
- Residual risk: the PowerSync credential still reads every tenant's device-visible columns. The sync rules scope them. Restrict it by network and TLS in production.
- Erasure needs no extra step for phones: the tombstone removes the projection row and the feed removes it from the sync database.
- Tests: `tests/sync/sync-projection.int.test.ts`, `tests/sync/sync-role.int.test.ts`, and the live PowerSync tests (`pnpm test:powersync`), which start a fresh PowerSync instance per file.
