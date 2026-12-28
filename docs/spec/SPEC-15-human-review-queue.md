# SPEC-15: Human review queue

## Purpose

One place for everything that needs a person: low-confidence fields, duplicate suggestions, CRM-side conflicts and CRM push errors.

## Interfaces

- `GET /api/review-items`, `POST /api/review-items/:id/decision`.
- `POST /api/leads/:id/review {approve | discard, contact?}` releases or discards a lead held after extraction.
- Console views: `/api/office/review/low-confidence`, `/api/office/review/same-person`, CRM-changed items, `/api/sync-errors`.
- `/api/console/counts` gives the navigation counts per role.

## Data owned

`review_item` (types such as `dedupe_local`, `dedupe_crm`, `crm_changed`), `person_suggestion`, the review hold state on the lead.

## Behaviour and rules

- A held lead does not go to the CRM until a decision.
- A field the booth confirms on the phone clears its review reason.
- Four-eyes: the creator of an item cannot decide it.
- Corrections from a review are stamped above every field clock (ADR-022).
- Decisions need `review.decide`. "Use the correction" on a CRM conflict needs `integration.manage`.

## Requirements

REQ-F-008 (approval), REQ-F-038, REQ-F-064, REQ-F-071, REQ-F-085, REQ-NF-061

## Status

Partly built. Not built: SLA ordering, batch approval of identical changes, agent proposals, MCP tools.

## Code

`apps/api/src/crm/routes.ts`, `apps/api/src/office/`, `apps/console/src/pages/`
