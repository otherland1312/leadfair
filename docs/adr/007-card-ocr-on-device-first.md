# ADR-007: Card OCR: on-device first, LLM extraction second

## Status

Accepted, amended

## Context

Card OCR itself is a commodity. Speed at the booth matters (scan, then the next visitor), capture must work offline, and the cost per lead must stay small.

## Decision

Two stages.

1. On the device, the platform text recognition (ML Kit on Android, Apple Vision on iOS) gives raw text quickly. A local parser pre-fills fields offline.
2. On the server, an LLM turns the OCR text (and the image when needed) into structured fields with a strict JSON schema. The server result replaces the pre-fill unless the user edited a field. The user edit wins.

QR codes, vCard and MeCard payloads are parsed deterministically, without an LLM.

Alternatives considered: cloud OCR services, an image-only LLM call for every card, a self-trained model.

## Consequences

- Field quality depends on an evaluation set of labelled cards.
- The stored image follows the tenant's retention policy.

## As built

- On-device ML Kit OCR runs on Android (ADR-002). Its values are provisional: they are shown on the phone with a "not checked yet" mark and never enter the synced lead. The server's fields fill the lead. A value the user typed is never replaced. A differing server value becomes a suggestion the user can accept.
- The phone sends the OCR text first (`POST /api/extract`) and the cropped card image afterwards through the normal upload queue.
- Server fast path: Haiku 5.5 on OCR text plus image. A text-only route exists (`fastImage: "auto"`) but is off by default. Slow path: Sonnet 5.5 on the image when the fast result fails, the card is not legible, key fields are missing or weak, or the script is not Latin. See SPEC-08.
- A vCard QR skips the model only when there is no card photo.
- The stored image is the cropped card. At the CRM push it is moved into a column sealed with the workspace data key (ADR-031). Retention and erasure remove it.
- The evaluation set in `eval/` is synthetic (generated cards plus held-out sets). A set of real, consented cards does not exist yet.
