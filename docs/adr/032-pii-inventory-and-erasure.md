# ADR-032: Every table is classified for personal data, erasure keeps a tombstone

## Status

Accepted

## Context

Visitor data spreads over many tables: leads, persons, notes, consent records, CRM journals, webhook outboxes, exports, sync projections, extraction records. A data-subject request (access or erasure) is only correct if it reaches all of them, including tables added later.

## Decision

- `apps/api/src/privacy/pii.ts` classifies every table in schemas `public` and `sync` as `subject`, `pseudonymous`, `staff` or `none`, and names the access-export section for every subject table.
- An integration test fails when a table exists that is not classified. It seeds one subject into every table, erases it and scans every row of every table (and the job queue, the sync database and the projections) for the subject's values.
- Erasure keeps a tombstone row for the lead (ids, event, status, timestamps, every personal value cleared, `erased_at` set), because append-only tables reference the id and the phones need the delete. A trigger drops every later write to an erased row. The sync path rejects such writes with the code `erased`.
- Erasure also removes CRM records leadfair created and no other live conversation shares, export files, webhook outbox rows and deliveries, note entries and extraction records. Records that existed in the CRM before are left alone and logged.
- A keyed suppression hash stops later mail to an erased address.

## Consequences

- Every new table needs a classification in the same change, or CI fails.
- Retention uses the same erasure path.
- Backups are outside this mechanism. An erasure journal replayed after a restore is not built.
