// A value read from a card is cut to the global contact field limit before it is merged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { INPUT_LIMITS } from "@leadfair/domain";
import { mergeExtraction } from "./pipeline.ts";

test("mergeExtraction cuts an over-long extracted value to 500 characters", () => {
  const r = mergeExtraction(
    {},
    {},
    "2026-12-04T10:00:00.000Z",
    { fields: { company: "C".repeat(40_000), lastName: "Weber" } } as never,
    null,
    "k",
  );
  assert.equal(r.contact.company!.length, INPUT_LIMITS.contactField);
  assert.equal(r.contact.lastName, "Weber");
  assert.deepEqual(r.filled.sort(), ["company", "lastName"]);
});
