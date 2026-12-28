// The optical model behind <Icon alignTo>. (1) The metrics table matches the bundled font files.
// (2) Row model over every theme x role x weight: icon (centred in its box) + text line (box centred in the row by
// the line-height span): with the shift both optical centres meet within ±1.5 dp; without it the editorial body
// label sits 2 dp low (the bug class seen on a phone), so the shift is load-bearing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { theme, tokens } from "@leadfair/design-tokens";
import { FACE_METRICS, iconShiftFor, opticalDrop, roleFace } from "./optical.ts";

const FONTS = join(import.meta.dirname, "../../../../../packages/design-tokens/fonts");

/** hhea ascent/descent, OS/2 x / cap height, in em, from a TTF. */
function ttfMetrics(file: string) {
  const b = readFileSync(file);
  const n = b.readUInt16BE(4);
  const tables = new Map<string, number>();
  for (let i = 0; i < n; i++)
    tables.set(b.toString("latin1", 12 + i * 16, 16 + i * 16), b.readUInt32BE(12 + i * 16 + 8));
  const upm = b.readUInt16BE(tables.get("head")! + 18);
  const hhea = tables.get("hhea")!;
  const os2 = tables.get("OS/2")!;
  return {
    ascent: b.readInt16BE(hhea + 4) / upm,
    descent: -b.readInt16BE(hhea + 6) / upm,
    xHeight: b.readInt16BE(os2 + 86) / upm,
    capHeight: b.readInt16BE(os2 + 88) / upm,
  };
}

test("FACE_METRICS matches every bundled face the themes use", () => {
  const faces = new Set<string>();
  for (const m of Object.keys(tokens.color))
    for (const f of Object.values(theme(m as never).font.face)) faces.add(f as string);
  for (const f of faces) {
    assert.ok(FACE_METRICS[f], `${f}: no metrics in FACE_METRICS`);
    if (f === "system") continue;
    const got = ttfMetrics(join(FONTS, `${f}.ttf`));
    for (const k of ["ascent", "descent", "xHeight", "capHeight"] as const)
      assert.ok(
        Math.abs(got[k] - FACE_METRICS[f]![k]) < 0.002,
        `${f}.${k}: table ${FACE_METRICS[f]![k]}, file ${got[k]}`,
      );
  }
});

const TOL = 1.5;
const ROLES = ["title", "body", "support", "caption"] as const;
const WEIGHTS = ["regular", "medium", "semibold", "bold"] as const;

test("icon + text rows share one optical centre in every theme, role and weight (±1.5 dp)", () => {
  for (const m of Object.keys(tokens.color)) {
    const t = theme(m as never) as never as Parameters<typeof iconShiftFor>[0];
    for (const role of ROLES)
      for (const w of WEIGHTS) {
        const caps = role === "title" && t.font.case?.title === "uppercase";
        const textCentre = opticalDrop(roleFace(t, role, w), t.type.phone[role]!, caps); // row centre = 0
        const iconCentre = iconShiftFor(t, role, w);
        assert.ok(
          Math.abs(textCentre - iconCentre) <= TOL,
          `${m} ${role}/${w}: text ${textCentre.toFixed(2)} vs icon ${iconCentre}`,
        );
      }
  }
});

test("without the shift the editorial body label sits more than 1.5 dp below its icon (the bug class)", () => {
  const t = theme("editorial" as never) as never as Parameters<typeof iconShiftFor>[0];
  const drop = opticalDrop(roleFace(t, "body"), t.type.phone.body!);
  assert.ok(drop > TOL, `drop ${drop}`);
  // system body is inside the tolerance but not zero: the shift removes it too
  const s = theme("light" as never) as never as Parameters<typeof iconShiftFor>[0];
  assert.ok(opticalDrop(roleFace(s, "body"), s.type.phone.body!) > 1);
});
