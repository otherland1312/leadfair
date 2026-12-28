// The trace gate itself must be live: a seeded unknown id must fail CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { junitStatus, trace, type Registry } from "./trace.ts";

const reg: Registry = {
  reqs: {
    "REQ-F-097": { title: "roles", mvp: true, verify: "test" },
    "REQ-NF-050": { title: "audit", mvp: true, verify: "test" },
  },
  tests: {
    "TST-045": { reqs: ["REQ-F-097"], level: "sec", case: "" },
    "TST-075": { reqs: ["REQ-NF-050"], level: "unit", case: "" },
  },
  specs: ["SPEC-20"],
  adrs: ["ADR-013"],
  xgs: ["XG-SM-1"],
  archs: ["ARCH-SYS"],
  gated: ["TST-045", "TST-075"],
};
const repo = (files: Record<string, string>) => {
  const d = mkdtempSync(join(tmpdir(), "lc-trace-"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(d, p, ".."), { recursive: true });
    writeFileSync(join(d, p), c);
  }
  return d;
};

test("trace gate (REQ-F-097 fixture): clean repo passes and reports coverage", () => {
  const r = trace(repo({ "a/x.test.ts": 'test("TST-045 REQ-F-097 ok")', "a/x.ts": "// SPEC-20 ADR-013" }), reg);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.mvpCovered, ["REQ-F-097"]);
  assert.deepEqual(r.mvpUncovered, ["REQ-NF-050"]);
  assert.deepEqual(
    r.gated.map((m) => m.status),
    ["tagged", "missing"],
  );
});

// Seeded ids are assembled at runtime so this file itself does not trip the gate.
const ORPHAN_REQ = ["REQ", "F", "999"].join("-");
const ORPHAN_SPEC = ["SPEC", "99"].join("-");

test("trace gate fails on a seeded unknown REQ id, unknown SPEC in source, and a TST without its REQ", () => {
  const r = trace(
    repo({
      "t/orphan.test.ts": `test("${ORPHAN_REQ} does not exist")`,
      "src/y.ts": `// ${ORPHAN_SPEC}`,
      "t/z.test.ts": 'test("TST-045 only")',
    }),
    reg,
  );
  assert.ok(r.errors.some((e) => e.startsWith("(d)") && e.includes(ORPHAN_REQ)));
  assert.ok(r.errors.some((e) => e.startsWith("(d)") && e.includes(ORPHAN_SPEC)));
  assert.ok(r.errors.some((e) => e.startsWith("(e)") && e.includes("TST-045")));
});

test("trace gate fails when a gated TST has a failing JUnit case", () => {
  const xml = `<testsuites><testsuite name="TST-075 REQ-NF-050 audit"><testcase name="chain ok"/><testcase name="tamper"><failure message="x"/></testcase></testsuite><testcase name="TST-045 REQ-F-097 matrix"/></testsuites>`;
  const j = junitStatus([xml]);
  assert.equal(j.get("TST-075"), false);
  assert.equal(j.get("TST-045"), true);
  const r = trace(repo({ "a.test.ts": "TST-045 REQ-F-097 TST-075 REQ-NF-050" }), reg, j);
  assert.deepEqual(r.errors, ["(g) TST-075 has failing test cases"]);
});

test("trace gate checks experience goal ids: a known XG passes, an unknown one fails", () => {
  const unknown = ["XG", "SM", "99"].join("-");
  const r = trace(repo({ "src/a.ts": "// XG-SM-1", "src/b.ts": `// ${unknown}` }), reg);
  assert.deepEqual(r.errors, [`(d) src/b.ts: unknown id ${unknown}`]);
});

test("trace gate checks architecture ids: a known ARCH id passes, an unknown one fails", () => {
  const unknown = ["ARCH", "NOPE"].join("-");
  const r = trace(repo({ "src/a.ts": "// ARCH-SYS", "t/b.test.ts": `// ${unknown}` }), reg);
  assert.deepEqual(r.errors, [`(d) t/b.test.ts: unknown id ${unknown}`]);
});
