// The tests of each criterion on the rendered pages: read from the markers, the TESTS field. Story ids here are
// fixtures; the marker text is built from pieces, so that StrictDoc and the gates do not read it as markers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { citationsIn, renderInputs, testsField, withTests } from "./criteria-tests.ts";

const REL = "@" + "relation";
const start = (uids: string) => `// ${REL}(${uids}, scope=range_start)`;
const end = (uids: string) => `// ${REL}(${uids}, scope=range_end)`;

test("citations: the outermost tests inside a range; a range without a test once; a file marker as the file", () => {
  const known = new Set(["US-301-AC1", "US-301-AC2", "US-301-AC3"]);
  const text = [
    `// ${REL}(US-301-AC3, scope=file)`,
    start("US-301-AC1"),
    'describe("group", () => {',
    '  test("inner", () => {});',
    "});",
    end("US-301-AC1"),
    start("US-301-AC1, US-301-AC2"),
    "test(`both ${x}`, () => {});",
    end("US-301-AC1, US-301-AC2"),
    start("US-399-AC1"),
    'test("unknown criterion is skipped", () => {});',
    end("US-399-AC1"),
    start("US-301-AC2"),
    "const helper = () => 1;",
    end("US-301-AC2"),
  ].join("\n");
  assert.deepEqual(
    citationsIn("tests/a.int.test.ts", text, known).map((c) => [c.uid, c.line, c.decl, c.name, c.begin, c.end]),
    [
      ["US-301-AC3", 1, false, "the whole file", 1, 15],
      ["US-301-AC1", 3, true, "group", 2, 6],
      ["US-301-AC1", 8, true, "both ${x}", 7, 9],
      ["US-301-AC2", 8, true, "both ${x}", 7, 9],
      ["US-301-AC2", 14, false, "const helper = () => 1;", 13, 15],
    ],
  );
});

test("TESTS field: linked names with level, file and line, RST-escaped; a criterion without tests says so", () => {
  const c = {
    uid: "US-301-AC1",
    file: "tests/a.int.test.ts",
    line: 4,
    name: "<= 2 s `fast`",
    decl: true,
    begin: 3,
    end: 9,
    scope: "range" as const,
  };
  assert.equal(
    testsField([c]),
    "TESTS: >>>\n- `\\<= 2 s \\`fast\\` <../../../_source_files/tests/a.int.test.ts.html#US-301-AC1#3#9>`__ " +
      "(int, ``tests/a.int.test.ts``, line 4)\n<<<",
  );
  assert.match(testsField([{ ...c, decl: false, scope: "file", name: "the whole file" }]), /`all tests of the file </);
  assert.equal(testsField([]), "TESTS: No test is linked to this criterion yet.");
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

test("render inputs: the sdoc copy gets TESTS from the markers of the test files; nothing else is written", () => {
  const root = mkdtempSync(join(tmpdir(), "lc-crit-root-"));
  const out = mkdtempSync(join(tmpdir(), "lc-crit-out-"));
  const put = (dir: string, p: string, c: string) => (
    mkdirSync(join(dir, p, ".."), { recursive: true }),
    writeFileSync(join(dir, p), c)
  );
  const testSrc = `import { test } from "node:test";\n${start("US-301-AC1")}\ntest("works", () => {});\n${end("US-301-AC1")}\n`;
  put(root, "tests/a.int.test.ts", testSrc);
  put(root, "apps/api/src/x.ts", `// ${REL}(US-301-AC2, scope=file)\n`);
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
  assert.match(rendered, /<<<\nTESTS: >>>\n- `works <[^>]+#US-301-AC1#2#4>`__ \(int,/);
  assert.match(rendered, /STATEMENT: b\nTESTS: No test is linked to this criterion yet\.\nRELATIONS:/);
  assert.equal(readFileSync(join(root, "tests/a.int.test.ts"), "utf8"), testSrc);
});
