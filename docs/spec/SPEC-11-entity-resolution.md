# SPEC-11: Entity resolution and dedupe

## Purpose

Find duplicates within a workspace and against the CRM before a push, then link, suggest or create.

## Interfaces

- Booth side: SQL person resolution on every write (ADR-027), `person_suggestion` items for review.
- CRM side: `resolve` and scoring in `packages/connector-sdk/src/er.ts`, fed by `connector.search` (e-mail, then name and company).
- Review decisions through `/api/review-items/:id/decision` and the console's "Same person?" tab.

## Data owned

`person`, `person_key`, `person_key_block`, `person_merge`, `person_suggestion`, `contact`, `organization`, `lead_entity`, `match_key`, `match_decision`.

## Behaviour and rules

- Normalise: lower case, diacritics, legal forms, phone numbers to E.164, role mailboxes excluded as keys.
- Score: Kölner Phonetik and Metaphone keys, Jaro-Winkler, trigram, weighted per field. Bands per tenant (defaults 0.92 auto-link, 0.70 review).
- Auto-link needs an identity anchor. A clear name disagreement vetoes it. A bare organisation name is no anchor.
- Human decisions carry the contact hash they were made on and lapse when the contact changes.
- Merges are local only and audited. The CRM is never merged.
- Organiser imports use the same person keys and name rule.

## Requirements

REQ-F-061, REQ-F-112 (dedupe on import), REQ-F-119, REQ-F-125

## Status

Built. Weights and thresholds are placeholders measured on a synthetic labelled set. No embedding blocking, no LLM tie-break.

## Code

`packages/connector-sdk/src/er.ts`, `apps/api/src/crm/entities.ts`, `apps/api/src/office/same-person.ts`, `packages/db/migrations/`
