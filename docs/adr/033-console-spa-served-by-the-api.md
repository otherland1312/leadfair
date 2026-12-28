# ADR-033: The console is a static SPA served by the API

## Status

Accepted

## Context

The office console is behind a login, needs no search-engine indexing and should not add a second server to run and secure.

## Decision

`apps/console` is a React 19 + Vite single-page app built to static files. The API serves it under `/console` from the same origin, with a strict content security policy (`script-src 'self'`, `style-src 'self'`, `connect-src 'self'` plus the OIDC issuer). No server-side rendering. Styling comes only from the design-token CSS variables (ADR-035). Strings live in an EN/DE catalogue with a parity test.

## Consequences

- No CORS. Bearer tokens stay in memory.
- `pnpm start` builds the console and starts the API.
- A public marketing site or server rendering would need a separate decision.
