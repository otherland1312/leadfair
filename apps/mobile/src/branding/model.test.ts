// US-124/AC2 unit: the phone's branding model: parsing the synced JSON, the variant per theme (dark variant,
// else a plate), the file URL, cache clean-up, and the contain fit used for wide and tall logos.
import { test } from "node:test";
import assert from "node:assert/strict";
import { brandFileUrl, brandShas, fitBox, logoChoice, parseBranding, staleFiles } from "./model.ts";

const A = "a".repeat(64),
  B = "b".repeat(64);
const T = "0b6c2f5e-1f1a-4c3e-9d8e-2a1b3c4d5e6f";

test("US-124/AC2 the synced branding is parsed strictly; malformed fields count as absent", () => {
  assert.deepEqual(parseBranding(JSON.stringify({ name: "Kessler", light: A, dark: B, accent: "#c9eb3f" })), {
    name: "Kessler",
    light: A,
    dark: B,
    accent: "#C9EB3F",
  });
  assert.equal(parseBranding(null), null);
  assert.equal(parseBranding("{oops"), null);
  assert.equal(parseBranding(JSON.stringify({ name: "x", light: "../../etc/passwd" })), null);
  assert.deepEqual(parseBranding(JSON.stringify({ accent: "#112233" })), {
    name: null,
    light: null,
    dark: null,
    accent: "#112233",
  });
});

test("US-124/AC2 theme: the dark variant on dark themes, else the light logo on a plate; no logo -> leadfair", () => {
  const b = parseBranding(JSON.stringify({ light: A, dark: B }));
  assert.deepEqual(logoChoice(b, false), { sha: A, plate: false });
  assert.deepEqual(logoChoice(b, true), { sha: B, plate: false });
  assert.deepEqual(logoChoice(parseBranding(JSON.stringify({ light: A })), true), { sha: A, plate: true });
  assert.equal(logoChoice(parseBranding(JSON.stringify({ accent: "#112233" })), false), null);
  assert.deepEqual(brandShas(b), [A, B]);
});

test("US-124/AC2 offline cache: one URL per file (no per-device query), stale versions removed", () => {
  assert.equal(brandFileUrl("http://10.0.2.2:8900/", T, A), `http://10.0.2.2:8900/brand/c/${T}/${A}.png`);
  assert.equal(brandFileUrl("http://x", "not-a-tenant", A), null);
  assert.equal(brandFileUrl("http://x", T, "zz"), null);
  assert.deepEqual(staleFiles([`${A}.png`, `${B}.png`, `${B}.part`, "other.txt"], [A]), [`${B}.png`, `${B}.part`]);
});

test("US-124/AC2 layout: wide and tall logos fit the header box (contain)", () => {
  assert.deepEqual(fitBox(1000, 100, 220, 40), { width: 220, height: 22 });
  assert.deepEqual(fitBox(100, 300, 220, 40), { width: 13, height: 40 });
  assert.deepEqual(fitBox(300, 100, 220, 40), { width: 120, height: 40 });
});
