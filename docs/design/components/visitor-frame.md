# Visitor frame (v0.2)

The screen the visitor holds is "a different room" (US-223/231). Code: `apps/mobile/src/components/VisitorFrame.tsx`.
Props: `lang`, `onLang(l)`, `onGiveBack()`, `children` (the published consent text etc.).

- Header in `visitor-surface` with "For you / Für Sie" (`title` role, `on-visitor`) and the language switch at the top
  right *of the visitor header only*: the words "Deutsch" · "English" (endonyms), 56 dp each, selected = bold + a
  3 px `visitor-accent` underline. Frame strings follow the **visitor's** language, not the staff UI language.
- Body on `surface`, text via `visitorText(t)` = `font.size.visitor` (20) at line height 1.5; booth contrast 7:1.
- One bottom button "Give back to staff / Zurück an das Team" (56 dp). The system back is blocked while the frame is
  mounted (Android hardware back); the route must also set `gestureEnabled: false` (iOS swipe).
- Enters with a `motion.duration.audience-switch` (320 ms) cross-fade; none with reduced motion.
- Renders nothing of the staff UI (no score, rating, type, step counter); tests assert the absence by testIDs.
- testIDs: `visitor-frame`, `visitor-header`, `visitor-lang-de|en`, `visitor-giveback`.
