// Tab bar scan-button centring (emulator report 2026-11-30: x 311-458 of 1080 px): a minimal flexbox row solver
// (fixed widths, flex-grow from a basis) applied to the real tab bar styles, plus a guard that the layout uses them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tokens } from "@leadfair/design-tokens";
import { tabBarRow } from "./tabbar.ts";

type Item = { flexGrow?: number; flexBasis?: number; width?: number };
function solveRow(w: number, items: Item[]): { x: number; w: number }[] {
  const base = items.map((i) => i.flexBasis ?? i.width ?? 0);
  const free = w - base.reduce((a, b) => a + b, 0);
  const grow = items.reduce((a, i) => a + (i.flexGrow ?? 0), 0);
  let x = 0;
  return items.map((i, k) => {
    const iw = base[k]! + (grow > 0 && free > 0 ? (free * (i.flexGrow ?? 0)) / grow : 0);
    const box = { x, w: iw };
    x += iw;
    return box;
  });
}

const scan = tokens.touch.booth;

test("tab bar: the scan button is on the screen centre line for any tab count per side", () => {
  for (const screen of [320, 360, 393, 411.43, 480, 600, 800]) {
    for (const [left, right] of [
      [1, 2],
      [1, 1],
      [2, 1],
      [1, 3],
    ] as const) {
      const [startSlot, mid, endSlot] = solveRow(screen, [
        { ...tabBarRow.start },
        { ...tabBarRow.centre, width: scan },
        { ...tabBarRow.end },
      ]);
      assert.ok(
        Math.abs(mid!.x + scan / 2 - screen / 2) < 1e-9,
        `screen ${screen}, ${left}|${right}: centre ${mid!.x + scan / 2}`,
      );
      // tabs share their own slot; they never push the centre
      const lt = solveRow(
        startSlot!.w,
        Array.from({ length: left }, () => ({ ...tabBarRow.tab })),
      );
      const rt = solveRow(
        endSlot!.w,
        Array.from({ length: right }, () => ({ ...tabBarRow.tab })),
      );
      assert.ok(lt.every((b) => b.w > 0) && rt.every((b) => b.w > 0));
    }
  }
  assert.deepEqual({ ...tabBarRow.start, alignSelf: 0 }, { ...tabBarRow.end, alignSelf: 0 }, "equal slots");
  assert.equal(tabBarRow.centre.flexShrink, 0, "the scan button never shrinks");
});

test("tab bar: the old row (Leads | scan | Team | Settings, each tab flex 1) put the button at x 311-458 of 1080 px (regression guard)", () => {
  const density = 2.625;
  const screen = 1080 / density;
  const [, mid] = solveRow(screen, [
    { flexGrow: 1, flexBasis: 0 },
    { width: scan },
    { flexGrow: 1, flexBasis: 0 },
    { flexGrow: 1, flexBasis: 0 },
  ]);
  assert.equal(Math.round(mid!.x * density), 311);
  assert.equal(Math.round((mid!.x + scan) * density), 458);
});

test("tab bar: the layout wraps the tabs in the two equal slots", () => {
  const src = readFileSync(new URL("../../../app/(tabs)/_layout.tsx", import.meta.url), "utf8");
  for (const k of ["tabBarRow.start", "tabBarRow.centre", "tabBarRow.end", "tabBarRow.tab"])
    assert.ok(src.includes(k), `_layout.tsx uses ${k}`);
});
