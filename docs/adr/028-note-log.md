# ADR-028: Notes are a log of entries, not one text field

## Status

Accepted

## Context

The first model had one `notes` string per lead, merged last-writer-wins. Two colleagues adding notes offline then lose one note. Colleagues also need to add notes to a conversation they did not capture, and the CRM needs to show who wrote what and when.

## Decision

- `note_entry` is its own synced entity: one row per note with author, time, body, HLC, visibility (`team` or `owner`) and mentions.
- Adding a note never conflicts with another note. An entry can be edited by its author (field LWW) or deleted (tombstone). Entries are never merged into one text.
- The old `lead.notes` value is kept as one legacy entry with owner-only visibility. Legacy owner-only entries are not sent to the CRM.
- Each shared entry becomes one CRM note. An edit rewrites that note and a delete removes it. A CRM-side deletion wins.
- Team members can append to a colleague's conversation through the team view. The device never sends the author. The server sets it from the session.

## Consequences

- Notes travel through the same upload queue as leads, so the device order across leads and notes holds.
- The note log appears in exports, the Art. 15 access export and erasure.
