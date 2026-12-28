# ADR-026: Tamper-evident audit log with a per-tenant hash chain

## Status

Accepted

## Context

Security and data-protection actions (hand-over, erasure, role changes, CRM writes, overrides) must be provable later, also against an operator with database access. SPEC-16 asks for a tamper-evident log.

## Decision

- `audit_log` is append-only. A trigger blocks UPDATE and DELETE.
- Each tenant has one hash chain: `hash_n = sha256(prev_hash || "\n" || canonical(row_n without hash))`, starting from a genesis value. The chain head (sequence, hash) lives in `audit_head` and is row-locked while appending, so appends of one tenant serialise and the chain has no forks (`packages/db/src/audit.ts`).
- The verifier recomputes every hash and also detects deleted rows (sequence gaps) and a truncated tail (head mismatch). `GET /api/audit/verify` runs it for a tenant.
- Audit entries are written in the same transaction as the change and carry no personal values beyond ids and counts.
- Erasure writes an audit entry with counts only.

## Consequences

- Appends of one tenant serialise on the head row.
- The log is kept by design and is not touched by retention.
- Not built: monthly partitions and daily checkpoints of the head to write-once storage. Without external checkpoints an attacker who can rewrite the whole chain and head is not detected.
