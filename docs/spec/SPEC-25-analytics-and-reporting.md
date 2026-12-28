# SPEC-25: Analytics and reporting

## Purpose

Live booth statistics, a debrief after the event and a management report per event.

## Interfaces

- `GET /api/dashboard/analytics`: counters per event, source, sync state and hour, and the debrief figures.
- `GET /api/events/:id/report` (JSON) and `GET /api/events/:id/report.pdf`, event cost entry with `PUT /api/events/:id/report/cost`.

## Data owned

Event cost lines. Everything else is computed on read from the operational tables.

## Behaviour and rules

- Counters are SQL on read. The console polls.
- Per-person counts only when the workspace owner switched them on (works-council setting).
- The PDF is written by an own small PDF writer with embedded fonts, no headless browser.
- Figures exclude deleted, erased and discarded conversations. Non-sales contact types are excluded from lead counts.

## Requirements

REQ-F-065 (analytics side), REQ-F-072, REQ-F-073, REQ-F-074, REQ-F-111, REQ-F-121, REQ-F-126

## Status

Partly built. Not built: charts, custom report layouts, conversion data from the CRM.

## Code

`apps/api/src/dashboard/`, `apps/api/src/reports/`, `apps/console/src/pages/analytics.tsx`, `apps/console/src/pages/report.tsx`
