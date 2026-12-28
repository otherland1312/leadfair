# ADR-005: Durable workflow engine

## Status

Accepted, amended

## Context

CRM sync needs retries, rate limits and long backoff. Follow-up mail runs over days. Later, user-authored workflows and agent runs need long waits for human review and versioning of running workflows.

## Decision

The original decision was Temporal for durable workflows, with one interpreter workflow for user-authored graphs and human review as workflow signals.

It was amended before building: the first version uses graphile-worker on Postgres for CRM push, webhooks, the retention sweep and extraction backfill. Job handlers are idempotent and sit behind one `JobRunner` interface, so they can become Temporal activities later. Temporal arrives with the workflow engine (SPEC-14).

Alternatives considered: Restate, Inngest, DBOS, plain queues (BullMQ, pg-boss).

## Consequences

- No extra infrastructure for the first version.
- Long human-review pauses and workflow versioning are not available until a workflow engine is added.

## As built

- graphile-worker behind `JobRunner` in `packages/jobs`.
- The role `leadfair_jobs` owns the `graphile_worker` schema. The app role cannot read job tables, so it cannot see other tenants' payloads.
- The app enqueues inside its own transaction through one SECURITY DEFINER function, `graphile_worker.lc_add_job`. A rolled-back write never leaves a job behind, and no separate dispatcher is needed (ADR-006).
- Payloads hold ids only. The PII payload codec planned for Temporal is therefore not needed.
- Each lead has its own queue, so its jobs run one at a time.
- Webhook delivery runs in its own runner pool, so a slow receiver never delays the CRM push.
- Recurring jobs use graphile-worker cron items through the same runner. Missed runs are not backfilled. Per-tenant sweeps fan out through a narrow definer function that returns tenant ids only, so each sweep runs under its own tenant context and RLS.
- Temporal is not used.
