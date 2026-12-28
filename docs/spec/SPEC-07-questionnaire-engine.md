# SPEC-07: Questionnaire engine

## Purpose

Questionnaires per event with question types, conditional visibility, required and important questions, and a rule-based score, evaluated identically on phone, console and server.

## Interfaces

- `packages/questionnaire-engine`: evaluation of visibility and missing answers, `score()`, the rule model the console builder writes (`rules.ts`, `ruleProblems()`), and shared conformance cases (`conformance.ts`).
- `PUT /api/events/:id/questionnaire` stores the definition and refuses rules with problems (422).

## Data owned

The questionnaire definition on the event.

## Behaviour and rules

- Conditions point only to earlier questions. Removing a question others depend on asks what to do with them.
- Hidden answers are ignored for completeness, score, exports and follow-up.
- The same conformance cases run on the phone, in the console and through the server write path.

## Requirements

REQ-F-010, REQ-F-011, REQ-F-012, REQ-F-013, REQ-F-014, REQ-F-015, REQ-F-016

## Status

Partly built. Not built: Excel import, a master library, versioned questionnaires bound to answers, AI translation, signature, sketch, file and voice question types.

## Code

`packages/questionnaire-engine/src/`, `apps/mobile/src/questionnaire/`
