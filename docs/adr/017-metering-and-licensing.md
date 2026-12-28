# ADR-017: Metering and licensing

## Status

Accepted, amended (licensing applies to the hosted edition only)

## Context

Customers need licences that fit trade-fair work, such as per event or per device, rather than only named seats. Capture happens offline, so a licence check must never stop a booth from capturing.

## Decision

- An append-only usage ledger in Postgres (`usage_event`: tenant, meter, quantity, idempotency key, time).
- Entitlements are evaluated locally from a plan document. Offline capture is never blocked. Overage is reconciled after sync.
- Billing through Stripe. Stripe stays replaceable because the ledger is ours.

Alternatives considered: metering only in Stripe, open-source metering services.

## Consequences

- A change of licence model is a configuration change.
- The ledger is an auditable input to invoices.

## As built

- `usage_event` is the append-only ledger. Rollups are computed on read.
- The plan catalogue is configuration (`BILLING_CATALOGUE` or `BILLING_CATALOGUE_FILE`, schema in `apps/api/src/billing/plans.ts`), not a table. One `licence` row per purchase records kind (event pass, seat pool, device pool), limits and validity.
- Capture is never refused for a missing or expired licence. Every lead is stored and exportable. What waits is the CRM push: without a usable licence, a lead's push waits with a reason after a small free allowance per tenant. Buying a licence runs the CRM backfill.
- A seat pool is the one hard check: a capture session for a capturing role without a seat answers 402 `no_seat`. Uploads are never gated.
- Stripe is reached through a small fetch client with a pinned API version and idempotency keys. Webhooks are signature checked, idempotent per event id and order tolerant. A reconcile job repairs missed webhooks. The contract test is recorded against stripe-mock. A run against a Stripe test account has not been done. Export of usage to Stripe meters is not built.
- Two editions, chosen by `EDITION` (`apps/api/src/config/index.ts`). `selfhosted` (the default) has no licence, pass or seat gate and no billing API: the billing and seat-gate routes are not registered, the billing jobs do not run, and the console hides its billing pages. `hosted` turns on Stripe billing, event passes, seats and the CRM push gate (`tests/editions/editions.int.test.ts`).
- In the hosted edition, `LICENSE_ENFORCEMENT=off` turns the CRM push gate off outside production.
