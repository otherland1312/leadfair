# ADR-036: Every console write is also a public API operation

## Status

Accepted

## Context

The product is meant to be usable by customers' own automation and agents, not only through the console. If the console can do something the public API cannot, integrations fall behind silently.

## Decision

- The public REST API under `/v1` is described by OpenAPI 3.1 generated from the same Zod schemas that validate requests and responses (`apps/api/src/v1/registry.ts`, `openapi.ts`). The generated document is committed as `docs/api/openapi.json` and a drift test compares it with what the server serves.
- Every console write call has a `/v1` operation that requires the same permission. Where no resource-style operation exists, `apps/api/src/v1/console.ts` exposes the console route as a `/v1` operation.
- A parity check (`apps/api/src/office/parity.ts`, inventory in `requirements/api-parity.json`) scans the console sources for every write call, maps each to its OpenAPI operation and compares the permissions. A non-literal call fails the check.

## Consequences

- A new console write needs its `/v1` operation and parity entry in the same change.
- Schemathesis runs against the OpenAPI document in CI.
- An MCP server (SPEC-19) can be generated from the same operations later.
