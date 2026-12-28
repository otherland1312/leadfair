# Toast v2 (design system v0.2)

Short confirmation or problem report after an action, with slots for the one-tap follow-ups of a capture.
Never the only record of something important. Code: `apps/mobile/src/components/Toast.tsx`.

## Anatomy

- `surface` card in every context, also on the camera (booth text `text` on `surface` ≥ 7:1); radius `radius.lg`,
  `elevation.3`, padding `space.3`, gap `space.3`.
- Row 1: status badge (32, circle; capture = `accent` fill + `on-accent` check; success = `status-crm`; info =
  `status-sent`; warning = `status-needs`; error = `danger`) · title (`md` semibold) · name slot · sub line (`sm`,
  `muted`) · one action (underlined text button, 48 target) or a dismiss ✕.
- Name slot: confirmed name `sm` semibold; **provisional** on-device OCR name "Anna Becker? · checking" in `muted`
  italic, a11y "Anna Becker, not confirmed yet". The server result replaces it in place (no layout shift).
- Row 2 (`slots.rating`, `slots.type`): `RatingSegment` (flex) + `TypeChip`.
- Row 3 (`slots.hint`): `ConversationHint`. `reserveHint` keeps this row's height (`touch.min`) while the lookup
  runs, so the label arrives without a jump (XG-SM-3).

## Timing (tokens)

| Kind | Stays | Token |
|---|---|---|
| capture with Undo | 5 s, +2 s per rating/type tap (`extendKey`) | `motion.duration.undo-window`, `timing.rating-extend` |
| success, info, capture without action | 4 s | `motion.duration.toast` |
| warning, error | until dismissed or acted on | — |

## Slot contract

- Give every toast an `id` (the lead id). The same id again = update in place (provisional → confirmed name);
  the deadline is kept and never shortened. A new id = a new toast.
- `slots` are **bound to the toast id** they were passed with. The scan screen mounts `<RatingSegment>` / `<TypeChip>` for
  that lead; the conversation lookup passes `<ConversationHint>` as `slots.hint` and sets `reserveHint` while the lookup runs.
- Slot components talk to their toast through `useToastControl()`: `RatingSegment` calls `extend()` on a tap
  (+`timing.rating-extend`); `TypeChip` calls `hold()` when its sheet opens and `release()` when it closes.
  While held, the toast never times out, and a toast for the next scan is **queued** (the newest one only) and
  shown on release, so a pick can never land on the wrong lead. `extendKey` remains for old callers only.
- With a screen reader on, toasts stay until dismissed or replaced (WCAG 2.2.1).
- Mount it in `<ToastHost bottom={…}>`: absolutely positioned above the dock/shutter on reserved space, so the
  camera preview or list does not jump when it appears (XG-SM-3).
- The hint row has a fixed height (`touch.booth`): text up to two lines left, the 56 dp action on the same line;
  while reserved and empty it shows a quiet placeholder bar.
- Undo, dismiss and every slot target are 56 dp.

## States and a11y

Live region polite; error = assertive + `role="alert"`. New toasts replace the old one (no stacks at the booth).
Position: above the bottom bar / shutter, never inside the bottom safe area. Undo is real (deletes locally).
