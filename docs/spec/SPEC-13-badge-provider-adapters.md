# SPEC-13: Badge-provider adapter layer

## Purpose

Resolve badge scans (QR or barcode) to visitor data, configured per event without code.

## Interfaces

- `BadgeProvider` in `packages/badge`: a generic decoder (admin-defined patterns), a generic HTTP lookup (URL template and field map) and a pretix adapter.
- `GET/PUT /api/events/:id/badge-setup`, `POST /api/events/:id/badge-setup/test`, `PUT /api/events/:id/badge-setup/pretix`.
- `POST /api/badge-scans/:id/resolve` re-queues a failed lookup.

## Data owned

`badge_source` (kind, camera default), `badge_provider_config` (secrets referenced from `tenant_secret`, ADR-031), `badge_scan`.

## Behaviour and rules

- Admin patterns are checked at save time against catastrophic backtracking and run with a time limit on a bounded prefix of the payload, in the job, never in the sync request.
- Lookups go through the egress guard (ADR-030). Provider answers are sanitised per field and only fill empty fields. A typed value wins.
- Transient failures are retried with growing delays for a limited time. The CRM push waits for a final state.
- The phone starts in the event's camera default (badge or card).
- Organiser exports (CSV or XLSX) can be imported to match and complement scanned badges, with an undo window.

## Requirements

REQ-F-022, REQ-F-023, REQ-NF-006

## Status

Partly built. The pretix adapter is verified against recorded fixtures only. Other providers are not built.

## Code

`packages/badge/src/`, `apps/api/src/badge-setup/`, `apps/api/src/sync/badge.ts`, `apps/api/src/import/`
