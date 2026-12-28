# SPEC-01: Mobile capture app

## Purpose

Booth and field capture on the phone: choose an event, scan cards and badges in quick succession, fill the lead form and questionnaire, record consent, keep a list of own conversations and a team view, add notes, and work fully offline.

## Interfaces

- PowerSync client with a local SQLite database (download path, buckets per ADR-021).
- `POST /api/sync/mutations` (upload path, through the PowerSync upload queue).
- `POST /api/extract` (OCR text first, then the card image through the upload queue).
- Auth routes for e-mail link, invite and join QR sign-in (SPEC-20), deep links `/i/`, `/j/`, `/l/`.
- Android share sheet and system picker for importing card photos.

## Data owned

The local replica of synced tables, the upload queue, local-only capture bookkeeping (`capture_meta`: provisional on-device values, suggestions, checks), encrypted card files until they are attached, and the HLC state.

## Behaviour and rules

- Camera first: with an active event the app opens on the camera. Card, code and desk modes. Auto-capture when a card is detected and held steady (SPEC-02).
- Every capture is a new conversation at once. A return visit is offered as a picker, never merged silently (ADR-027).
- On-device OCR values are provisional and never synced. Server values fill the lead. A value the user typed is never replaced, a differing server value becomes a suggestion (ADR-007).
- Upload of the card image is independent of the text request. Retries use exponential backoff.
- Data is never dropped because of business rules. Refused mutations stay on the phone as sync issues with Retry or Discard (ADR-022).
- The local database is encrypted (SQLCipher, key in the keystore). Remote wipe clears database and card files.
- Shared phones: each person's queued uploads go out with that person's session (ADR-025).
- Shared logic lives in the platform-free `@leadfair/capture-core`, tested with `node:test` on real SQLite.

## Requirements

REQ-F-020, REQ-F-024, REQ-F-026, REQ-F-031, REQ-F-032, REQ-F-033, REQ-F-035, REQ-F-037, REQ-F-039, REQ-F-113, REQ-F-116, REQ-F-120, REQ-F-121, REQ-F-123, REQ-F-124, REQ-F-127, REQ-F-128, REQ-F-129, REQ-NF-001, REQ-NF-021, REQ-NF-022, REQ-NF-023, REQ-NF-072

## Status

Partly built. Android is built and tested with Maestro flows on an emulator. iOS is not built. Encryption at rest and remote wipe are not verified on a physical device. NFC, voice notes, sketches and kiosk mode are not built.

## Code

`apps/mobile/app/`, `apps/mobile/src/`, `apps/mobile/modules/`, `apps/mobile/e2e/`, `packages/capture-core/`
