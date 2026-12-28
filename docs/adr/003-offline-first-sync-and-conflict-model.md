# ADR-003: Offline-first sync engine and conflict model

## Status

Accepted, amended

## Context

Capture must work without a network for hours. Trade-hall Wi-Fi failing is the normal case. Leads are mostly written by one person, the capturer. The console and background jobs edit the same records later (extraction, review, CRM ids).

## Decision

- PowerSync for the read path: Postgres to SQLite partial replication through sync rules with buckets per tenant, event and user.
- The write path goes through our own API (upload queue, then `POST /sync/mutations`), so the server validates and authorises every write.
- Conflict model: per-field last-writer-wins with a hybrid logical clock (HLC) stamped on the device. Exceptions: questionnaire answers merge per answer key, add-only sets, a server state machine for `status`, tombstones with an HLC for deletes.
- Ids are client-generated UUIDv7, so creates never conflict.

Alternatives considered: ElectricSQL (read path only, less mature React Native story), Replicache or Zero (proprietary or young), CRDT libraries (document model, hard server validation), custom sync (high risk).

## Consequences

- One extra service that needs Postgres logical replication.
- Sync rules must not show more than RLS allows. A test checks this.
- The write path is ours, which limits vendor risk.

## As built

- PowerSync service 1.29 is self-hosted (`docker-compose.yml`, `infra/powersync/`). It uses the classic Sync Rules format. Sync Streams are not adopted yet because the switch changes value formatting in the client database, needs a full re-sync of every device and cannot be verified without devices.
- PowerSync does not read base tables. It reads trigger-maintained projections in a separate sync database. See ADR-021.
- The merge rules, the no-loss rule and clock skew handling are in ADR-022.
- Notes are an append-only `note_entry` entity, not an add-only set inside the lead. See ADR-028.
- Person and conversation follow ADR-027.
- The device-visible schema is a versioned contract, `docs/sync-contract.md`. See ADR-023.
- Upload route: `POST /api/sync/mutations`. Card images travel inside mutations as data URLs because object storage for media does not exist yet.
