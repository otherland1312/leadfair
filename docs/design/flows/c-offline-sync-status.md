# Flow (c) Offline / sync status

**Who:** booth staff; halls have weak or no network for hours (REQ-F-035).
**Goal:** the user always knows that no lead is lost and which leads need them. Sync needs no action.
**Preview:** phone (c) "Offline and sync status".

## States of a lead (REQ-F-037)

On phone → Queued → Syncing → Synced → In CRM, or Fix (error). Each has a status pill (icon + word + colour, see components/status-pill.md).

## Steps and screen states

| # | Situation | Screen state | Timing |
|---|---|---|---|
| 1 | Network drops | After 3 s: offline banner "Offline. 7 leads are safe on this phone. Sync starts by itself." Status bar shows the OS indicator. Capture works unchanged | banner ≤ 3 s after loss; no flicker below 3 s |
| 2 | User keeps capturing | New leads show "On phone"; completed leads "Queued"; counters at the top: today / on phone / in CRM | – |
| 3 | Network returns | Banner → "Syncing 3 of 7 …" (`brand-subtle`), pills move to "Syncing" | first upload ≤ 5 s after reconnect |
| 4 | Done | Banner → "Back online. All 7 leads sent." (auto-hide after 2.4 s); pills "Synced", then "In CRM" when the connector confirms | p95 per REQ-NF |
| 5 | Something failed | Banner "2 leads need you. [View]"; those rows pinned on top in "Needs you", red leading bar, "Fix" pill, meta line gives the reason | immediately |

## Feedback

| Moment | Haptic | Visual |
|---|---|---|
| Offline / online changes | none (not caused by the user) | banner change |
| All sent | none | success banner |
| Lead needs the user | `feedback.warning` once per batch | "needs you" banner, pinned rows |

## Microcopy

| Key | EN | DE |
|---|---|---|
| offline | **Offline.** {n} leads are safe on this phone. Sync starts by itself. | **Offline.** {n} Leads sicher auf diesem Telefon. Sync startet automatisch. |
| syncing | **Syncing** {i} of {n} … | **Synchronisiert** {i} von {n} … |
| online | **Back online.** All {n} leads sent. | **Wieder online.** Alle {n} Leads gesendet. |
| needs | **{n} leads need you.** | **{n} Leads brauchen Sie.** |
| reason.required | needs 1 answer | Pflichtfeld fehlt |
| reason.crm | CRM rejected a value. Your admin is on it. | CRM hat einen Wert abgelehnt. Ihr Admin kümmert sich. |
| reason.conflict | Changed on another device. Both values kept. | Auf anderem Gerät geändert. Beide Werte behalten. |
| lastsync | Last sync {time} | Letzter Sync {time} |
| wiped | This phone was signed out by your admin. | Dieses Telefon wurde von Ihrem Admin abgemeldet. |

## Error recovery

- **Upload fails:** exponential backoff + jitter (SPEC-01); the pill stays "Queued", no user action. After 24 h unsent, a warning banner suggests "Open the app on Wi-Fi".
- **Server rejects (validation):** "Fix" pill with the field to correct; editing re-queues it.
- **CRM rejects (mapping):** booth staff are not asked to fix CRM mapping; the meta line says the admin handles it, and the item lands in the dashboard error queue (flow e).
- **Field conflict (two devices):** last-writer-wins per field; the lost value is kept in history and flagged (REQ-F-037 MVP rule). No modal at the booth.
- **Device lost / wiped:** remote wipe (REQ-F-039); next start shows the signed-out message.
- **Storage low:** warning once; captures still saved with smaller images.
