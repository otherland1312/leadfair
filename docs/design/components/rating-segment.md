# Rating segment (v0.2)

One cell per level of the event's rating scale, one tap, changeable any time (US-219). Code: `RatingSegment.tsx`.

The event manager defines the scale per event (console: event settings / wizard, "Rating"):
Hot / Warm / Cold (default), A / B / C, or 2-5 custom levels (labels DE / EN, CRM value, emphasis), or switches the
rating off (no segment, no list badge, no picker; the contact type stays on the step). Cells show the level's label
(scaled to fit); the A / B / C scale keeps its neutral captions ("follow up now" / "follow up" / "info only"), word
labels need none. The list badge (`RatingBadge.tsx`) shows the level's short label: the label itself up to 4
characters (A, Hot, Kalt), else its initial. Stored values are level keys; A / B / C values stored before per-event scales existed map by position.

- Three equal cells, height `touch.booth` (56; `size="min"` 48 in dense rows), gap `space.2`, radius `radius.md`.
- Unselected: `surface` + 2 px `rating-idle` outline, letter `text`. Selected: `rating-selected` fill +
  `on-rating-selected` letter. **Same colour for all three letters** (XG-TR-5: no traffic lights, discreet over the shoulder).
- Letters `md` bold, never larger than body on booth screens.
- Haptic `feedback.rating` (selection). In the toast a tap extends its life by `timing.rating-extend`.
- A11y: radiogroup "Rating"; items "Rating A, selected" / "Bewertung A, ausgewählt".
