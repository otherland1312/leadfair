// @relation(US-124-AC5, scope=file)
// The customer accent gate. Unit level: the pairs it checks are exactly the accent rows of
// contrast-pairs.json, the levels equal the build's, and a colour is applied per theme only where every pair passes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCENT_CONTRAST_THEME_MIN, ACCENT_MIN, ACCENT_PAIRS, accentFor, accentGate, ratio } from "./accent.ts";
import { CONTRAST_THEME_MIN, MIN, loadJson } from "./lib.ts";
import { tokens } from "../dist/tokens.ts";

// @relation(US-124-AC5, scope=range_start)
test("ACCENT_PAIRS are the accent rows of contrast-pairs.json, with the build's levels", () => {
  const { pairs } = loadJson("contrast-pairs.json") as { pairs: { fg: string; bg: string; level: string }[] };
  const roles = new Set(["accent", "visitor-accent", "on-accent"]);
  const fromJson = pairs
    .filter((p) => roles.has(p.fg) || roles.has(p.bg))
    .map((p) => `${p.fg}/${p.bg}/${p.level}`)
    .sort();
  assert.deepEqual(ACCENT_PAIRS.map((p) => `${p.fg}/${p.bg}/${p.level}`).sort(), fromJson);
  assert.deepEqual(ACCENT_MIN, MIN);
  assert.deepEqual(ACCENT_CONTRAST_THEME_MIN, CONTRAST_THEME_MIN);
});
// @relation(US-124-AC5, scope=range_end)

// @relation(US-124-AC5, scope=range_start)
test("the theme's own accent passes its own gate in every theme (the gate is no stricter than the build)", () => {
  for (const m of Object.keys(tokens.color) as (keyof typeof tokens.color)[]) {
    const own = (tokens.color[m] as Record<string, string>).accent!;
    const vis = (tokens.color[m] as Record<string, string>).visitorAccent!;
    if (own !== vis) continue; // the gate sets both roles to one colour
    assert.equal(accentFor(m, own).ok, true, `${m}: own accent ${own}`);
  }
});
// @relation(US-124-AC5, scope=range_end)

// @relation(US-124-AC5, scope=range_start)
test("a colour that fails a pair is not applied there, and the failure names the pair and the ratio", () => {
  // dark navy: on the camera frame (black) far below 3:1
  const g = accentGate("#1A2547");
  for (const [m, r] of Object.entries(g)) {
    assert.equal(r.ok, false, m);
    assert.equal(r.colors, null);
    const cam = r.failures.find((f) => f.fg === "accent" && f.bg === "camera");
    assert.ok(cam, `${m}: camera pair named`);
    assert.ok(cam!.ratio < cam!.min);
  }
  // a light lime passes in the light theme (black on-accent, frame on black, light visitor header?) or explains why
  const lime = accentFor("light", "#C9EB3F");
  assert.equal(lime.ok, true);
  assert.equal(lime.colors!.accent, "#C9EB3F");
  assert.ok(ratio(lime.colors!.onAccent, "#C9EB3F") >= 7);
  // not a colour: never applied, no failures to show
  assert.deepEqual(accentFor("light", "red"), { ok: false, colors: null, failures: [] });
});
// @relation(US-124-AC5, scope=range_end)
