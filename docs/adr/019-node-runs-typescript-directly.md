# ADR-019: Node runs TypeScript directly, no server build step

## Status

Accepted

## Context

A build step for the server adds configuration, source maps, a `dist/` folder that can drift from the sources, and one more thing that differs between development, CI and the container image.

## Decision

The API and the worker run their TypeScript sources directly with Node's built-in type stripping (Node 26). `tsc` is used only to typecheck (`pnpm typecheck`). Server code uses only syntax that type stripping supports (no enums, no namespaces, no parameter properties) and imports with explicit `.ts` extensions.

## Consequences

- The container image runs the same files as development (`node apps/api/src/server.ts`, `node apps/api/src/worker.ts`).
- Tests run with `node --test` on the sources, no test transpiler.
- Type errors do not stop a run. CI runs the typecheck as a separate job.
- The console (Vite) and the mobile app (Metro) still have their own bundlers, because browsers and React Native need them.
