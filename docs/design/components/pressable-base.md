# PressableBase (v0.2)

Every tappable element in the app goes through `PressableBase` (XG-SM-2): pressed = scale `motion.press.scale`
(0.97) + opacity `motion.press.opacity`, or `pressed="fill"` (`surface-sunken`) for rows; disabled = opacity
`motion.press.opacity-disabled` and still tappable to explain itself; min size `touch.min` / `touch.booth`;
optional haptic from `tokens.feedback` (never while disabled). `hitSlop` is an explicit prop for visually small
targets only: rows and bubbles must not get one, or adjacent rows overlap. The lint rule `raw-pressable` fails a raw `Pressable` / `Touchable*` elsewhere.

Visual changes from the migration to `PressableBase`: chip press is now scale 0.97 + opacity 0.92 (was 0.96); the disabled ScanButton core is `surface-sunken` with a `muted` icon (was raw palette ink). The questionnaire answer haptic fires once, from the Chip (the duplicate in `[id].tsx` is removed).
