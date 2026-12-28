# Lead list item

One row in the app's lead list and the leads grid (dashboard, as a table row).

## Anatomy and size

- Min height 72; padding `space.3` / `space.4`; columns: avatar 44 · text · right column.
- Avatar: initials on `surface-sunken`, `font.weight.bold`. A card thumbnail replaces it when there is no name yet.
- Name `font.size.md` semibold (truncate with ellipsis); meta line `font.size.xs` `muted`: company · time, or the reason it needs attention.
- Right: status pill, lead score (mono, `muted`) below it.
- Divider: hairline `border` between rows.

## States

| State | Visual | Tokens |
|---|---|---|
| default | surface row | `surface`, `text`, `muted` |
| pressed | sunken fill | `surface-sunken` |
| focus | 3 px inset ring | `focus` |
| incomplete | 8 px `warning` dot after the name; meta says what is missing | `warning` |
| error | 4 px `danger` bar on the leading edge + "Fix" pill; meta gives the reason | `danger` |
| disabled | n/a | – |
| loading | skeleton: avatar circle + 2 bars in `surface-sunken`, no shimmer with reduced motion | `surface-sunken` |

## Behaviour

- Tap opens the lead. Swipe actions are shortcuts only (never the only path).
- Sort: newest first; leads that need the user ("Fix", incomplete) are pinned on top in a "Needs you" group.
- Accessibility: one element per row, label "Anna Becker, Kessler, 9:43, on phone, score 72".
