# Flow (e) CRM sync review / error queue

**Who:** CRM admin / marketing ops (dashboard, desktop).
**Goal:** every failed or doubtful CRM write is visible with a plain reason, fixable in place, and
retried without duplicates (REQ-F-064, REQ-F-062, REQ-F-071). Target: fix one error in ≤ 30 s,
a batch of the same error in ≤ 60 s.
**Preview:** desktop frame (e).

## Layout

- Header: event, CRM, last sync time, the promise "no lead is ever written twice".
- Counters: In CRM · On the way (queued) · To review (duplicate / low confidence) · Errors (need you). Errors counter has a `danger` top bar when > 0; sidebar item shows the count badge.
- Left: queue with tabs Errors / To review / On the way; table rows = lead, plain reason (CRM field in `code`), age, row action (Fix / Retry / Reconnect). Checkboxes for bulk; a bulk bar appears on selection ("2 selected · Clear · Retry 2").
- Right: detail panel for the selected row: what the CRM rejected, the closest valid value as a one-click suggestion, a search to pick another, primary "Use and send", option "Also apply to 3 more leads with 'Logistics'".

## Steps and screen states

| # | Step | Screen state | Target |
|---|---|---|---|
| 1 | Open "CRM review" (from the badge, an e-mail digest or the setup checklist) | Errors tab selected when errors > 0, else To review | – |
| 2 | Pick a row | Detail panel loads (no navigation); row highlighted `brand-subtle` | 2 s |
| 3 | Fix | Choose suggestion or another value; or edit the lead field; or "Reconnect CRM" for auth errors | 10–20 s |
| 4 | Send | Row shows "Sending …" then disappears from Errors; counters update; toast "Sent to HubSpot. [Open ↗]" | ≤ 5 s |
| 5 | Batch | "Also apply to N more" or select rows → "Retry N" | ≤ 60 s for a batch |

Error types and their row action:

| Type | Reason text (EN) | Action |
|---|---|---|
| Picklist value | Value "Logistics" is not in HubSpot list `industry` | Fix (suggest closest value; or update the mapping for all) |
| Required field missing | Required field `lastname` is empty | Fix (edit the lead) |
| CRM unavailable | HubSpot unavailable (503) · tried 3 times | Retry (auto-retry continues meanwhile) |
| Auth expired | Access expired · reconnect CRM | Reconnect (OAuth), then all such rows retry |
| Duplicate suggestion (To review) | Looks like Anna Becker in HubSpot (match 92 %: e-mail, company) | Update existing / Create new / Skip (REQ-F-061, complement-only default REQ-F-063) |
| Low confidence (To review) | Phone number read with low confidence | Confirm / Edit |

## Feedback

Web, no haptics. Success: row leaves with a `motion.duration.base` collapse, counter ticks, success
toast with a link to the CRM record. Error on retry: the row stays, reason updates, toast `error`.

## Microcopy

| Key | EN | DE |
|---|---|---|
| title | CRM review · {event} | CRM-Prüfung · {event} |
| promise | no lead is ever written twice | kein Lead wird doppelt geschrieben |
| c.crm / c.way / c.review / c.err | In CRM / On the way (queued) / To review / Errors · need you | Im CRM / Unterwegs / Zu prüfen / Fehler · brauchen Sie |
| bulk | {n} selected · Clear · Retry {n} | {n} ausgewählt · Auswahl aufheben · {n} erneut senden |
| rejected | HubSpot rejected "{field}" | HubSpot lehnt „{field}“ ab |
| closest | Closest value in the HubSpot list | Vorschlag aus der HubSpot-Liste |
| other | Or choose another value | Oder anderen Wert wählen |
| send | Use and send | Übernehmen und senden |
| applyall | Also apply to {n} more leads with "{value}" | Auch auf {n} weitere Leads mit „{value}“ anwenden |
| sent | Sent to HubSpot. | An HubSpot gesendet. |
| empty | All leads are in the CRM. | Alle Leads sind im CRM. |

## Error recovery

- **Retry is idempotent** (REQ-F-062): the same external ID is used, so retrying never duplicates; the UI says so in the header.
- **Fix fails again:** reason updates in place; after 3 failures the panel shows the CRM's raw message under "Details" and "Copy for support".
- **Mapping is the root cause:** "Update the mapping for all future leads" link opens the mapping row from flow (d) with the value pre-filled.
- **Large queues:** server-side pagination/filter (SPEC-04), filter by reason so one fix applies to many.
