# Conversation hint (v0.2)

One line inside the capture toast when a colleague already met the visitor (US-208):
"Also met Jonas · 10:14 · Drives" (`sm`, `muted`, people icon) + text action "Add to Jonas's conversation"
(`sm` semibold `brand-text`, underlined, 48 target).

A label, not a decision: no dialog, no default; ignoring it changes nothing. It sits in the toast's fixed hint
row: text up to two lines on the left, the action (56 dp, up to two lines, right-aligned) on the same line, so it
never wraps under the text and the row never grows (German labels included). Enters with `motion.duration.base` +
`easing.enter` (fade + 8 px slide), no animation with reduced motion. Offline / lookup slower than
`timing.lookup-timeout`: no hint at all.
