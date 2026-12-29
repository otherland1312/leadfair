// The tests of each criterion on the rendered pages: names, StrictDoc markers, the TESTS field. Story ids here are
// fixtures (the gate's source scan skips tools/trace).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  citationsIn,
  declaredName,
  markedSource,
  markersFor,
  renderInputs,
  testsField,
  withTests,
} from "./criteria-tests.ts";

test("test names: node and Playwright calls, a name on its own line, Maestro flow names; else null", () => {
  assert.equal(declaredName('test("US-1/AC1 works", async () => {', false), "US-1/AC1 works");
  assert.equal(declaredName("  it('US-1/AC2 \\'quoted\\' name', () => {", false), "US-1/AC2 \\'quoted\\' name");
  assert.equal(declaredName("test.describe(`US-1/AC3 group`, () => {", false), "US-1/AC3 group");
  assert.equal(declaredName('  "US-1/AC4 on its own line",', false), "US-1/AC4 on its own line");
  assert.equal(declaredName('name: "US-1/AC5 flow"', true), "US-1/AC5 flow");
  assert.equal(declaredName("// US-1/AC1 in a comment", false), null);
  assert.equal(declaredName("  - US-1/AC5", true), null);
});

test("citations: declarations win; a file citing a criterion only in comments counts once", () => {
  const known = new Set(["US-301-AC1", "US-301-AC2", "US-301-AC3"]);
  const text = [
    "// US-301/AC1 and US-301/AC3 header comment",
    'test("US-301/AC1 first", () => {});',
    'test("US-301/AC1 US-301/AC2 both", () => {});',
    "// US-301/AC3 again",
    'test("US-399/AC1 unknown story is skipped", () => {});',
  ].join("\n");
  assert.deepEqual(
    citationsIn("tests/a.int.test.ts", text, known).map((c) => [c.uid, c.line, c.decl, c.name]),
    [
      ["US-301-AC3", 1, false, "US-301/AC1 and US-301/AC3 header comment"],
      ["US-301-AC1", 2, true, "US-301/AC1 first"],
      ["US-301-AC1", 3, true, "US-301/AC1 US-301/AC2 both"],
      ["US-301-AC2", 3, true, "US-301/AC1 US-301/AC2 both"],
    ],
  );
});

test("markers: one line marker per cited line; neighbouring cited lines become one range", () => {
  const c = (uid: string, line: number) => ({ uid, file: "f.ts", line, name: "", decl: true });
  const ms = markersFor([c("A-AC1", 2), c("A-AC2", 3), c("A-AC1", 6), c("A-AC3", 8)]);
  assert.deepEqual(ms, [
    { kind: "range", begin: 2, end: 3, uids: ["A-AC1", "A-AC2"] },
    { kind: "line", begin: 6, end: 7, uids: ["A-AC1"] },
    { kind: "line", begin: 8, end: 9, uids: ["A-AC3"] },
  ]);
  const src = markedSource("f.ts", "1\n2\n3\n4\n5\n6\n7\n8", ms).split("\n");
  assert.deepEqual(src, [
    "1",
    "2 // @relation(A-AC1, A-AC2, scope=range_start)",
    "3 // @relation(A-AC1, A-AC2, scope=range_end)",
    "4",
    "5",
    "6 // @relation(A-AC1, scope=line)",
    "7",
    "8 // @relation(A-AC3, scope=line)",
    "",
  ]);
  assert.match(markedSource("f.yaml", "name: x", [ms[1]!]), /# @relation/);
});

test("TESTS field: linked names with level, file and line, RST-escaped; a criterion without tests says so", () => {
  const m = { kind: "line" as const, begin: 4, end: 5, uids: ["US-301-AC1"] };
  const f = testsField(
    [{ uid: "US-301-AC1", file: "tests/a.int.test.ts", line: 4, name: "US-301/AC1 <= 2 s `fast`", decl: true }],
    () => m,
  );
  assert.equal(
    f,
    "TESTS: >>>\n- `US-301/AC1 \\<= 2 s \\`fast\\` <../../../_source_files/tests/a.int.test.ts.html#US-301-AC1#4#5>`__ " +
      "(int, ``tests/a.int.test.ts``, line 4)\n<<<",
  );
  assert.equal(
    testsField([], () => m),
    "TESTS: No test cites this criterion yet.",
  );
  const sdoc = [
    "[CRITERION]",
    "UID: US-301-AC1",
    "STATEMENT: >>>",
    "text",
    "",
    "RELATIONS: in the text",
    "<<<",
    "RELATIONS:",
    "- TYPE: Parent",
  ].join("\n");
  assert.equal(
    withTests(sdoc, (uid) => `TESTS: ${uid}`),
    sdoc.replace("<<<\nRELATIONS:", "<<<\nTESTS: US-301-AC1\nRELATIONS:"),
  );
});

test("render inputs: the sdoc copy gets TESTS, cited test files are copied with markers, the repository is untouched", () => {
  const root = mkdtempSync(join(tmpdir(), "lc-crit-root-"));
  const out = mkdtempSync(join(tmpdir(), "lc-crit-out-"));
  const put = (dir: string, p: string, c: string) => (
    mkdirSync(join(dir, p, ".."), { recursive: true }),
    writeFileSync(join(dir, p), c)
  );
  const testSrc = 'import { test } from "node:test";\ntest("US-301/AC1 works", () => {});\n';
  put(root, "tests/a.int.test.ts", testSrc);
  put(root, "apps/api/src/x.ts", "// US-301/AC2 in source is not a test\n");
  const sdoc = [
    "[[STORY]]",
    "UID: US-301",
    "TITLE: t",
    "",
    "[CRITERION]",
    "UID: US-301-AC1",
    "LEVEL: int",
    "STATEMENT: >>>",
    "a",
    "<<<",
    "RELATIONS:",
    "- TYPE: Parent",
    "  VALUE: US-301",
    "",
    "[CRITERION]",
    "UID: US-301-AC2",
    "LEVEL: int",
    "STATEMENT: b",
    "RELATIONS:",
    "- TYPE: Parent",
    "  VALUE: US-301",
    "",
    "[[/STORY]]",
  ].join("\n");
  put(out, "docs/requirements/stories.sdoc", sdoc);
  assert.deepEqual(renderInputs(root, out), { criteria: 2, cited: 1, files: 1 });
  const rendered = readFileSync(join(out, "docs/requirements/stories.sdoc"), "utf8");
  assert.match(rendered, /<<<\nTESTS: >>>\n- `US-301\/AC1 works <[^>]+#US-301-AC1#2#3>`__ \(int,/);
  assert.match(rendered, /STATEMENT: b\nTESTS: No test cites this criterion yet\.\nRELATIONS:/);
  assert.equal(
    readFileSync(join(out, "tests/a.int.test.ts"), "utf8"),
    testSrc.replace("{});\n", "{}); // @relation(US-301-AC1, scope=line)\n") + "\n",
  );
  assert.equal(readFileSync(join(root, "tests/a.int.test.ts"), "utf8"), testSrc);
});
