// A string field checks its length before it trims. With trim() first, " " + 500 characters passed a max(500) field,
// while the published OpenAPI schema says maxLength 500 for the raw value (found by the Schemathesis contract run).
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";

const ROOTS = ["apps/api/src", "packages/domain/src", "connectors"].map((r) =>
  join(import.meta.dirname, "../../../..", r),
);
const TRIM_THEN_MAX = /z\.string\(\)\.trim\(\)(?:\.(?!max\()\w+\([^()]*\))*\.max\(/;

function sources(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === "dist" || n.startsWith(".")) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (n.endsWith(".ts") && !n.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

test("no zod string trims before its length check", () => {
  const bad = ROOTS.flatMap((r) => sources(r)).flatMap((f) =>
    readFileSync(f, "utf8")
      .split("\n")
      .flatMap((l, i) => (TRIM_THEN_MAX.test(l) ? [`${f}:${i + 1}`] : [])),
  );
  assert.deepEqual(bad, []);
});

test("max before trim refuses an over-long raw value and still trims", () => {
  const note = z.string().max(5).trim();
  assert.equal(note.safeParse("\r12345").success, false);
  assert.equal(note.parse(" 1234"), "1234");
});
