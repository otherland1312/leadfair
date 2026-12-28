# Offline banner

A calm, persistent strip at the top of the app when the network or sync state matters. Offline is
normal at a trade show, so the banner reassures; it does not alarm.

## Anatomy

- Full width under the status bar, padding `space.3` / `space.4`, icon 20 + one sentence (`font.size.sm`), optional compact button.
- `z.banner`; pushes content down (never covers the list).

## States

| State | Copy EN | Copy DE | Tokens |
|---|---|---|---|
| offline | **Offline.** 7 leads are safe on this phone. Sync starts by itself. | **Offline.** 7 Leads sicher auf diesem Telefon. Sync startet automatisch. | `warning` on `warning-subtle` |
| syncing | **Syncing** 3 of 7 … | **Synchronisiert** 3 von 7 … | `brand-text` on `brand-subtle` |
| back online | **Back online.** All 7 leads sent. (auto-hides after `motion.duration.toast`) | **Wieder online.** Alle 7 Leads gesendet. | `success` on `success-subtle` |
| needs you | **2 leads need you.** [View] | **2 Leads brauchen Sie.** [Ansehen] | `danger` on `danger-subtle` |

Pressed/focus apply to the button only. Disabled and loading do not apply (syncing is the loading state).

## Behaviour

- Show "offline" only after 3 s without network (no flicker on hall Wi-Fi hand-overs).
- The count is the number of leads not yet on the server, so the user can see nothing is lost.
- Haptic: none for offline/online changes (they are not caused by the user); `feedback.warning` for "needs you".
- Live region polite; the banner text is the accessible name.

## v0.2 changes

- Colours from the sync vocabulary: offline = `status-local` (neutral: offline is a state, not an error),
  syncing = `status-sent`, back online = `status-crm`, needs you = `status-needs` (was warning/danger).
- `overlay` prop: lies over reserved space at the top of the list instead of pushing it down; the list screen
  switches it on. Debounce from `timing.offline-debounce`.
- Strings belong to the `list` namespace; use ICU plurals there ("1 lead is" / "3 leads are").
