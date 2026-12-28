# SPEC-08: AI extraction pipeline (card to fields)

## Purpose

Authoritative structured extraction from card OCR text and card images, with validation and per-field confidence.

## Interfaces

- `POST /api/extract {ocrText, locale, leadId, image?}`: synchronous fast path with a short deadline. Answers `202 {status: "queued"}` on timeout, rate limit, provider overload or when the per-process admission gate is full.
- Backfill job (graphile-worker): extracts queued cards without the deadline, with retries.
- `GET /api/leads/:id/extraction`: per-field confidence and provenance.

## Data owned

`extraction_run`: per-field confidence, source, issues, provenance (model, route, region, prompt version), timings, tokens and cost. No field values and no evidence text (values live on the lead only). Hashes are keyed per tenant.

## Behaviour and rules

- Route: Haiku 5.5 on OCR text plus image. Escalate to Sonnet 5.5 on the image when the fast result fails, the card is not legible, key fields are missing or below the confidence threshold, or the script is not Latin (ADR-007, ADR-008).
- Strict JSON schema: per field value, confidence and evidence. An evidence string must occur in the OCR text, otherwise the field is marked inferred.
- Validation: phone numbers to E.164, e-mail syntax, legal-form normalisation, cross-field checks.
- Merge onto the lead through the field clocks (ADR-022): empty, unclocked fields are filled. A field a person wrote is kept.
- Review hold: a flagged extraction (injection suspected, not legible, no contact data, low-confidence fields) puts the lead into `needs_review` before the first CRM push. One backfill extraction per lead.
- Untrusted card text is passed as data, never merged into the system prompt. An injection flag is part of the schema.
- Budget: a per-tenant monthly LLM budget is checked before every call.

## Requirements

REQ-F-021, REQ-F-030, REQ-F-036, REQ-NF-004, REQ-NF-005, REQ-NF-060, REQ-NF-065

## Status

Built, not run live on the EU route. The MX check exists but is off. Light enrichment (website from e-mail domain, register lookup, e-mail pattern guess) is not built. The evaluation set is synthetic.

## Code

`packages/extraction/`, `packages/llm-gateway/`, `eval/`, `tests/capture/`
