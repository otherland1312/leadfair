// @relation(US-112-AC1, scope=file)
// The console builder checks rules with the very module it bundles
// (the entry wizard.tsx imports), against the shared conformance questionnaires.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ruleProblems, setIntention } from "@leadfair/questionnaire-engine/rules";
import { CONFORMANCE_CASES, runConformance, validate, visibleQuestions } from "@leadfair/questionnaire-engine";

// @relation(US-112-AC1, scope=range_start)
test("the console's rule module accepts every conformance questionnaire and the engine passes the cases", () => {
  assert.match(
    readFileSync(join(import.meta.dirname, "wizard.tsx"), "utf8"),
    /from "@leadfair\/questionnaire-engine\/rules"/,
  );
  for (const c of CONFORMANCE_CASES) assert.deepEqual(ruleProblems(c.questionnaire), [], c.name);
  assert.deepEqual(runConformance({ visibleQuestions, validate }), []);
  // a rule pointing down is what the builder refuses, the server refuses it too (tests/setup/questionnaire.int.test.ts)
  const q = CONFORMANCE_CASES[0]!.questionnaire;
  const swapped = { ...q, questions: [q.questions[1]!, q.questions[0]!, ...q.questions.slice(2)] };
  assert.equal(ruleProblems(swapped)[0]?.code, "later");
  assert.equal(setIntention(q.questions, "cloud").filter((x) => x.intention).length, 1);
});
// @relation(US-112-AC1, scope=range_end)
