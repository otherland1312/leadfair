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
    relations: [
      { type: "Parent", value: "R-0" },
      { type: "Parent", value: "R-00" },
    ],
    sections: ["Outer", "Inner"],
  });
  assert.deepEqual(n[1], {
    tag: "TEXT",
    fields: { STATEMENT: "plain" },
    parents: [],
    relations: [],
    sections: ["Outer"],
  });
});

test("sdoc reader: relation roles and Child relations are kept, only role-less Parents count as parents", () => {
  const n = parseSdoc(
    [
      "[ELEMENT]",
      "UID: ARCH-API",
      "RELATIONS:",
      "- TYPE: Parent",
      "  VALUE: ARCH-SYS",
      "- TYPE: Parent",
      "  VALUE: REQ-F-001",
      "  ROLE: Allocated",
      "- TYPE: Child",
      "  VALUE: TST-001",
      "  ROLE: Verified by",
    ].join("\n"),
  );
  assert.deepEqual(n[0]!.parents, ["ARCH-SYS"]);
  assert.deepEqual(n[0]!.relations, [
    { type: "Parent", value: "ARCH-SYS" },
    { type: "Parent", value: "REQ-F-001", role: "Allocated" },
    { type: "Child", value: "TST-001", role: "Verified by" },
  ]);
});

test("sdoc reader: composite nodes hold the nodes up to their closing line", () => {
  const n = parseSdoc(
    [
      "[[SECTION]]",
      "TITLE: S",
      "",
      "[[STORY]]",
      "UID: US-1",
      "TITLE: One",
      "",
      "[CRITERION]",
      "UID: US-1-AC1",
      "STATEMENT: >>>",
      "a",
      "<<<",
      "",
      "[[/STORY]]",
      "",
      "[TEXT]",
      "STATEMENT: after",
      "",
      "[[/SECTION]]",
    ].join("\n"),
  );
  assert.deepEqual(
    n.map((x) => [x.tag, x.fields.UID ?? x.fields.STATEMENT, x.within, x.sections]),
    [
      ["STORY", "US-1", undefined, ["S"]],
      ["CRITERION", "US-1-AC1", "US-1", ["S"]],
      ["TEXT", "after", undefined, ["S"]],
    ],
  );
  assert.equal(n[0]!.fields.TITLE, "One");
  assert.throws(() => parseSdoc("[[STORY]]\nUID: US-1\n"), /not closed/);
  assert.throws(() => parseSdoc("[[STORY]]\nUID: US-1\n[[/NODE]]\n"), /closes no open/);
});

test("sdoc writer: long or multi-line values go between >>> and <<<", () => {
  assert.equal(sdocField("TITLE", "short"), "TITLE: short");
  assert.equal(sdocField("STATEMENT", "a\nb"), "STATEMENT: >>>\na\nb\n<<<");
  assert.equal(sdocField("STATEMENT", "x", true), "STATEMENT: >>>\nx\n<<<");
});
