# ADR-023: The device-visible schema is a versioned contract

## Status

Accepted

## Context

Phones stay offline for days and are updated later than the server. Several parts of the code change the tables, columns, buckets and upload entities that phones see. Without one owner of that shape, a server change silently breaks phones in the field.

## Decision

- `docs/sync-contract.md` is the single description of the device-visible schema: tables and columns per bucket, upload entities and paths, merge kinds, refusal codes and their meaning on the phone.
- `SYNC_CONTRACT_VERSION` in `packages/sync-core/src/contract.ts` names the version. Every change of a published shape gets a new version and an entry in the change list.
- Changes are additive. A new column is nullable on the phone, and null means "server older than this version" with a documented default.
- Roll-out order: migrate, `pnpm sync:setup`, then the new sync rules. PowerSync snapshots and devices re-sync once.

## Consequences

- One version per published shape. Two changes that were built in parallel get distinct versions when they are combined.
- The server must accept uploads from older app versions. Unknown fields are stripped, not refused.
- Upgrade tests (old app against new server) do not exist yet.
