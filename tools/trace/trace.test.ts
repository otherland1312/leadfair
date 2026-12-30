// The trace gate itself must be live: a seeded unknown id, a stray id and a broken marker must fail CI. The marker
// text of the fixtures is built from pieces, so that StrictDoc and the gates do not read this file's lines as markers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkedFiles } from "./markers.ts";
import { junitStatus, markedUids, trace, type Registry } from "./trace.ts";

const REL = "@" + "relation";
const file = (uids: string) => `// ${REL}(${uids}, scope=file)`;
const range = (uids: string, body: string) =>
  `// ${REL}(${uids}, scope=range_start)\n${body}\n// ${REL}(${uids}, scope=range_end)`;

const reg: Registry = {
  reqs: {
    "REQ-F-097": { title: "roles", mvp: true, verify: "test" },
    "REQ-NF-050": { title: "audit", mvp: true, verify: "test" },
  },
  tests: {
    "TST-045": { reqs: ["REQ-F-097"], criteria: ["US-416-AC1"], level: "sec", case: "" },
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

test("trace gate: a clean repo passes and reports the coverage of the marked tests", () => {
  const r = trace(
    repo({
      "tests/x.test.ts": range("TST-045, REQ-F-097", 'test("roles", () => {});'),
      "apps/x.ts": `${file("ARCH-SYS")}\n// SPEC-20 ADR-013 XG-SM-1 stay words`,
    }),
    reg,
  );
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

test("trace gate fails on an unknown UID in a marker, an unknown SPEC in a comment, and a TST without its REQ", () => {
  const r = trace(
    repo({
      "tests/orphan.test.ts": file(ORPHAN_REQ),
      "apps/y.ts": `// ${ORPHAN_SPEC}`,
      "tests/z.test.ts": range("TST-045", 'test("only the test case", () => {});'),
    }),
    reg,
  );
  assert.ok(
    r.errors.some((e) => e.startsWith("(d)") && e.includes(ORPHAN_REQ)),
    r.errors.join("\n"),
  );
  assert.ok(r.errors.some((e) => e.startsWith("(d)") && e.includes(ORPHAN_SPEC)));
  assert.ok(r.errors.some((e) => e.startsWith("(e)") && e.includes("TST-045")));
});

test("trace gate: a TST's requirement may come from the file marker or an enclosing range", () => {
  const r = trace(
    repo({
      "tests/a.test.ts": `${file("REQ-F-097")}\n${range("TST-045", 'test("x", () => {});')}`,
      "tests/b.test.ts": range("REQ-NF-050", range("TST-075", 'test("y", () => {});')),
    }),
    reg,
  );
  assert.deepEqual(r.errors, []);
});

test("trace gate fails on an id outside a marker: in a comment, in a test name, in a flow; a skip range is allowed", () => {
  const id = ["REQ", "F", "097"].join("-");
  const tag = ["US", "101"].join("-") + "/AC1";
  const r = trace(
    repo({
      "apps/c.ts": `// implements ${id}`,
      "tests/n.test.ts": `test("${id} roles", () => {});`,
      "apps/mobile/e2e/f.yaml": `name: "${tag} works"`,
      "tests/s.test.ts": `// ${REL}(skip, scope=range_start)\nconst fixture = "${id}";\n// ${REL}(skip, scope=range_end)`,
      "tools/trace/fixture.test.ts": `const x = "${id}";`,
      "apps/mobile/e2e/run.sh": `maestro test US-249-tap.yaml`,
    }),
    reg,
  );
  const stray = r.errors.filter((e) => e.startsWith("(s)"));
  assert.deepEqual(stray.map((e) => e.split(":")[0]).sort(), [
    "(s) apps/c.ts",
    "(s) apps/mobile/e2e/f.yaml",
    "(s) tests/n.test.ts",
  ]);
});

test("trace gate fails on a broken marker: no range_end, an end that does not match, a UID twice", () => {
  const r = trace(
    repo({
      "tests/a.test.ts": `// ${REL}(REQ-F-097, scope=range_start)\ntest("x", () => {});`,
      "tests/b.test.ts": `// ${REL}(REQ-F-097, scope=range_start)\n// ${REL}(REQ-NF-050, scope=range_end)`,
      "apps/c.ts": file("REQ-F-097, REQ-F-097"),
    }),
    reg,
  );
  const m = r.errors.filter((e) => e.startsWith("(m)"));
  assert.equal(m.length, 3, r.errors.join("\n"));
});

test("trace gate fails when a gated TST has a failing JUnit case; the case is found by its markers, not its name", () => {
  const root = repo({
    "tests/audit.test.ts": range(
      "TST-075, REQ-NF-050",
      'describe("audit chain", () => {\n  test("chain ok", () => {});\n  test("tamper", () => {});\n});',
    ),
    "tests/roles.test.ts": range("TST-045, REQ-F-097", 'test("matrix", () => {});'),
  });
  const files = linkedFiles(root);
  const xml =
    `<testsuites><testsuite name="audit chain"><testcase name="chain ok" file="${root}/tests/audit.test.ts"/>` +
    `<testcase name="tamper" file="${root}/tests/audit.test.ts"><failure message="x"/></testcase></testsuite>` +
    `<testcase name="matrix" file="${root}/tests/roles.test.ts"/>` +
    `<testcase name="TST-045 a name that cites a test case proves nothing" file="${root}/tests/other.test.ts"><failure message="x"/></testcase></testsuites>`;
  const j = junitStatus([xml], files);
  assert.equal(j.get("TST-075"), false);
  assert.equal(j.get("TST-045"), true);
  const r = trace(root, reg, j, { files });
  assert.deepEqual(r.errors, ["(g) TST-075 has failing test cases"]);
  assert.deepEqual([...markedUids(files)].sort(), ["REQ-F-097", "REQ-NF-050", "TST-045", "TST-075"]);
});

test("trace gate checks experience goal ids: a known XG passes, an unknown one fails", () => {
  const unknown = ["XG", "SM", "99"].join("-");
  const r = trace(repo({ "apps/a.ts": "// XG-SM-1", "apps/b.ts": `// ${unknown}` }), reg);
  assert.deepEqual(r.errors, [`(d) apps/b.ts: unknown id ${unknown}`]);
});

test("trace gate checks architecture UIDs in markers: a known ARCH id passes, an unknown one fails", () => {
  const unknown = ["ARCH", "NOPE"].join("-");
  const r = trace(repo({ "apps/a.ts": file("ARCH-SYS"), "tests/b.test.ts": file(unknown) }), reg);
  assert.deepEqual(r.errors, [`(d) tests/b.test.ts: marker names ${unknown}, which no document has`]);
});

test("trace gate: a marker that names a TST and a criterion needs that relation in tests.sdoc", () => {
  const known = "US-416-AC1";
  const other = ["US", "416", "AC2"].join("-");
  const r = trace(
    repo({
      "tests/a.test.ts": range(`TST-045, REQ-F-097, ${known}`, 'test("x", () => {});'),
      "tests/b.test.ts": range(`TST-045, REQ-F-097, ${other}`, 'test("y", () => {});'),
    }),
    reg,
    undefined,
    { uids: new Set(["REQ-F-097", "REQ-NF-050", "TST-045", "TST-075", "ARCH-SYS", known, other]) },
  );
  assert.deepEqual(r.errors, [
    `(r) tests/b.test.ts: one marker names TST-045 and ${other}, but tests.sdoc has no relation TST-045 -> ${other}`,
  ]);
});
