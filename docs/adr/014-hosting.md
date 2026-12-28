# ADR-014: Hosting

## Status

Proposed, not built

## Context

All data must stay in the EU. Some buyers ask about non-EU jurisdiction over the hosting provider.

## Decision

AWS in an EU region (Frankfurt) with a second EU region for disaster recovery. Containers on a managed container service, managed Postgres, S3, KMS and an EU mail service. Portable by construction: containers, Postgres, the S3 API and no proprietary data services in the domain path. An EU-operated cloud profile runs the same containers when a customer requires it.

Alternatives considered: an EU-operated cloud as primary, Hetzner, Azure.

## Consequences

- The portable design keeps a move to another EU provider possible.

## As built

Nothing is deployed. Everything runs with `docker-compose.yml` on a developer machine: Postgres, PowerSync, Zitadel, Mailpit and stripe-mock. The next step is a test environment on one EU virtual machine (for example at Hetzner) running the same compose stack with TLS, backups and monitoring. The `Dockerfile` builds one image for API and worker.

Self-hosting is supported by the same compose stack. A production self-hosting guide is not written yet.
