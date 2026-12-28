# SPEC-06: Core domain API (tenants, events, teams, leads)

## Purpose

System of record and business rules for workspaces (tenants), members, events, conversations (leads), persons, hand-over, owners and routing.

## Interfaces

- REST under `/api` (console and phone) and `/v1` (public, SPEC-17). Main app: `apps/api/src/app.ts`.
- Shared Zod schemas in `packages/domain`.

## Data owned

`tenant`, `membership`, `app_user`, `event`, `lead` (conversation), `lead_sync`, `person` and its key, merge and suggestion tables, `note_entry`, routing rules, hand-over fields. Schema: `packages/db/migrations/`.

## Behaviour and rules

- Lead life cycle (`packages/sync-core/src/lead.ts`): `draft`, `captured`, `enriched`, `reviewed`, `synced`, `discarded`, `needs_review`. Devices may only move between a few states (complete, discard, restore). The server drives the rest. The CRM target state is separate (`lead_sync.status`: pending, review, error, paused, synced, csv_only).
- Person versus conversation: ADR-027. Notes: ADR-028.
- Owner routing runs in the database on every write path: key account, then postal code range with country, then country, event rules before workspace rules. A manual owner is never re-routed. A changed owner of a conversation already in the CRM is pushed again as a guarded correction.
- Hand-over changes the owner, records who handed over and when, and notifies the new owner (ADR-034).
- Every security- or data-relevant write is audited in the same transaction (ADR-026).
- RLS on every tenant table (ADR-004). A cross-tenant suite probes every route.

## Requirements

REQ-F-001, REQ-F-005, REQ-F-032, REQ-F-113, REQ-F-115, REQ-F-119, REQ-F-121, REQ-F-122, REQ-NF-013, REQ-NF-043

## Status

Built. Master events, official trade-fair catalogues and shifts are not built.

## Code

`apps/api/src/app.ts`, `apps/api/src/routing/`, `packages/domain/src/`, `packages/db/`, `tests/security/cross-tenant.int.test.ts`
