# SPEC-16: Audit log

## Purpose

Tamper-evident record of every security- and data-relevant action by users, API keys and the system.

## Interfaces

- `appendAudit` in `packages/db/src/audit.ts`, called in the same transaction as the change.
- `GET /api/audit` (filtered list) and `GET /api/audit/verify` (chain verification), both need `audit.read`.

## Data owned

`audit_log` (tenant, sequence, time, actor, action, entity, entity id, minimised diff, request id, run id, previous hash, hash) and `audit_head`.

## Behaviour and rules

- Append-only, enforced by a trigger.
- Per-tenant hash chain with a row-locked head. The verifier detects changed rows, gaps and a truncated tail (ADR-026).
- Diffs carry ids, counts and field names, not personal values.

## Requirements

REQ-F-032 (audit of hand-over), REQ-NF-050

## Status

Partly built. Not built: monthly partitions, daily checkpoints to write-once storage, export to a customer SIEM.

## Code

`packages/db/src/audit.ts`, `packages/db/src/canonical.ts`, `tests/security/audit.int.test.ts`
