# SPEC-02: On-device capture pipeline

## Purpose

Turn a camera frame, QR code, badge code or imported photo into a capture draft with provisional fields, offline.

## Interfaces

- Native module `card-capture`: camera view with live quad detection, auto-capture, shutter, crop, OCR, barcode reading, import of shared or picked images, encrypted card store (`leadfaircard://<id>` references).
- `packages/capture-core` turns OCR lines into provisional fields (`ocr-fields.ts`) and runs the capture flow.
- Badge payloads are decoded by `packages/badge` (patterns configured per event) before a provider lookup (SPEC-13).

## Data owned

None on the server. On the phone: encrypted card crops and thumbnails until attached, and `capture_meta`.

## Behaviour and rules

- Quad detection: pure-Java core (downscale, gradient, line voting, quad scoring, least-squares refit), then a card gate that requires text-like content inside the quad. A capture tracker smooths the outline and triggers auto-capture after a stable hold.
- Perspective correction to a fixed card aspect, re-encoded without metadata, then ML Kit text recognition. A weak read is retried in other orientations.
- A second capture with nearly the same text within a short window is undone as a duplicate.
- Codes: vCard, MeCard and badge codes are read in the same analyser. vCard and MeCard are parsed without an LLM.
- Imports are untrusted: only content URIs of other apps, copied into private staging while the grant is valid, type sniffed, size capped, decoded downscaled, metadata dropped.
- The system document scanner is the "Adjust crop" fallback.

## Requirements

REQ-F-021, REQ-F-022, REQ-F-024, REQ-F-025, REQ-F-036, REQ-NF-004, REQ-NF-005, REQ-NF-006

## Status

Partly built. Android is built and measured on synthetic fixtures and an emulator. The iOS implementation exists but is not compiled. NFC is not built. Real card photos under hall light are not in the test set yet.

## Code

`apps/mobile/modules/card-capture/`, `apps/mobile/modules/capture-ui/`, `packages/capture-core/src/`, `packages/badge/src/`
