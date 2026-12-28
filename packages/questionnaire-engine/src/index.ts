// Questionnaire engine: runs on device and on the server (ADR-001).
import type { Answers, AnswerValue, Condition, Question, Questionnaire, Lead } from "@leadfair/domain";

function matches(c: { equals?: string | boolean; includes?: string }, v: AnswerValue | undefined): boolean {
  if (v === undefined) return false;
  if (c.includes !== undefined) return Array.isArray(v) && v.includes(c.includes);
  if (c.equals !== undefined) return Array.isArray(v) ? false : v === c.equals;
  return isAnswered(v);
}

function isAnswered(v: AnswerValue | undefined): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === "string") return v.trim() !== "";
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

/**
 * REQ-F-011: a question is visible when all its conditions hold AND every question it
 * depends on is itself visible. That gives arbitrary nesting depth.
 */
export function visibleQuestions(q: Questionnaire, answers: Answers): Question[] {
  const byId = new Map(q.questions.map((x) => [x.id, x]));
  const memo = new Map<string, boolean>();
  const visit = (id: string, stack: Set<string>): boolean => {
    if (memo.has(id)) return memo.get(id)!;
    const question = byId.get(id);
    if (!question) return false;
    if (stack.has(id)) throw new Error(`cyclic showIf at ${id}`);
    stack.add(id);
    const ok = (question.showIf ?? []).every(
      (c: Condition) => visit(c.question, stack) && matches(c, answers[c.question]),
    );
    stack.delete(id);
    memo.set(id, ok);
    return ok;
  };
  return q.questions.filter((x) => visit(x.id, new Set()));
}

export interface Validation {
  missingRequired: string[]; // blocks completion and export
  missingImportant: string[]; // warns only
  canComplete: boolean;
}

/** REQ-F-012: required blocks completion; important only warns. Hidden questions never block. */
export function validate(q: Questionnaire, answers: Answers): Validation {
  const visible = visibleQuestions(q, answers);
  const missingRequired = visible.filter((x) => x.required && !isAnswered(answers[x.id])).map((x) => x.id);
  const missingImportant = visible.filter((x) => x.important && !isAnswered(answers[x.id])).map((x) => x.id);
  return { missingRequired, missingImportant, canComplete: missingRequired.length === 0 };
}

/** Answers to hidden questions are dropped so stale branches never reach the CRM. */
export function effectiveAnswers(q: Questionnaire, answers: Answers): Answers {
  const visible = new Set(visibleQuestions(q, answers).map((x) => x.id));
  return Object.fromEntries(Object.entries(answers).filter(([k]) => visible.has(k)));
}

/** REQ-F-040: rule-based score, clamped to 0..100. REQ-F-043: a human override wins. */
export function score(
  q: Questionnaire,
  lead: Pick<Lead, "answers" | "scoreOverride">,
): {
  score: number;
  computed: number;
  overridden: boolean;
} {
  const answers = effectiveAnswers(q, lead.answers);
  const raw = q.scoreRules.reduce((sum, r) => (matches(r, answers[r.question]) ? sum + r.points : sum), 0);
  const computed = Math.max(0, Math.min(100, raw));
  if (lead.scoreOverride) return { score: lead.scoreOverride.score, computed, overridden: true };
  return { score: computed, computed, overridden: false };
}

/** Human-readable summary of answers, used for the CRM note. */
export function answerSummary(q: Questionnaire, answers: Answers): string {
  const eff = effectiveAnswers(q, answers);
  return visibleQuestions(q, eff)
    .filter((x) => isAnswered(eff[x.id]))
    .map((x) => {
      const v = eff[x.id];
      const s = Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? (v ? "yes" : "no") : String(v);
      return `${x.label}: ${s}`;
    })
    .join("\n");
}

// US-112: the builder's rule model and the shared conformance suite
export * from "./rules.ts";
export * from "./conformance.ts";
