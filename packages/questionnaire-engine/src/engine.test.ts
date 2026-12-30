import { test } from "node:test";
import assert from "node:assert/strict";
import type { Questionnaire } from "@leadfair/domain";
import { effectiveAnswers, score, validate, visibleQuestions, answerSummary } from "./index.ts";

const q: Questionnaire = {
  id: "q",
  title: "t",
  questions: [
    { id: "q1", label: "Q1", type: "single", options: ["A", "B"], required: true },
    {
      id: "q2",
      label: "Q2",
      type: "single",
      options: ["X", "Y"],
      showIf: [{ question: "q1", equals: "A" }],
      required: true,
    },
    { id: "q3", label: "Q3", type: "boolean", showIf: [{ question: "q2", equals: "X" }] },
    { id: "q4", label: "Q4", type: "text", showIf: [{ question: "q3", equals: true }], important: true },
    { id: "m", label: "M", type: "multi", options: ["s", "t"] },
    { id: "m2", label: "M2", type: "number", showIf: [{ question: "m", includes: "s" }] },
  ],
  scoreRules: [
    { question: "q1", equals: "A", points: 70 },
    { question: "q3", equals: true, points: 50 },
    { question: "m", includes: "s", points: 5 },
  ],
};

// @relation(REQ-F-011, scope=range_start)
test("show Q2 only if Q1 = A", () => {
  assert.deepEqual(
    visibleQuestions(q, { q1: "B" }).map((x) => x.id),
    ["q1", "m"],
  );
  assert.ok(visibleQuestions(q, { q1: "A" }).some((x) => x.id === "q2"));
});
// @relation(REQ-F-011, scope=range_end)

// @relation(REQ-F-011, scope=range_start)
test("nesting depth >= 3 and hidden parent hides children", () => {
  const a = { q1: "A", q2: "X", q3: true };
  assert.ok(visibleQuestions(q, a).some((x) => x.id === "q4"));
  // switching q1 hides q2, so q3 and q4 must disappear even though their own conditions still hold
  const ids = visibleQuestions(q, { ...a, q1: "B" }).map((x) => x.id);
  assert.ok(!ids.includes("q3") && !ids.includes("q4"));
});
// @relation(REQ-F-011, scope=range_end)

// @relation(REQ-F-011, scope=range_start)
test("multi-select includes condition", () => {
  assert.ok(visibleQuestions(q, { m: ["s"] }).some((x) => x.id === "m2"));
  assert.ok(!visibleQuestions(q, { m: ["t"] }).some((x) => x.id === "m2"));
});
// @relation(REQ-F-011, scope=range_end)

// @relation(REQ-F-012, scope=range_start)
test("required blocks, important only warns, hidden never blocks", () => {
  const v1 = validate(q, {});
  assert.deepEqual(v1.missingRequired, ["q1"]);
  assert.equal(v1.canComplete, false);
  const v2 = validate(q, { q1: "B" }); // q2 hidden -> not required
  assert.equal(v2.canComplete, true);
  const v3 = validate(q, { q1: "A", q2: "X", q3: true });
  assert.equal(v3.canComplete, true);
  assert.deepEqual(v3.missingImportant, ["q4"]);
});
// @relation(REQ-F-012, scope=range_end)

// @relation(REQ-F-040, scope=range_start)
test("rule score is clamped to 0..100 and ignores hidden answers", () => {
  assert.equal(score(q, { answers: { q1: "A", q2: "X", q3: true } }).score, 100); // 120 clamped
  assert.equal(score(q, { answers: { q1: "B", q3: true } }).score, 0); // q3 hidden -> no points
  assert.deepEqual(effectiveAnswers(q, { q1: "B", q3: true }), { q1: "B" });
});
// @relation(REQ-F-040, scope=range_end)

// @relation(REQ-F-043, scope=range_start)
test("human override wins and keeps the computed value", () => {
  const s = score(q, { answers: { q1: "B" }, scoreOverride: { score: 80, reason: "known account" } });
  assert.deepEqual(s, { score: 80, computed: 0, overridden: true });
});
// @relation(REQ-F-043, scope=range_end)

test("answer summary lists visible answered questions only", () => {
  assert.equal(answerSummary(q, { q1: "A", q2: "Y", m: ["s", "t"], q4: "stale" }), "Q1: A\nQ2: Y\nM: s, t");
});
