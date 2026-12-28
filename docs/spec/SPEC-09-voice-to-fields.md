# SPEC-09: Voice to fields

## Purpose

Map a dictated note to questionnaire answers and lead fields, and ask for missing required items in a hands-free mode.

## Interfaces

Planned: on-device speech recognition (ADR-010), then an LLM task with the questionnaire as the output schema.

## Data owned

Planned: transcript, language, audio reference with a short lifetime.

## Behaviour and rules

Planned: every answer carries an evidence quote from the transcript. Offline transcripts are mapped after sync.

## Requirements

REQ-F-027, REQ-F-028, REQ-NF-007

## Status

Not built. A voice memo whose transcript becomes a note entry is the planned first step.

## Code

None.
