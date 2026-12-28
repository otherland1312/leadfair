# Scan button

The manual shutter on the camera screen. Quick scan auto-captures (SPEC-01), so this button is the
fallback and the confirmation surface. It lives on the camera surface, so it looks the same in both themes.

## Anatomy and size

- Diameter `touch.hero` (88); 4 px outer ring in `on-camera` on `camera` (21:1). The brand core alone is
  under 3:1 on black, so the white ring carries the boundary (WCAG 1.4.11).
- Core: `brand` fill, scan icon 28 in `on-brand`; 5 px gap to the ring.
- Position: bottom centre, ≥ 40 px above the home indicator; left = captured stack with count, right = "Done".
  The dock row is three slots (`src/components/model/dock.ts`): equal flex sides (grow 1, basis 0) around the
  fixed-width shutter, so the shutter sits on the screen's centre line whatever the side controls measure. Never
  `space-between` here: it centres the shutter between unequal neighbours (the Pixel showed it ~58 px left).

## States

| State | Visual | Tokens / feedback |
|---|---|---|
| default | white ring, brand core | `on-camera`, `brand`, `on-brand` |
| pressed | core scales to 0.86 | `motion.duration.fast` |
| loading (capturing) | `accent` arc spins around the ring; frame corners turn `accent` | `accent` on `camera` (15:1) |
| captured (success) | core flashes `accent` with a check for `motion.duration.slow`, then returns to default | `accent`, `on-accent`; haptic `feedback.capture`; optional tick sound |
| focus | 3 px `accent` ring, 4 px offset (brand focus colour is too dark on black) | `accent` |
| disabled | grey ring and core, crossed icon; tap explains why (no camera permission, storage full) | `palette.ink.500/700/300` |
| error | no special state: an error toast above the button ("Card not readable …") | `danger`, haptic `feedback.error` |

## Behaviour

- Capture must not block: after the flash the camera is live again in < 2 s (SPEC-01, REQ-F-024 ≥ 20 scans/min).
- Volume buttons also trigger capture (one-handed use with gloves).
- Accessibility: label "Capture now" / "Jetzt erfassen"; announce "Captured: <name>" via the toast live region.
