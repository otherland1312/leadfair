# ADR-010: Speech-to-text

## Status

Proposed, not built

## Context

Staff want to dictate notes at the booth and map them to questionnaire fields. Halls are noisy and often offline. Only the staff member's own dictation would be recorded.

## Decision

On-device speech recognition first (the operating system's on-device mode, with a bundled small model as a fallback for missing languages). The transcript, not the audio, syncs. An optional EU cloud speech service can re-transcribe when the tenant opts in. Audio is deleted after transcription by default.

Alternatives considered: cloud-only speech recognition (fails offline), a self-hosted GPU fleet.

## Consequences

- Quality varies by operating system. An evaluation set with several languages and hall noise is needed.

## As built

Not built. A voice or audio memo whose transcript becomes a note entry (ADR-028) is the planned replacement. How audio retention fits the deletion requirement (REQ-F-028) is open.
