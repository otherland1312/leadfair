# SPEC-10: Enrichment and lead scoring

## Purpose

A lead score with a rationale, and company and contact enrichment from public sources.

## Interfaces

- Rule score: `score()` in `packages/questionnaire-engine`, the same function on phone and server.
- A manual rating per conversation with a scale configured per event (for example hot, warm, cold).

## Data owned

Score rules on the questionnaire, the rating setting on the event, score override on the lead.

## Behaviour and rules

- The rule score sums points of matching answers, clamped to 0..100. A human override wins and keeps the computed value.
- The rating scale has 2 to 5 levels per event and maps each level to a CRM value.

## Requirements

REQ-F-030, REQ-F-040, REQ-F-041, REQ-F-042 (trigger), REQ-F-043, REQ-F-044, REQ-F-088, REQ-NF-060, REQ-NF-064

## Status

Partly built. Rule score, override and per-event rating are built. Not built: AI rubric scoring, agentic enrichment, register and imprint lookups, versioned score rules.

## Code

`packages/questionnaire-engine/src/index.ts`, `apps/api/src/rating.ts`
