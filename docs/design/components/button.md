# Button

The primary way to commit an action. At most **one primary button per screen**.

## Variants

| Variant | Use | Fill / label / outline |
|---|---|---|
| primary | The one next step ("Complete lead", "Next: consent") | `brand` / `on-brand` / `brand` |
| secondary | Alternatives ("Draft", "Back") | `surface` / `brand-text` / `border-strong` |
| ghost | Low-weight actions inside cards ("Cancel", "Clear") | transparent / `brand-text` / none |
| danger | Irreversible ("Delete lead") – always behind a confirm | `danger` / `on-danger` / `danger` |

## Anatomy and size

- Height `touch.booth` (56); `compact` = `touch.min` (48), dashboard only. Min width `touch.min`.
- Padding x `space.5`; icon–label gap `space.2`; radius `radius.md`; outline `border-width.control`.
- Label `font.size.md`, `font.weight.semibold`; a leading icon (20) only when it adds meaning.
- Mobile: primary buttons sit in the bottom dock, full width or 2:1 with a secondary.

## States

| State | Visual | Tokens |
|---|---|---|
| default | as variant | see table above |
| pressed | scale 0.97, brightness 0.92 | `motion.duration.fast`, `motion.easing.standard`; haptic none (navigation) |
| focus | 3 px ring, 2 px offset | `focus`, `border-width.focus` |
| disabled | grey fill, muted label; reason shown next to it or on tap | `surface-sunken`, `muted` |
| loading | spinner replaces the icon, label changes to the progressive verb ("Saving …"); not tappable | `on-brand` |
| error | not a button state: the error shows on the field or as a toast | – |

## Behaviour

- Disabled primary buttons are **tappable**: a tap scrolls to the first blocking field and shows its
  message. A dead button with no explanation fails novices.
- Loading longer than `motion.duration.slow` shows the spinner; under that, no spinner (no flicker).
- Accessibility: role button, label = visible text, `aria-disabled` (not `disabled`) for the tappable-disabled case.

## Microcopy

| EN | DE |
|---|---|
| Complete lead | Lead abschließen |
| Draft | Entwurf |
| Next: consent | Weiter: Einwilligung |
| Saving … | Speichert … |
| Delete lead | Lead löschen |
