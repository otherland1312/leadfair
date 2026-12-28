// Layout intent: what the device layout check (tools/layout) may assert about an element, declared as
// its React Native nativeID (the probe reads it; testIDs stay free for Maestro selectors).
//   center          each row of its content is horizontally centred in it (buttons, empty states, round buttons)
//   center-screen   it sits on the screen's vertical centre line (camera shutter, tab-bar scan button)
//   trunc           this text may be ellipsized by design (user data in a one-line slot); otherwise a cut is a bug
export type LayoutIntent = "center" | "center-screen" | "trunc";
export const layoutIntent = (...intents: LayoutIntent[]): string => intents.map((i) => `lc-layout:${i}`).join(",");
