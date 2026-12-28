# ADR-020: SQL-first data layer: plain SQL migrations, no ORM

## Status

Accepted

## Context

Much of the data model's safety lives in Postgres features that ORMs and their migration tools model poorly: RLS policies, forced RLS, SECURITY DEFINER functions, triggers, publications and column grants. The original plan named Drizzle ORM and Drizzle Kit.

## Decision

- Migrations are plain SQL files in `packages/db/migrations/`, applied by a small forward-only runner (`packages/db/src/migrate.ts`). Each file runs in one transaction under an advisory lock. The runner rejects an edit to an applied file by checksum.
- Queries use `pg` with typed repository functions. No ORM.
- Invariants that must hold on every write path live in the database: tenant isolation (RLS), sync projections (ADR-021), person resolution (ADR-027), consent records, CRM push enqueueing, webhook fan-out, owner routing, erasure guards. The application can then add write paths (device sync, console, `/v1`, imports) without re-implementing them.
- Schema changes follow expand and contract.

## Consequences

- Reviewers must read SQL and TypeScript together. Trigger behaviour is covered by integration tests against a real Postgres.
- The schema starts from one squashed baseline, `0001_baseline.sql`. New migrations are new numbered files after it. An applied file is never edited.
- Query typing is manual. Revisit if this becomes a real cost.
