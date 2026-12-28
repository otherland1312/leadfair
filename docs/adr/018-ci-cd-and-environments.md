# ADR-018: CI/CD and environments

## Status

Accepted, amended

## Decision

- GitHub Actions: affected builds with Turborepo, unit, contract and RLS tests, an LLM evaluation gate in replay mode, container build, deploy to a staging environment, preview environments per pull request.
- Mobile builds through EAS with a minimum app version enforced by the API.
- Database migrations follow expand and contract, with a manual approval for contract steps.

## Consequences

Every merge to the main branch would deploy to staging. Production is a manual promotion at first.

## As built

- The workflow in `.github/workflows/` runs: typecheck and build, the Expo bundle check (proves every import of the app resolves), unit tests, CRM connector chaos tests, the extraction evaluation in replay mode, the integration suite on a Postgres service (cross-tenant suite, audit, auth, sync), a live PowerSync test on a fresh instance, Schemathesis against `/v1`, console end-to-end tests with Playwright and axe, the trace gate and story gate (ADR-039), and the container image build.
- There is no emulator in CI. Device evidence is committed Maestro JUnit under `requirements/evidence/`.
- No deploy step (placeholder only), no preview environments, no EAS.
- Migrations are plain SQL files, forward only, following expand and contract by rule. See ADR-020.
