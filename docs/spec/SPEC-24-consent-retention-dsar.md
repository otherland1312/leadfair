# SPEC-24: Consent, retention and data-subject rights

## Purpose

Record consent with evidence per purpose, publish versioned notice texts, apply retention, and answer access and erasure requests across the database, the phones and the CRM.

## Interfaces

- `/api/consent-texts`, `/api/consent-notices` (publish versioned texts per purpose and language, synced to phones).
- `/api/privacy/retention` (GET, PUT), `/api/privacy/retention/run`.
- `/api/privacy/subjects/search`, `/api/privacy/dsar` (access export or erasure), `/api/privacy/crm-erasures`.
- `/api/privacy/analytics-setting` (per-person statistics switch) and a public works-council description page.

## Data owned

`consent_notice`, `consent_record` (per lead and purpose), `consent_history` (append-only), `retention_policy`, `dsar_request`, `suppression`, `crm_erasure`.

## Behaviour and rules

- The phone sends per-purpose evidence: given or refused, method (spoken, visitor screen, checkbox), text version and language, time. A trigger writes the records in the device's own transaction. The recorder is the authenticated uploader, never a name from the device.
- A "no" and a "shown without answer" are recorded as history.
- Retention runs daily per tenant under RLS. Leads still on their way to the CRM are held. Shortening a policy takes effect after a delay. Minimums protect against accidental mass deletion.
- Erasure: ADR-032. CRM records are deleted only when LeadFair created them and no other live conversation shares them.
- Access export lists every subject table's data per section, including consent evidence, mails, notes, CRM links and webhook recipients.
- Per-person staff statistics are off by default.

## Requirements

REQ-F-028 (audio deletion), REQ-F-100, REQ-F-101, REQ-F-102, REQ-F-103, REQ-F-104, REQ-F-129, REQ-NF-040, REQ-NF-062

## Status

Built. Default notice texts in code are drafts that each workspace must replace with its own published texts. An erasure journal that is replayed after a backup restore is not built.

## Code

`apps/api/src/privacy/`, `apps/api/src/mail/doi.ts`, `apps/mobile/src/consent/`, `tests/privacy/erasure.int.test.ts`
