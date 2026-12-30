// Shutter centring (a bug seen on a phone): a minimal flexbox row solver (the parts of Yoga the dock
// uses: fixed widths, flex-grow from a basis, justify-content) applied to the real dock styles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tokens } from "@leadfair/design-tokens";
import { dockRow } from "./dock.ts";

type Item = { flexGrow?: number; flexBasis?: number; width?: number };
/** x of each child's box in a row of width `w` (no wrap; content widths used when there is no basis). */
function solveRow(
  w: number,
  items: Item[],
  justify: "flex-start" | "space-between" = "flex-start",
): { x: number; w: number }[] {
  const base = items.map((i) => i.flexBasis ?? i.width ?? 0);
  const free = w - base.reduce((a, b) => a + b, 0);
  const grow = items.reduce((a, i) => a + (i.flexGrow ?? 0), 0);
  const widths = items.map((i, k) => base[k]! + (grow > 0 && free > 0 ? (free * (i.flexGrow ?? 0)) / grow : 0));
  const left = w - widths.reduce((a, b) => a + b, 0);
  const gap = justify === "space-between" && items.length > 1 ? left / (items.length - 1) : 0;
  let x = 0;
  return widths.map((iw) => {
    const box = { x, w: iw };
    x += iw + gap;
    return box;
  });
}

const hero = tokens.touch.hero;
const counter = tokens.touch.booth; // stack tile, 56
const pad = tokens.space[4];

// @relation(US-201, scope=range_start)
test("shutter: the dock centres the scan button on every width, whatever the side controls measure", () => {
  for (const screen of [320, 360, 393, 412, 480, 600, 800]) {
    for (const done of [96, 140, 170]) {
      const inner = screen - 2 * pad;
      const [, mid] = solveRow(inner, [{ ...dockRow.start }, { ...dockRow.centre, width: hero }, { ...dockRow.end }]);
      const centre = pad + mid!.x + hero / 2;
      assert.equal(centre, screen / 2, `screen ${screen}, done ${done}: shutter centre ${centre}`);
    }
  }
  assert.equal(dockRow.start.flexBasis, dockRow.end.flexBasis, "equal slots");
  assert.equal(dockRow.start.flexGrow, dockRow.end.flexGrow, "equal slots");
  assert.equal(dockRow.centre.flexShrink, 0, "the shutter never shrinks");
});
// @relation(US-201, scope=range_end)

// @relation(US-201, scope=range_start)
test("shutter: the old space-between row was off centre by half the width difference of the sides (regression guard)", () => {
  const screen = 412;
  const done = 172; // "Done ›" with the German "Fertig ›" slightly shorter
  const inner = screen - 2 * pad;
  const [, mid] = solveRow(inner, [{ width: counter }, { width: hero }, { width: done }], "space-between");
  const offset = pad + mid!.x + hero / 2 - screen / 2;
  assert.equal(offset, (counter - done) / 2, "space-between shifts by (left - right) / 2");
  assert.ok(Math.abs(offset) > 50, "this is the ~58 px seen on the phone");
});
// @relation(US-201, scope=range_end)
