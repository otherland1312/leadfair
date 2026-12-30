// @relation(US-112, REQ-F-011, scope=file)
// "Show if" rules and the topic flag as the console builder edits them.
// Pure and dependency-free (types only), so the console, the server and the phone share one rule
// model: the builder writes `showIf` conditions, the engine (index.ts) evaluates them on every device.
//
// One condition = "Show <this question> if <other question> is <value>". Several conditions on one
// question all have to hold (AND). Chains nest to any depth: a question shown by a question that is
// itself conditional is only visible while its whole chain is (depth >= 3 tested).
import type { Condition, Question, Questionnaire } from "@leadfair/domain";

/** How a condition on a question of this type is written (the editor offers dropdowns only). */
export type ConditionKind = "option" | "includes" | "boolean" | "answered";

export function conditionKind(q: Pick<Question, "type">): ConditionKind {
  switch (q.type) {
    case "single":
      return "option";
    case "multi":
      return "includes";
    case "boolean":
      return "boolean";
    default:
      return "answered";
  }
}

/** The values a condition on `q` can test (the dropdown); "answered" questions have one value. */
export function conditionValues(q: Pick<Question, "type" | "options">): string[] {
  const k = conditionKind(q);
  if (k === "option" || k === "includes") return [...(q.options ?? [])];
  if (k === "boolean") return ["true", "false"];
  return ["*"];
}

/** Build the stored condition for "if <q> is <value>" (value as the dropdown gives it). */
export function makeCondition(q: Pick<Question, "id" | "type">, value: string): Condition {
  const k = conditionKind(q);
  if (k === "includes") return { question: q.id, includes: value };
  if (k === "boolean") return { question: q.id, equals: value === "true" };
  if (k === "option") return { question: q.id, equals: value };
  return { question: q.id };
}

/** The dropdown value of a stored condition (inverse of makeCondition). */
export function conditionValue(c: Condition): string {
  if (c.includes !== undefined) return c.includes;
  if (typeof c.equals === "boolean") return c.equals ? "true" : "false";
  if (c.equals !== undefined) return c.equals;
  return "*";
}

export type RuleProblemCode =
  | "unknown_question" // the condition names a question that does not exist (any more)
  | "self" // a question cannot depend on itself
  | "later" // the condition names a question further down: staff would answer it after the question it shows
  | "value_unknown" // the value is not one of the question's choices (any more)
  | "wrong_kind"; // e.g. "is yes" on a choice question

export interface RuleProblem {
  /** the question that carries the rule */
  question: string;
  /** index of the condition in its showIf list */
  index: number;
  code: RuleProblemCode;
  /** the question the condition names */
  on: string;
}

/**
 * Problems the builder must show before saving. A questionnaire without problems never cycles:
 * every condition points to a question above it.
 */
export function ruleProblems(q: Pick<Questionnaire, "questions">): RuleProblem[] {
  const out: RuleProblem[] = [];
  const pos = new Map(q.questions.map((x, i) => [x.id, i]));
  q.questions.forEach((x, i) => {
    (x.showIf ?? []).forEach((c, index) => {
      const p = (code: RuleProblemCode) => out.push({ question: x.id, index, code, on: c.question });
      const target = q.questions[pos.get(c.question) ?? -1];
      if (c.question === x.id) return p("self");
      if (!target) return p("unknown_question");
      if ((pos.get(c.question) ?? 0) > i) return p("later");
      const k = conditionKind(target);
      if (k === "includes") {
        if (c.includes === undefined || c.equals !== undefined) return p("wrong_kind");
        if (!(target.options ?? []).includes(c.includes)) return p("value_unknown");
      } else if (k === "option") {
        if (typeof c.equals !== "string" || c.includes !== undefined) return p("wrong_kind");
        if (!(target.options ?? []).includes(c.equals)) return p("value_unknown");
      } else if (k === "boolean") {
        if (typeof c.equals !== "boolean" || c.includes !== undefined) return p("wrong_kind");
      } else if (c.equals !== undefined || c.includes !== undefined) return p("wrong_kind");
    });
  });
  return out;
}

/** Depth of a question in its rule chain: 0 = always shown, 1 = shown by an unconditional question, … */
export function ruleDepth(q: Pick<Questionnaire, "questions">, id: string): number {
  const byId = new Map(q.questions.map((x) => [x.id, x]));
  const seen = new Set<string>();
  const depth = (qid: string): number => {
    const x = byId.get(qid);
    if (!x || seen.has(qid)) return 0;
    seen.add(qid);
    const d = (x.showIf ?? []).reduce((m, c) => Math.max(m, 1 + depth(c.question)), 0);
    seen.delete(qid);
    return d;
  };
  return depth(id);
}

/** Questions a rule on `id` may name: the ones above it (never itself, never one below). */
export function ruleSources<Q extends Pick<Question, "id">>(questions: readonly Q[], id: string): Q[] {
  const i = questions.findIndex((x) => x.id === id);
  return i <= 0 ? [] : questions.slice(0, i);
}

/**
 * Keep rules consistent after an edit elsewhere: conditions on a removed question, on a choice that
 * no longer exists, or on a question that moved below are dropped (the builder says so).
 * Returns the cleaned questions and how many conditions were dropped.
 */
export function pruneRules<Q extends Question>(questions: readonly Q[]): { questions: Q[]; dropped: number } {
  const problems = ruleProblems({ questions: [...questions] });
  if (!problems.length) return { questions: [...questions], dropped: 0 };
  const bad = new Set(problems.map((p) => `${p.question}#${p.index}`));
  const out = questions.map((x) => {
    if (!x.showIf?.length) return x;
    const keep = x.showIf.filter((_, i) => !bad.has(`${x.id}#${i}`));
    const { showIf: _drop, ...rest } = x;
    return (keep.length ? { ...rest, showIf: keep } : rest) as Q;
  });
  return { questions: out, dropped: bad.size };
}

/** The topic flag (the conversation's intention) as a radio across questions: exactly one or none, single-choice only. */
export function setIntention<Q extends Question>(questions: readonly Q[], id: string | null): Q[] {
  return questions.map((x) => {
    const { intention: _old, ...rest } = x;
    return (id !== null && x.id === id && x.type === "single" ? { ...rest, intention: true } : rest) as Q;
  });
}

/** The questions that can carry the topic flag. */
export const intentionCandidates = <Q extends Pick<Question, "type">>(questions: readonly Q[]) =>
  questions.filter((x) => x.type === "single");
