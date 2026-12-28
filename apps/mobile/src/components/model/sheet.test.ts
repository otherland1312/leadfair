// Bottom sheets (on a phone they did not slide in smoothly and felt clunky): drag to dismiss
// with velocity, spring from the motion tokens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tokens } from "@leadfair/design-tokens";
import { dragOffset, sheetRelease, sheetSpring } from "./sheet.ts";

const m = tokens.motion.sheet;

test("XG-SM-1 sheet drag: a fling down dismisses at any distance, a slow drag needs a quarter of the height, upward never dismisses", () => {
  const h = 400;
  assert.equal(sheetRelease(20, m.dismissVelocity, h, m), "dismiss", "fast fling, short distance");
  assert.equal(sheetRelease(h * m.dismissFraction, 0, h, m), "dismiss", "slow, far enough");
  assert.equal(sheetRelease(h * m.dismissFraction - 1, 0.2, h, m), "restore", "slow, not far enough");
  assert.equal(sheetRelease(300, -m.dismissVelocity, h, m), "restore", "flung back up");
  assert.equal(sheetRelease(-80, 0, h, m), "restore");
  assert.equal(dragOffset(-30), 0, "never above the rest position");
  assert.equal(dragOffset(42), 42);
});

test("XG-SM-1 sheet spring: native driver, token damping/stiffness (no visible bounce), exits clamp", () => {
  const s = sheetSpring(m, 0, 1.2);
  assert.equal(s.useNativeDriver, true);
  assert.equal(s.velocity, 1.2);
  assert.equal(s.overshootClamping, false);
  assert.equal(sheetSpring(m, 500, 0, true).overshootClamping, true);
  const ratio = m.damping / (2 * Math.sqrt(m.stiffness * m.mass));
  assert.ok(ratio >= 0.7 && ratio <= 1, `damping ratio ${ratio.toFixed(2)}: settles quickly without a wobble`);
});
