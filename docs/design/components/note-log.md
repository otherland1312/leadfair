# Note log, bubble, composer (v0.2)

Append-only notes per conversation (US-210a). Model shared by phone and console: `@leadfair/design-tokens/notes`
(order by HLC, then time, ties by author; deleted entries gone; runs by author, a run breaks after 5 min).

- Own bubbles right in `bubble-own` / `on-bubble-own`; colleagues left in `bubble-other` with initials (32) and name
  on the first bubble of a run. Radius `radius.bubble` (18), the corner pointing at the author `radius.bubble-tail` (6)
  on the last bubble of a run. Max width 80 %.
- Under the last bubble of a run: time (caption, `muted`), "edited", and for own entries a clock (not sent yet) or
  a check (sent), never a spinner. Earlier bubbles show "edited" and their own pending clock under themselves.
- Every own bubble opens Edit / Delete with a **tap** (button twin of the long-press) and exposes an
  accessibility action; the "⋯" button (56) under the run does the same.
- Order: by creation HLC when every entry has one, else by wall time; never a mix.
- Empty: "No notes yet. Add the first one below."
- Composer pinned above the keyboard: multiline field (dictation via the OS keyboard), radius `bubble`, 56 dp round
  send button (`brand`; disabled = `surface-sunken`), haptic `feedback.note-sent`.
- Console `NoteLog` (`apps/console/src/ui/notes.tsx`): same model and roles, composer as a form.
