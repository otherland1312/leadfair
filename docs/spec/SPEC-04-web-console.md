# SPEC-04: Web console (dashboard)

## Purpose

The office side: event setup, live lead grid and lead page, review queues, CRM mapping and error queue, owners and routing rules, exports, webhooks, privacy settings, billing, team and devices.

## Interfaces

- The Core REST API under `/api` with the console session, and `/v1` for webhooks and inline edits.
- Served as static files by the API under `/console` (ADR-033).

## Data owned

None. All state is on the server.

## Behaviour and rules

- Setup wizard with a checklist computed from real data (dates, questions, badge source, CRM mapping or skip, invited staff, test lead).
- Leads grid with server-side filtering, sorting and paging. After an event ends the grid opens on the top-rated leads.
- Inline edits go through `PATCH /v1/leads/{id}` with `If-Match`. A 412 re-reads and re-sends only fields nobody else changed.
- Review tabs: low-confidence fields, same person, CRM changed (SPEC-15). CRM errors grouped by cause with suggested values (SPEC-12).
- Delete preview shows per conversation what happens in the CRM.
- Booth roles see "The console is for the office" and nothing else. Every route also checks the action on the server (ADR-024).
- Strings in EN and DE with a parity test. Styling from design tokens only (ADR-035).

## Requirements

REQ-F-006, REQ-F-007, REQ-F-020 (web capture, online only), REQ-F-066 (UI), REQ-F-070, REQ-F-071 (UI), REQ-F-122, REQ-F-125, REQ-F-126, REQ-F-127, REQ-NF-010, REQ-NF-020, REQ-NF-022, REQ-NF-023, REQ-NF-072

## Status

Partly built. The office features above are built and covered by Playwright tests. Not built: workflow builder, analytics beyond counters and the event report, a virtualised grid, bulk actions beyond delete and hand-over.

## Code

`apps/console/src/`, `apps/api/src/office/`, `apps/api/src/dashboard/`, `apps/api/src/badge-setup/`, `tests/console/`
