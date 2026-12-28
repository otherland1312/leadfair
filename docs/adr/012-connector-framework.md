# ADR-012: Connector framework

## Status

Accepted, amended

## Context

Much of the product's value is in how well leads land in the customer's CRM. The first targets are Salesforce, HubSpot and file export. More CRMs follow.

## Decision

A canonical model (person, organisation, lead, activity, note, consent) plus a connector SDK interface that every adapter implements (describe, search, upsert, attach, limits). Mappings are versioned per tenant with a dry-run preview. Each adapter passes a shared contract test suite against recorded HTTP fixtures. A fake in-memory connector supports tests.

Alternatives considered: unified-API vendors, embedded iPaaS.

## Consequences

- Mapping is self-serve.
- Every new CRM costs one adapter plus fixtures.

## As built

- `packages/connector-sdk` defines `CrmConnector` (describe, search, get, create, update, activities, optional batch and delete operations) with central token refresh, a retry policy that never repeats an ambiguous write, and token buckets per integration.
- Mappings are a typed transform pipeline (`packages/domain/src/crm.ts`: source path, transforms, field policy `fill_empty`, `overwrite` or `never`), not JSONata. The dry run is statically checkable (types, picklist values, required fields) and there is no expression language to sandbox.
- Pushes are exactly once through a step journal with leases, and writes to existing records are complement-only. See ADR-029.
- Adapters: `connectors/hubspot`, `connectors/salesforce`, plus a fake CRM for development. The contract suites run in replay mode against cassettes recorded from in-repo simulators (`connectors/*/src/simulator.ts`), written from the vendors' API references. Live sandbox runs (`pnpm contract:live`) have not been done.
- OAuth tokens are sealed in the integration row with the tenant data key (ADR-031).
- One active CRM integration per tenant.
- Not built: AI mapping suggestions, Dynamics and other CRMs, inbound change subscriptions.
