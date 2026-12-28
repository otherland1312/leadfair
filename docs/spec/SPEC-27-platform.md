# SPEC-27: Platform: infrastructure, observability, CI/CD, tenancy guardrails

## Purpose

Environments, deployment, observability, backups, secrets and the guardrails that keep tenants apart.

## Interfaces

- `docker-compose.yml` (Postgres, PowerSync, Zitadel, Mailpit, stripe-mock), `Dockerfile` (one image for API and worker), `infra/powersync/`.
- CI in `.github/workflows/` (ADR-018).
- Logs and optional OpenTelemetry in `apps/api/src/obs/` (ADR-016).

## Data owned

None beyond configuration.

## Behaviour and rules

- The cross-tenant suite probes every route with a foreign tenant and expects no data.
- RLS is forced on every tenant table (ADR-004). The trace and story gates keep requirements and tests connected (ADR-039).
- No secrets in the repository. CI generates database passwords per run.
- Health (`/api/health`) and readiness (`/api/ready`) endpoints.

## Requirements

REQ-NF-011, REQ-NF-012, REQ-NF-014, REQ-NF-042, REQ-NF-043, REQ-NF-044, REQ-NF-063, REQ-NF-070, REQ-NF-071, REQ-NF-073, REQ-NF-076

## Status

Partly built. Nothing is deployed. Not built: infrastructure as code (ADR-015), backups and restore drills, a key-management service, dependency and container scanning, signed images and SBOMs, metrics dashboards and alerts.

## Code

`docker-compose.yml`, `Dockerfile`, `infra/`, `.github/workflows/`, `apps/api/src/obs/`, `tests/security/`, `tests/load/`
