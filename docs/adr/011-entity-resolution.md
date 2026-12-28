# ADR-011: Entity resolution (dedupe)

## Status

Accepted, amended

## Context

Duplicates arise within an event, across events and against the CRM.

## Decision

A deterministic plus probabilistic pipeline (SPEC-11): normalisation, blocking (e-mail, domain, phonetic name keys, company trigram), a Fellegi-Sunter style weighted score with three bands (auto-link, review, new), and an LLM tie-break only in the review band. The system never merges records inside a CRM by itself. It only links or creates.

Alternatives considered: an LLM-only judge, the CRMs' own duplicate rules only, a batch-oriented library.

## Consequences

- Scores are explainable per field.
- A labelled pair set is needed to tune weights and thresholds.

## As built

Two layers:

1. Booth-side person dedupe on exact keys (a personal e-mail address, a badge id per event) with name-compatibility checks, recorded and reversible merges, and suggestions for unclear cases. It runs in SQL triggers. See ADR-027.
2. CRM-side scored entity resolution in `packages/connector-sdk/src/er.ts`: Kölner Phonetik and the original Metaphone (not Double Metaphone), Jaro-Winkler, trigram, Fellegi-Sunter style weights, bands 0.92 and 0.70 (per tenant in `tenant.settings`). Auto-link also needs an identity anchor: a personal e-mail, a matching phone, or name plus organisation. Role mailboxes such as `info@` are no anchor. Any clear name disagreement vetoes auto-link. Legal forms are compared, so "Müller GmbH" and "Müller AG" are similar but not equal.

There is no embedding-based blocking and no LLM tie-break. The review band goes to people. Weights and thresholds are placeholders measured on a synthetic labelled set only.
