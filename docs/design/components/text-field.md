# Text field

Contact fields, free-text answers, dashboard forms.

## Anatomy and size

- Label above (always visible, never placeholder-only), `font.size.sm`, semibold; required mark `*` in `danger` plus "required" for screen readers.
- Input height `touch.booth` (56), padding x `space.4`, radius `radius.md`, outline `border-width.control` `border-strong`.
- Value `font.size.md`; placeholder in `muted` and only as an example ("name@company.com").
- Helper / error line below, `font.size.xs`, with an icon.
- Keyboard type matches the field (email, phone, URL); autocorrect off for names and emails.

## States

| State | Visual | Tokens |
|---|---|---|
| default | strong outline | `surface`, `border-strong`, `text` |
| focus | brand outline + 3 px focus ring | `brand`, `focus` |
| filled | as default | – |
| check (AI, low confidence) | dashed `warning` outline, "Please check" line; value underlined dashed in read-only views | `warning` on `surface` |
| error | `danger` outline, message with cause and fix | `danger` on `surface` |
| disabled | sunken fill, no outline, muted text | `surface-sunken`, `muted` |
| loading | spinner at the trailing edge, placeholder "Reading card …" | `brand` |
| pressed | n/a (focus applies) | – |

## Behaviour

- Validate on blur, not per keystroke. Do not block typing.
- Low-confidence values from extraction (REQ-F-021) are pre-filled but marked; one tap on the field
  shows the card crop next to it so the user compares without leaving the form.
- Error copy: what is wrong + how to fix ("E-mail is incomplete"), never codes.

## Microcopy

| EN | DE |
|---|---|
| Please check: read with low confidence | Bitte prüfen: unsicher gelesen |
| E-mail is incomplete | E-Mail unvollständig |
| Reading card … | Wird gelesen … |
| Type or dictate … | Tippen oder diktieren … |
