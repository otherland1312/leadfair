// @relation(US-112-AC1, scope=file)
// The shared rule conformance suite, run against the engine module the
// phone bundles (resolved from apps/mobile like Metro does), not by a text check of an import line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import * as engine from "@leadfair/questionnaire-engine";

// @relation(US-112-AC1, scope=range_start)
test("the phone's engine passes every shared conformance case", () => {
  const resolved = realpathSync(
    createRequire(join(import.meta.dirname, "../../package.json")).resolve("@leadfair/questionnaire-engine"),
  );
  assert.equal(
    resolved,
    realpathSync(join(import.meta.dirname, "../../../../packages/questionnaire-engine/src/index.ts")),
    "Metro and this test load the same file",
  );
  assert.ok(engine.CONFORMANCE_CASES.length >= 10);
  assert.deepEqual(engine.runConformance({ visibleQuestions: engine.visibleQuestions, validate: engine.validate }), []);
});
// @relation(US-112-AC1, scope=range_end)
