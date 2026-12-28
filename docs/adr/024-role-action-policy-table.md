# ADR-024: Authorization as a typed role × action table

## Status

Accepted

## Context

ADR-013 proposed Cedar-style policy-as-code. The actual rules are roles, actions and event scopes inside a tenant. RLS already enforces the tenant boundary underneath.

## Decision

- `packages/policy` holds the roles (`owner`, `admin`, `event_manager`, `booth_staff`, `expert`, `reviewer`, `viewer`, `integration`), the actions (for example `lead.capture`, `lead.read`, `integration.manage`, `privacy.manage`) and one table of grants. Actions can be event scoped and can require MFA.
- The module is pure and dependency free, so the API, the console and the phone share one definition.
- Helpers express repeated rules, for example `readsOwnLeadsOnly` (booth staff and experts read only conversations they captured, plus the team view).
- Least privilege: API keys get no actions on credentials, reviews, billing or privacy unless the table says so. Every new route names an action.
- The matrix test is written independently of the table.

## Consequences

- Adding an action means: add it to the table, decide each role, extend the matrix test.
- Attribute-based rules (for example for agent tools) may need a richer model later.
- `/v1` and console routes use the same actions (ADR-036).
