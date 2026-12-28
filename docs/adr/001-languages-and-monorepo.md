# ADR-001: Languages and monorepo

## Status

Accepted, amended

## Context

The product has a mobile app, a web console, an API, background jobs and AI extraction. A small team must build and run all of it, and new contributors must find their way quickly.

## Decision

- TypeScript for mobile, web, API and background work.
- Python was planned only for an AI worker (extraction, evals, enrichment).
- One pnpm + Turborepo monorepo with shared packages. `domain` holds the Zod schemas that are the single source for the API contract, the sync schema and future MCP tool schemas.

Alternatives considered: a Rust API (faster, slower to iterate), all-Python (no code sharing with the clients), native Kotlin and Swift apps (two client codebases).

## Consequences

- One language covers almost all code, and one schema source is shared everywhere.
- Rust stays an option for measured hot spots only.

## As built

- Everything is TypeScript. There is no Python AI worker. Extraction runs in TypeScript behind the `LLMClient` interface of `packages/llm-gateway`. The gateway interface (task, prompt version, model, inputs, schema) stays language neutral and the replay fixtures are plain JSON.
- The API uses Hono instead of Fastify. Hono uses web-standard Request and Response, and `app.request()` runs requests in process for tests.
- The database layer is plain SQL with `pg`, not Drizzle. See ADR-020.
- Node runs the TypeScript sources directly. See ADR-019.
- Workspace layout: `apps/` (api, console, mobile), `packages/` (shared libraries), `connectors/` (CRM adapters), `eval/`, `tests/`, `tools/`.
