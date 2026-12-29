# SPEC-12: CRM connector framework and adapters

## Purpose

Push conversations, persons, organisations, notes and consent state into the customer's CRM exactly once, with a self-serve mapping. Provide CSV, XLSX and vCard exports.

## Interfaces

- `CrmConnector` in `packages/connector-sdk` (ADR-012). Adapters in `connectors/hubspot` and `connectors/salesforce`, a fake CRM for development.
- OAuth connect: the CRM redirects to the console, which posts `code` and `state` to `/api/integrations/oauth/complete`. `state` is single use, short-lived and bound to the user. PKCE where the CRM supports it.
- Mappings: versioned per integration, dry-run check and one-click fixes for picklist problems, activation refused while issues remain.
- `/api/sync-errors` (error queue with suggestions, edit and retry, apply to similar leads), `/api/leads/:id/crm` (CRM card with deep link and history), `/api/crm/incidents`.
- Exports: CSV, XLSX (own writer, strings never formulas), vCard 3.0, and asynchronous `/v1` exports.

## Data owned

`integration` (tokens sealed with the tenant key), `crm_mapping`, `crm_link` (step journal), `crm_written` (keyed hashes of values written), `crm_rate_limit`, `crm_health`, `crm_incident`, `crm_erasure`, `sync_latency`.

## Behaviour and rules

- Exactly-once pushes through the step journal and leases, complement-only writes to existing records, guarded corrections (ADR-029).
- One CRM contact per person, one activity per conversation (written once, later changes appended as one update note per new content), one CRM note per shared note entry, optional deal per person and intention (ADR-027, ADR-028).
- A conversation without a person is written to a matched account only, or stays `csv_only`.
- Owner: the routed owner is written as CRM owner when the CRM has a matching user.
- Rate limits: token buckets per tenant and integration in Postgres, paused by the CRM's own limit headers. A long wait reschedules the job without using an attempt and is excluded from the latency target.
- Outage: quiet retry, then one incident per workspace with paused leads, drained when the CRM answers again.
- The CRM push waits while a lead is held for review, discarded, waiting for a badge lookup or without a usable licence (ADR-017).
- Erasure deletes only records leadfair created and no other live conversation shares.
- Tokens never appear in URLs, errors or logs.

## Requirements

REQ-F-002, REQ-F-003, REQ-F-004, REQ-F-008, REQ-F-009, REQ-F-054, REQ-F-060, REQ-F-062, REQ-F-063, REQ-F-064, REQ-F-065, REQ-F-066, REQ-F-067, REQ-F-112, REQ-F-114, REQ-F-116, REQ-F-118, REQ-F-119, REQ-F-120, REQ-F-121, REQ-F-122, REQ-NF-003, REQ-NF-015

## Status

Built for HubSpot and Salesforce against recorded fixtures from in-repo simulators. Live sandbox runs have not been done. Not built: other CRMs, AI mapping suggestions, inbound changes from the CRM, daily quota counting.

## Code

`packages/connector-sdk/`, `connectors/hubspot/`, `connectors/salesforce/`, `apps/api/src/crm/`, `apps/api/src/export.ts`, `tests/crm/`
