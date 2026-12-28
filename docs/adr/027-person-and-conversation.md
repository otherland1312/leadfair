# ADR-027: Person is deduplicated, conversation is not

## Status

Accepted

## Context

A visitor often comes to the stand more than once, or talks to two colleagues. The first lead model had one record per capture. Merging captures loses who talked to whom, when, and about what. Not merging them sends duplicate people to the CRM.

## Decision

- A conversation (the `lead` row) is one capture: who captured it, when, rating, type, answers, consent, notes. Conversations are never merged.
- A person is the deduplicated visitor behind conversations. Database triggers resolve the person on every write path from exact keys: a personal e-mail address (role mailboxes such as `info@` never key) and a badge id per event. A key links only when the names are compatible. An address seen with two incompatible names is blocked as a key. Unclear cases create their own person plus a `person_suggestion` for review.
- Person merges are recorded (`person_merge`). When the conversation that bridged two persons changes its keys or leaves, re-resolution splits them again.
- A "same capture" (a second scan of the same visitor on the same phone by the same login within a short window, clearly the same visitor) is attached to the first conversation instead of creating a second one. It never copies consent.
- In the CRM: one contact per person, one activity per conversation. The scored CRM-side entity resolution (ADR-011) works on the person level.
- A conversation without a person (typed in, no name, e-mail or phone) never creates a CRM contact. It is written to a matched account only, or stays CSV-only.

## Consequences

- Person resolution lives in SQL triggers so every path (phone sync, console, `/v1`, organiser import) follows the same rules (ADR-020).
- The phone shares the name-compatibility rule with the server for its return-visit hints.
- Concurrent merges in two transactions can deadlock. The mutation is then rejected and kept on the phone.
