# SPEC-18: Outbound webhooks

## Purpose

Push domain events to customer endpoints.

## Interfaces

- `/v1/webhooks` (create, list, update, delete, verify), `/v1/webhooks/{webhookId}/deliveries`, `.../redeliver`, `/v1/webhooks/{webhookId}/rotate-secret`.
- Deliveries follow the Standard Webhooks specification (`webhook-id`, `webhook-timestamp`, HMAC-SHA256 `webhook-signature`).
- Event types include `lead.*` and `export.ready`.

## Data owned

`webhook_subscription`, `webhook_secret`, `webhook_delivery`, `webhook_attempt`, `outbox_event`.

## Behaviour and rules

- Fan-out in the writer's transaction (ADR-006). Delivery jobs run in their own runner pool (ADR-005).
- Payloads are thin: ids, states, version and the resource URL. Receivers fetch the lead through `/v1`. No contact data in the outbox or delivery log.
- A new or changed URL must echo a signed verification challenge before any event goes there.
- Targets go through the egress guard (ADR-030). Production allows ports 443 and 8443 only.
- Retries with backoff up to 24 hours, then dead letter. Auto-disable on 410 Gone or several dead letters in a row (audited).
- Retired secrets keep signing during an overlap window, at most three at a time.
- The delivery log keeps status code, error class and latency, never response bodies.
- Per workspace limits on attempts and parallel deliveries. A subscription created by an API key stops when the key loses its scopes or is revoked.
- Erasure removes a lead's outbox rows and deliveries.

## Requirements

REQ-F-081, REQ-F-117 (inbound signature verification), REQ-NF-074

## Status

Built for outbound webhooks. Inbound webhooks are not built. No admin e-mail on auto-disable.

## Code

`apps/api/src/webhooks/`, `apps/api/src/v1/webhooks.ts`, `packages/domain/src/webhooks.ts`, `tests/webhooks/`
