import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSdoc, sdocField } from "./sdoc.ts";

test("sdoc reader: sections, single-line and multi-line fields, parent relations; grammar is skipped", () => {
  const text = [
    "[DOCUMENT]",
    "TITLE: Doc",
    "",
    "[GRAMMAR]",
    "ELEMENTS:",
    "- TAG: REQUIREMENT",
    "  FIELDS:",
    "  - TITLE: UID",
    "",
    "[[SECTION]]",
    "TITLE: Outer",
    "",
    "[[SECTION]]",
    "TITLE: Inner",
    "",
    "[REQUIREMENT]",
    "UID: R-1",
    "TITLE: One",
    "STATEMENT: >>>",
    "line one",
    "",
    "line two",
    "<<<",
    "RELATIONS:",
    "- TYPE: Parent",
    "  VALUE: R-0",
    "- TYPE: Parent",
    "  VALUE: R-00",
    "",
    "[[/SECTION]]",
    "",
    "[TEXT]",
    "STATEMENT: plain",
    "",
    "[[/SECTION]]",
  ].join("\n");
  const n = parseSdoc(text);
  assert.equal(n.length, 2);
  assert.deepEqual(n[0], {
    tag: "REQUIREMENT",
    fields: { UID: "R-1", TITLE: "One", STATEMENT: "line one\n\nline two" },
    parents: ["R-0", "R-00"],
    sections: ["Outer", "Inner"],
  });
  assert.deepEqual(n[1], { tag: "TEXT", fields: { STATEMENT: "plain" }, parents: [], sections: ["Outer"] });
});

test("sdoc writer: long or multi-line values go between >>> and <<<", () => {
  assert.equal(sdocField("TITLE", "short"), "TITLE: short");
  assert.equal(sdocField("STATEMENT", "a\nb"), "STATEMENT: >>>\na\nb\n<<<");
  assert.equal(sdocField("STATEMENT", "x", true), "STATEMENT: >>>\nx\n<<<");
});
