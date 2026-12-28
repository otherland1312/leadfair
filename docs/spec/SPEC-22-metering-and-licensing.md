# SPEC-22: Metering and licensing

## Purpose

Usage ledger, licences, entitlements and billing through Stripe, without ever blocking capture (ADR-017). Licensing and billing exist only in the hosted edition (`EDITION=hosted`). The self-hosted edition (`EDITION=selfhosted`, the default) has no licence, pass or seat gate and no billing API.

## Interfaces

- `/api/billing` (overview), `/api/billing/catalogue`, `/api/billing/usage`, `/api/billing/checkout`, `/api/billing/portal`, `/api/billing/invoices`, `/api/billing/licences/:id/reconcile`, seat assignment and move routes, `/api/billing/webhook` (Stripe).
- `crmLicenceGate` in the job runner decides whether a lead's CRM push may run.

## Data owned

`usage_event` (append-only), `licence`, licence payments, seats and seat blocks, `stripe_event`, billing alerts. The plan catalogue is configuration (`apps/api/src/billing/plans.ts`).

## Behaviour and rules

- Capture is never refused. A lead without a usable licence waits for the CRM push, after a small free allowance per tenant.
- An event pass covers a bounded number of days of one event. Once a pass is bought, the event's dates and time zone are locked, with an audited override for owners and admins.
- Under a seat pool, a capturing role needs a seat for a capture session (402 `no_seat`). Uploads are never gated.
- Stripe: idempotency keys, signature-checked and idempotent webhooks, order tolerance, amount checks, a reconcile job for missed webhooks, automatic refund of a duplicate pass, dispute handling.
- `LICENSE_ENFORCEMENT=off` disables the gate outside production (hosted edition).
- Self-hosted edition: the billing and seat-gate routes are not registered (the billing operations answer 404 and are not listed in `/v1`), the billing jobs do not run, and the console hides billing. `tests/editions/editions.int.test.ts` checks both editions.

## Requirements

REQ-F-090, REQ-F-091, REQ-F-092, REQ-F-093, REQ-F-094, REQ-F-095, REQ-F-096, REQ-NF-031

## Status

Partly built. Tested against stripe-mock. Not built: usage export to Stripe meters, device licences with alias login, plan overrides, a run against a Stripe test account.

## Code

`apps/api/src/billing/`, `apps/api/src/config/` (edition)
