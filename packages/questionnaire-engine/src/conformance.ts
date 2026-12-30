// @relation(US-112-AC1, scope=file)
// Shared conformance suite for the "show if" rules ([unit]). Every consumer of the rule
// model runs these cases: the engine itself (engine.test.ts), the console builder preview and the
// server write path (PUT /api/leads validate) import the same engine; the phone imports it in
// app/lead/[id].tsx. A case is (questionnaire, answers) -> the visible question ids and the
// required/important result. Add a case here whenever a rule bug is found on any side.
import type { Answers, Questionnaire } from "@leadfair/domain";

export interface ConformanceCase {
  name: string;
  questionnaire: Questionnaire;
  answers: Answers;
  visible: string[];
  missingRequired: string[];
  missingImportant: string[];
}

/** Depth-3 chain plus side branches, as the builder writes it. */
const chain: Questionnaire = {
  id: "conformance",
  title: "Conformance",
  questions: [
    {
      id: "interest",
      label: "Product interest",
      type: "single",
      options: ["Software", "Hardware", "Service"],
      required: true,
      intention: true,
    },
    {
      id: "users",
      label: "How many users?",
      type: "number",
      showIf: [{ question: "interest", equals: "Software" }],
      required: true,
    },
    {
      id: "cloud",
      label: "Cloud or on-premises?",
      type: "single",
      options: ["Cloud", "On-premises"],
      showIf: [{ question: "users" }],
    },
    {
      id: "region",
      label: "Data region",
      type: "single",
      options: ["EU", "US"],
      showIf: [{ question: "cloud", equals: "Cloud" }],
      important: true,
    },
    {
      id: "parts",
      label: "Which parts?",
      type: "multi",
      options: ["Drives", "Sensors"],
      showIf: [{ question: "interest", equals: "Hardware" }],
    },
    {
      id: "sensor_env",
      label: "Environment",
      type: "text",
      showIf: [{ question: "parts", includes: "Sensors" }],
      important: true,
    },
    { id: "budget", label: "Budget available?", type: "boolean" },
    {
      id: "budget_size",
      label: "Budget size",
      type: "number",
      showIf: [
        { question: "budget", equals: true },
        { question: "interest", equals: "Software" },
      ],
    },
  ],
  scoreRules: [],
};

export const CONFORMANCE_CASES: ConformanceCase[] = [
  {
    name: "nothing answered: only unconditional questions",
    questionnaire: chain,
    answers: {},
    visible: ["interest", "budget"],
    missingRequired: ["interest"],
    missingImportant: [],
  },
  {
    name: "depth 1: users shown for Software",
    questionnaire: chain,
    answers: { interest: "Software" },
    visible: ["interest", "users", "budget"],
    missingRequired: ["users"],
    missingImportant: [],
  },
  {
    name: "depth 2: 'is answered' on a number",
    questionnaire: chain,
    answers: { interest: "Software", users: 40 },
    visible: ["interest", "users", "cloud", "budget"],
    missingRequired: [],
    missingImportant: [],
  },
  {
    name: "depth 3: region for Cloud",
    questionnaire: chain,
    answers: { interest: "Software", users: 40, cloud: "Cloud" },
    visible: ["interest", "users", "cloud", "region", "budget"],
    missingRequired: [],
    missingImportant: ["region"],
  },
  {
    name: "a hidden parent hides the whole chain",
    questionnaire: chain,
    answers: { interest: "Hardware", users: 40, cloud: "Cloud", region: "EU" },
    visible: ["interest", "parts", "budget"],
    missingRequired: [],
    missingImportant: [],
  },
  {
    name: "multi includes",
    questionnaire: chain,
    answers: { interest: "Hardware", parts: ["Drives", "Sensors"] },
    visible: ["interest", "parts", "sensor_env", "budget"],
    missingRequired: [],
    missingImportant: ["sensor_env"],
  },
  {
    name: "multi without the value",
    questionnaire: chain,
    answers: { interest: "Hardware", parts: ["Drives"] },
    visible: ["interest", "parts", "budget"],
    missingRequired: [],
    missingImportant: [],
  },
  {
    name: "AND of two conditions, one false",
    questionnaire: chain,
    answers: { interest: "Service", budget: true },
    visible: ["interest", "budget"],
    missingRequired: [],
    missingImportant: [],
  },
  {
    name: "AND of two conditions, both true",
    questionnaire: chain,
    answers: { interest: "Software", users: 3, budget: true },
    visible: ["interest", "users", "cloud", "budget", "budget_size"],
    missingRequired: [],
    missingImportant: [],
  },
  {
    name: "boolean false is an answer, not a match for 'is yes'",
    questionnaire: chain,
    answers: { interest: "Software", users: 3, budget: false },
    visible: ["interest", "users", "cloud", "budget"],
    missingRequired: [],
    missingImportant: [],
  },
  {
    name: "an empty text does not count as answered",
    questionnaire: chain,
    answers: { interest: "Software", users: "" as unknown as number },
    visible: ["interest", "users", "budget"],
    missingRequired: ["users"],
    missingImportant: [],
  },
];

export interface EngineUnderTest {
  visibleQuestions(q: Questionnaire, a: Answers): { id: string }[];
  validate(q: Questionnaire, a: Answers): { missingRequired: string[]; missingImportant: string[] };
}

/** Run every case against an engine; returns the failures (empty = conformant). */
export function runConformance(
  engine: EngineUnderTest,
  cases: readonly ConformanceCase[] = CONFORMANCE_CASES,
): string[] {
  const fails: string[] = [];
  for (const c of cases) {
    const vis = engine.visibleQuestions(c.questionnaire, c.answers).map((x) => x.id);
    const v = engine.validate(c.questionnaire, c.answers);
    const eq = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
    if (!eq(vis, c.visible)) fails.push(`${c.name}: visible ${JSON.stringify(vis)} != ${JSON.stringify(c.visible)}`);
    if (!eq(v.missingRequired, c.missingRequired))
      fails.push(`${c.name}: required ${JSON.stringify(v.missingRequired)} != ${JSON.stringify(c.missingRequired)}`);
    if (!eq(v.missingImportant, c.missingImportant))
      fails.push(`${c.name}: important ${JSON.stringify(v.missingImportant)} != ${JSON.stringify(c.missingImportant)}`);
  }
  return fails;
}
