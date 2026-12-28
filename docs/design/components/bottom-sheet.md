# Bottom sheet / confirm sheet (v0.2)

`BottomSheet`: `scrim` over the screen, sheet from the bottom with `radius.xl` top corners, a handle
(`border-strong`), a header row with the title (`title` role) and a visible 56 dp close button (one tap, screen
readers, iOS has no back button), content padding `space.4`; max height `layout.sheet-max` (90 %);
`z.sheet`. Scrim tap, the close button, the system back and a drag down close it.

Motion (`SheetFrame`, shared by every sheet incl. the camera's StackSheet; XG-SM-1): the Modal does not animate. The
scrim fades on its own (`motion.duration.base`, `easing.enter` / `easing.exit`); the sheet slides on a native-driver
spring (`motion.sheet.damping/stiffness/mass`, ratio ~0.8: no wobble). Drag: the sheet follows the finger downward
(never above rest); release dismisses at `motion.sheet.dismiss-fraction` of its height or a fling of
`motion.sheet.dismiss-velocity` dp/ms, and the exit spring starts with the fling velocity (clamped, no bounce back);
otherwise it springs back. Reduce motion: end states at once. Model and tests: `src/components/model/sheet.ts`.

`ConfirmSheet`: title + one sentence that states the scope ("Already in HubSpot: removed here and from the event.
The HubSpot record stays."), two buttons. Destructive confirms use the `danger-secondary` button (outline), the safe
choice is primary (nothing destructive in one tap, destructive never looks like the default).
