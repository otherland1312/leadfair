# Chip / choice

Single- and multi-choice answers in the questionnaire. Replaces dropdowns: every option is visible
and one tap away (recognition over recall).

## Anatomy and size

- Height `touch.min` (48), pill radius `radius.pill`, padding x `space.4`, gap between chips `touch.gap` (8).
- Outline `border-width.control` in `border-strong`; label `font.size.md`, `font.weight.medium`.
- Selected chips show a leading check icon, so the state does not depend on colour.
- More than 8 options: show the first 7 and a "More …" chip that opens a searchable sheet.

## States

| State | Visual | Tokens |
|---|---|---|
| default | white fill, strong outline | `surface`, `border-strong`, `text` |
| selected | tinted fill, brand outline, check icon, semibold | `brand-subtle`, `brand`, `brand-text` |
| pressed | scale 0.96, sunken fill | `surface-sunken`, `motion.duration.fast`; haptic `feedback.select` |
| focus | 3 px ring | `focus` |
| disabled | dashed outline, sunken fill, muted text | `surface-sunken`, `muted` |
| error | the whole group gets `danger` outlines and one message below | `danger`; message uses `c-help err` |
| loading | n/a (options are local) | – |

## Behaviour

- Single choice: tapping another chip moves the selection; tapping the selected chip clears it
  (unless required).
- Multi choice: each chip toggles. Group label says "Pick any" / "Beliebig viele".
- Accessibility: single = radiogroup/radio, multi = group of checkbox-like buttons with `aria-pressed`.
  The group label includes "required" for screen readers.

## Microcopy

| EN | DE |
|---|---|
| Pick one to complete | Bitte wählen, um abzuschließen |
| Pick any | Beliebig viele |
| More … | Mehr … |
