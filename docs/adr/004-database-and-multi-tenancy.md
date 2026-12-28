# ADR-004: Primary database and multi-tenancy

## Status

Accepted, amended

## Context

Multi-tenant B2B service. Buyers ask for evidence of tenant isolation. Load is spiky during trade fairs.

## Decision

PostgreSQL 17 with a shared schema:

- `tenant_id uuid not null` on every tenant table, first column of composite indexes.
- Row-Level Security on all tenant tables, `tenant_id = current_setting('app.tenant_id')::uuid`.
- The app connects as a non-owner role and RLS is forced. The tenant is set per transaction (`SET LOCAL`) from the verified credential.
- A dedicated database per tenant stays an option for customers who need it.

Alternatives considered: schema per tenant, database per tenant for everyone, DynamoDB.

## Consequences

- Isolation is enforced in the database, not only in the application. A cross-tenant test suite probes every route with a foreign tenant.
- Analytics must be tenant scoped.

## As built

- Postgres 17 in a container (`docker-compose.yml`). No managed database yet.
- Roles (created by `packages/db/src/bootstrap.ts`): `leadfair_owner` owns the schema, `leadfair_app` is the request role (NOBYPASSRLS), `leadfair_jobs` owns the job queue schema (ADR-005), `leadfair_sync_feed` and `leadfair_ps_source` serve the sync database (ADR-021), `leadfair_ps_storage` owns PowerSync's bucket storage.
- RLS is enabled and forced. Because forced RLS also binds the owner, the few tables read by pre-tenant lookups (users, memberships, tenants, API keys and the session tables) carry an extra policy for the owner only. These lookups run as narrow SECURITY DEFINER functions, and `Db.unscoped()` in `packages/db/src/db.ts` only allows an explicit list of them. A test asserts that no other non-isolation policy exists.
- No Postgres extensions are used. Phonetic and trigram matching are in TypeScript.
- `Db` bounds the wait for a pool connection, gives each tenant a fair share of the pool and answers 503 or 429 with `Retry-After` instead of hanging. See ADR-038.
- Postgres needs `wal_level=logical` for the sync feed.
