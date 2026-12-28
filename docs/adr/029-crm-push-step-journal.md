# ADR-029: CRM push: step journal, leases and complement-only writes

## Status

Accepted

## Context

A CRM push makes several HTTP calls (search, create or update person, organisation, activity, notes). Responses get lost, workers crash, and the same person can arrive from two conversations at once. The CRM belongs to the customer. Its users edit records between our pushes. Without a workflow engine (ADR-005) we still need exactly-once effects.

## Decision

- A step journal (`crm_link`) records every step: begun before the CRM call, committed after it. Steps carry an owner and a lease, so one report, person or organisation is never pushed twice at once. A takeover only happens after the lease expired, and the lease is longer than the HTTP timeout.
- The external id written to the CRM is our local contact or organisation id. A create whose response was lost is found again by that id before any new create. Creates are plain inserts, so the CRM's unique field rejects a second create.
- Where the CRM's search is eventually consistent, the push waits until the begun step is old enough before it decides to create again.
- Writes to an existing record are complement-only: empty fields are filled, nothing the CRM holds is overwritten. Records the push created get later corrections.
- A correction is a guarded overwrite: written only while the CRM still holds the value this conversation wrote (a keyed hash per field in `crm_written`). Otherwise a `crm_changed` review item lets the CRM admin decide.
- A CRM outage (5xx, network, revoked token) pauses pushes quietly and opens one incident per workspace. A probe closes it and drains the paused leads.
- After the CRM call, the push compares the lead version and pushes again if it changed meanwhile.

## Consequences

- Chaos tests run thousands of pushes with lost responses against the simulators and assert zero duplicates (`pnpm test:chaos`, `tests/chaos/crm-idempotency.int.test.ts`).
- The token refresh is the one place a transaction stays open across an HTTP call (one refresh per integration).
- Code: `packages/connector-sdk/src/sync.ts`, `apps/api/src/crm/writemodel.ts`, `apps/api/src/crm/`.
