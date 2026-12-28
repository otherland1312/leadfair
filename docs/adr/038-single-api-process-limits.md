# ADR-038: One API process in v1: in-process limits, bounded pools, tenant fair share

## Status

Accepted

## Context

The first deployment is one API process and one worker on one Postgres. A shared rate-limit store (Redis or similar) would be one more component to run. But one tenant, one API key or one slow export must not starve everybody else, and Postgres connections are scarce.

## Decision

- Rate limits are token buckets in process: per device for sync uploads, per principal and per tenant for extraction, exports and `/v1`, with `RateLimit-*` and `Retry-After` headers.
- Database pools never wait forever. `Db` (`packages/db/src/db.ts`) bounds the wait for a connection and maps pool timeouts and "too many connections" to a 503 with `Retry-After`.
- Each tenant may hold at most a share of the pool (`PG_TENANT_MAX`). Beyond it the request queues briefly, then gets 429. Authentication lookups are gated per credential, so one key's flood queues on its own gate.
- Statement and idle-in-transaction timeouts are set per role. Lists and exports never read card images or OCR text.
- The connection budget of all processes is planned from one sum, not from `max_connections`. Tests reserve their connections through `tests/helpers/pg-budget.ts`.

## Consequences

- With more than one API process, every limit and gate is per process. A shared store (Postgres or Redis) is required before scaling out. A connection pooler (transaction mode) fits the per-transaction tenant setting.
- `GET /api/health` is liveness without the database. `GET /api/ready` uses its own one-connection pool.
