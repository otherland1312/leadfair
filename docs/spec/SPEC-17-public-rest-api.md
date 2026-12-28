# SPEC-17: Public REST API

## Purpose

A documented, versioned API that can do everything the console does (ADR-036).

## Interfaces

- `/v1/...`, OpenAPI 3.1 generated from the Zod schemas (`docs/api/openapi.json`, rendered at `docs/api/index.html`). Resources include events, leads, consent, exports, webhooks and the console operations.
- Authentication: API key (`lfk_`) or an OAuth 2.1 client-credentials token (`lfat_`) obtained with the key.
- `PATCH /v1/leads/{id}` requires `If-Match` (428 when missing, 412 when stale). Default policy `fill_empty`, `overwrite` on request. ETag = representation revision.
- `Idempotency-Key` on POST. Cursor pagination. `sort=updatedAt` is a change feed that never skips a late-committing transaction.
- Errors as `application/problem+json`. Rate limits per key and per tenant with `RateLimit-*` and `Retry-After` (ADR-038).

## Data owned

`api_key`, `api_idempotency`, `api_export`.

## Behaviour and rules

- Requests and responses are validated against the same schemas the documentation shows. A drift test compares the served document with the committed one.
- Consent is read-only through `/v1`. The signature image is never served, only whether one exists.
- No card images through `/v1`. Bodies are capped at 1 MB.
- Exports are asynchronous, sealed with the tenant key, served only to their requester (or owner and admin) and expire after 24 hours. Erasure deletes exports that hold the lead.
- Operations are retried on deadlock or serialization failure.

## Requirements

REQ-F-080, REQ-NF-043, REQ-NF-075

## Status

Built. Not built: filter expressions and field selection, generated SDKs.

## Code

`apps/api/src/v1/`, `packages/domain/src/api.ts`, `docs/api/`, `tests/contract/`
