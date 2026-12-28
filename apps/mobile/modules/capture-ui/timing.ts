// Capture timings, read from the DS token groups `timing` and `motion.duration`
// of @leadfair/design-tokens. The kebab
// names stay the call sites' names. `no-edges` has no token yet.
import { tokens } from "@leadfair/design-tokens";

export const timing = {
  "undo-window": tokens.motion.duration.undoWindow,
  "undo-stack": tokens.timing.stackUndo,
  "autocapture-hold": tokens.timing.autocaptureHold,
  "camera-idle-pause": tokens.timing.cameraIdlePause,
  "no-edges": 3_000,
  "coach-mark": tokens.timing.coachMark,
  "rating-extend": tokens.timing.ratingExtend,
} as const;
