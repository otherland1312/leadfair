// @relation(US-112, scope=file)
// Rule model of the console builder + the shared conformance suite (phone = same engine).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Questionnaire, type Question } from "@leadfair/domain";
import {
  CONFORMANCE_CASES,
  conditionKind,
  conditionValue,
  conditionValues,
  makeCondition,
  pruneRules,
  ruleDepth,
  ruleProblems,
  ruleSources,
  runConformance,
  setIntention,
  validate,
  visibleQuestions,
} from "./index.ts";

// @relation(US-112-AC1, scope=range_start)
test("shared conformance suite: the engine passes every case (depth >= 3)", () => {
  assert.deepEqual(runConformance({ visibleQuestions, validate }), []);
  const deep = CONFORMANCE_CASES.find((c) => c.name.startsWith("depth 3"))!;
  assert.equal(ruleDepth(deep.questionnaire, "region"), 3);
  // every case questionnaire is valid for the server schema and has no builder problems
  for (const c of CONFORMANCE_CASES) {
    assert.ok(Questionnaire.safeParse(c.questionnaire).success, c.name);
    assert.deepEqual(ruleProblems(c.questionnaire), [], c.name);
  }
});
// @relation(US-112-AC1, scope=range_end)

// @relation(US-112-AC1, scope=range_start)
test("conditions round-trip through the editor's dropdown values", () => {
  const qs: Question[] = [
    { id: "a", label: "A", type: "single", options: ["x", "y"] },
    { id: "b", label: "B", type: "multi", options: ["m", "n"] },
    { id: "c", label: "C", type: "boolean" },
    { id: "d", label: "D", type: "text" },
  ];
  assert.deepEqual(qs.map(conditionKind), ["option", "includes", "boolean", "answered"]);
  for (const q of qs) for (const v of conditionValues(q)) assert.equal(conditionValue(makeCondition(q, v)), v);
  assert.deepEqual(makeCondition(qs[2]!, "false"), { question: "c", equals: false });
  assert.deepEqual(makeCondition(qs[3]!, "*"), { question: "d" });
  assert.deepEqual(
    ruleSources(qs, "c").map((q) => q.id),
    ["a", "b"],
  );
  assert.deepEqual(ruleSources(qs, "a"), []);
});
// @relation(US-112-AC1, scope=range_end)

// @relation(US-112-AC1, scope=range_start)
test("problems the builder blocks: unknown, self, later, stale value, wrong kind", () => {
  const qs: Question[] = [
    { id: "a", label: "A", type: "single", options: ["x", "y"], showIf: [{ question: "a", equals: "x" }] },
    { id: "b", label: "B", type: "text", showIf: [{ question: "c", equals: true }] },
    { id: "c", label: "C", type: "boolean", showIf: [{ question: "gone" }] },
    {
      id: "d",
      label: "D",
      type: "text",
      showIf: [
        { question: "a", equals: "z" },
        { question: "c", equals: "yes" },
        { question: "a", includes: "x" },
      ],
    },
  ];
  assert.deepEqual(
    ruleProblems({ questions: qs }).map((p) => `${p.question}#${p.index}:${p.code}`),
    ["a#0:self", "b#0:later", "c#0:unknown_question", "d#0:value_unknown", "d#1:wrong_kind", "d#2:wrong_kind"],
  );
  const pruned = pruneRules(qs);
  assert.equal(pruned.dropped, 6);
  assert.ok(pruned.questions.every((q) => !q.showIf));
  // a problem-free questionnaire never cycles (every rule points up)
  assert.doesNotThrow(() => visibleQuestions({ id: "q", title: "t", questions: pruned.questions, scoreRules: [] }, {}));
});
// @relation(US-112-AC1, scope=range_end)

// @relation(US-112-AC2, scope=range_start)
test("the topic flag is a radio across single-choice questions", () => {
  const qs: Question[] = [
    { id: "a", label: "A", type: "single", options: ["x"], intention: true },
    { id: "b", label: "B", type: "single", options: ["y"] },
    { id: "m", label: "M", type: "multi", options: ["z"] },
  ];
  const moved = setIntention(qs, "b");
  assert.deepEqual(
    moved.filter((q) => q.intention).map((q) => q.id),
    ["b"],
  );
  assert.ok(Questionnaire.safeParse({ id: "q", title: "t", questions: moved, scoreRules: [] }).success);
  assert.deepEqual(
    setIntention(qs, "m").filter((q) => q.intention),
    [],
    "a multi-choice question cannot be the topic",
  );
  assert.deepEqual(
    setIntention(qs, null).filter((q) => q.intention),
    [],
  );
  assert.ok(!("intention" in setIntention(qs, null)[0]!), "no stale false flags in the stored definition");
});
// @relation(US-112-AC2, scope=range_end)
