# Flow (a) Booth quick-scan loop

**Who:** booth staff, standing, one hand, visitor in front of them.
**Goal:** capture a card or badge and be ready for the next one in < 2 s (SPEC-01); ≥ 20 scans/min in
quick-scan mode (REQ-F-024). Questions can be answered later.
**Preview:** phone (a) in `preview.html`.

## Steps and screen states

| # | Step | Screen state | Target time |
|---|---|---|---|
| 1 | Tap the centre scan tab (or open the app: it starts on the camera when an event is active) | Camera live, event pill at top ("Hannover Messe · Hall 9 · D14"), mode switch Card / Badge / QR, hint "Hold the card flat. It captures by itself." | ≤ 1 s cold start to live camera (warm) |
| 2 | Hold the card in the frame | Frame corners white → `accent` when edges + sharpness are detected | 0.3–0.8 s |
| 3 | Auto-capture (or press the scan button) | Scan button: capturing arc; flash; haptic `capture` | ≤ 150 ms freeze |
| 4 | Confirmation | Toast "Captured: Anna Becker · questions later" with Undo; stack count +1; frame resets | camera live again < 2 s after step 3 |
| 5 | Next card, or "Done" | "Done" opens the stack (captured leads) to answer questions now or later | – |

Badge mode: same loop with the QR/barcode reader; the toast shows the resolved name, or "Badge saved,
name follows" when the provider lookup is queued (REQ-F-023). QR mode: vCard/MeCard decode on device.

## Feedback

| Moment | Haptic | Sound | Visual |
|---|---|---|---|
| Edges found | none | none | corners turn `accent` |
| Captured | `feedback.capture` (impact-medium) | tick, off by default | accent flash of the scan core, toast |
| Duplicate in this event | `feedback.warning` | none | warning toast "Already captured at 9:31 by Jonas." + Open |
| Unreadable | `feedback.error` | none | error toast + Retry, camera stays live |

## Microcopy

| Key | EN | DE |
|---|---|---|
| hint | Hold the card flat. It captures by itself. | Karte flach halten. Wird automatisch erfasst. |
| captured | Captured: {name} | Erfasst: {name} |
| captured.sub | {company} · questions later | {company} · Fragen später |
| captured.noname | Card saved. Name follows when online. | Karte gespeichert. Name folgt, sobald online. |
| undo | Undo | Rückgängig |
| done | Done | Fertig |
| dup | Already captured at {time} by {user}. | Schon erfasst um {time} von {user}. |
| unreadable | Card not readable. Move closer or turn on the light. | Karte nicht lesbar. Näher ran oder Licht an. |
| perm | Allow the camera to scan cards. [Open settings] | Kamera erlauben, um Karten zu scannen. [Einstellungen öffnen] |
| storage | Phone storage is almost full. Leads still save; photos are smaller. | Speicher fast voll. Leads werden gespeichert, Fotos kleiner. |

## Error recovery

- **Unreadable / blurry:** camera never closes; the toast suggests the fix; after 2 failures offer "Type it in" (manual entry, REQ-F-026).
- **Wrong capture:** Undo in the toast (2.4 s) or swipe the item out of the stack later.
- **No network:** nothing changes in the loop. The image and on-device data are stored; extraction runs on reconnect (REQ-F-021 MVP scope). The offline banner appears in the list, not on the camera.
- **Badge provider down:** raw code queued and resolved without a rescan (REQ-F-023).
- **Camera permission denied:** disabled scan button + permission message; manual entry stays available.
- **Low storage:** low-storage guard (SPEC-01) warns once, keeps capturing.

## Novice check

The loop needs no explanation beyond the hint line. First launch shows one 3-second coach mark
("Point at a card. That's it.") and never again.
