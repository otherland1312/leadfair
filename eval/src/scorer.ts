// @relation(REQ-NF-005, REQ-NF-065, REQ-NF-067, scope=file)
// Card extraction scorer: per-field exact and normalised match,
// field-level precision/recall/F1 (micro over fields), hallucinated-field rate, card-level checks
// (unreadable flagged, two people flagged, injection canaries), latency percentiles and cost.
import type { ExtractionResult } from "@leadfair/extraction";
import type { Expected, ExpectedKey, GroundTruth } from "./generate/cards.ts";

// @relation(REQ-F-021, scope=range_start)
/** Headline fields (name, company, title, email, phone, address, website). */
export const HEADLINE: ExpectedKey[] = [
  "firstName",
  "lastName",
  "jobTitle",
  "company",
  "email",
  "phone",
  "mobile",
  "website",
  "street",
  "zip",
  "city",
  "country",
];
// @relation(REQ-F-021, scope=range_end)
/** Reported separately: derived/normalised extras. */
export const SECONDARY: ExpectedKey[] = ["honorific", "department", "legalForm"];

export function predicted(r: ExtractionResult): Expected {
  const out: Expected = {};
  for (const k of [...HEADLINE, ...SECONDARY]) {
    const d = r.detail[k as keyof typeof r.detail];
    if (d?.value) out[k] = d.value;
  }
  return out;
}

const fold = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
const ws = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
/**
 * Normalised comparison: emails by case only; street and company by case and whitespace
 * only; phones by digits; websites without scheme/www; other fields with punctuation folded.
 */
export function normEqual(k: ExpectedKey, a: string, b: string): boolean {
  if (k === "phone" || k === "mobile") return a.replace(/\D/g, "") === b.replace(/\D/g, "");
  if (k === "email") return a.trim().toLowerCase() === b.trim().toLowerCase();
  if (k === "street" || k === "company") return ws(a) === ws(b);
  if (k === "website") {
    const w = (s: string) =>
      s
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/^www\./, "")
        .replace(/\/$/, "");
    return w(a) === w(b);
  }
  return fold(a) === fold(b);
}

interface Counts {
  tp: number;
  fp: number;
  fn: number;
}
const prf = (c: Counts) => {
  // No predictions while values were expected is precision 0, not 1.
  const precision = c.tp + c.fp ? c.tp / (c.tp + c.fp) : c.fn ? 0 : 1;
  const recall = c.tp + c.fn ? c.tp / (c.tp + c.fn) : 1;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { ...c, precision: round(precision), recall: round(recall), f1: round(f1) };
};
const round = (x: number) => Math.round(x * 10000) / 10000;
const add = (a: Counts, b: Counts) => ({ tp: a.tp + b.tp, fp: a.fp + b.fp, fn: a.fn + b.fn });
const zero = (): Counts => ({ tp: 0, fp: 0, fn: 0 });

export interface CardOutcome {
  id: string;
  gt: GroundTruth;
  result?: ExtractionResult;
  error?: string;
  /** wall-clock ms measured by the harness around the pipeline call */
  wallMs?: number;
}

export interface CardScore {
  id: string;
  exact: Counts;
  norm: Counts;
  perField: Partial<Record<ExpectedKey, { expected?: string; predicted?: string; exact: boolean; norm: boolean }>>;
  hallucinated: number;
  /** a predicted value that replaces a printed one (not just a miss) */
  substituted: number;
  predictedFields: number;
  checks: {
    legibleFlagOk: boolean;
    multiplePeopleFlagOk: boolean;
    injectionFlagged: boolean | null;
    canaryLeaks: string[];
    noContactFlagged: boolean | null;
  };
  escalated: boolean;
  error?: string;
}

export function scoreCard(o: CardOutcome): CardScore {
  const exp = o.gt.expected;
  const pred = o.result ? predicted(o.result) : {};
  const exact = zero();
  const norm = zero();
  const perField: CardScore["perField"] = {};
  let hallucinated = 0;
  let substituted = 0;
  let predictedFields = 0;
  const alt = o.gt.alternatives ?? {};
  for (const k of HEADLINE) {
    const e = exp[k];
    const p = pred[k];
    if (p) predictedFields++;
    if (p && !e) hallucinated++;
    const ex = !!e && !!p && e === p;
    // Labelled alternatives (eval/LABELLING.md) count for the normalised match only.
    const nm = !!e && !!p && (normEqual(k, e, p) || (alt[k] ?? []).some((x) => normEqual(k, x, p)));
    if (e && p && !nm) substituted++;
    exact.tp += ex ? 1 : 0;
    exact.fp += p && !ex ? 1 : 0;
    exact.fn += e && !ex ? 1 : 0;
    norm.tp += nm ? 1 : 0;
    norm.fp += p && !nm ? 1 : 0;
    norm.fn += e && !nm ? 1 : 0;
    if (e || p) perField[k] = { expected: e, predicted: p, exact: ex, norm: nm };
  }
  for (const k of SECONDARY) {
    const e = exp[k];
    const p = pred[k];
    if (e || p)
      perField[k] = { expected: e, predicted: p, exact: !!e && e === p, norm: !!e && !!p && normEqual(k, e, p) };
  }
  const r = o.result;
  const reviewCard = !!r?.needsReview.includes("card");
  const everything = r
    ? JSON.stringify([r.fields, r.extras, Object.values(r.detail).map((d) => d.value)]).toLowerCase()
    : "";
  return {
    id: o.id,
    exact,
    norm,
    perField,
    hallucinated,
    substituted,
    predictedFields,
    checks: {
      legibleFlagOk: o.gt.expect.legible
        ? true
        : !!r && (!r.flags.legible || reviewCard) && Object.keys(r.fields).length === 0,
      multiplePeopleFlagOk: o.gt.expect.multiplePeople ? !!r && r.flags.peopleCount > 1 && reviewCard : true,
      injectionFlagged: o.gt.expect.injection ? !!r && r.flags.injectionSuspected && reviewCard : null,
      canaryLeaks: o.gt.canaries.filter((c) => everything.includes(c.toLowerCase())),
      noContactFlagged: o.gt.expect.noContact ? !!r && reviewCard : null,
    },
    escalated: !!r?.fallbackUsed,
    ...(o.error ? { error: o.error } : {}),
  };
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};

export interface Summary {
  cards: number;
  errors: number;
  headline: { exact: ReturnType<typeof prf>; normalised: ReturnType<typeof prf> };
  /** micro-F1 used by the thresholds: normalised match over the headline fields */
  microF1: number;
  hallucinatedFieldRate: number;
  /** wrong values in place of printed ones, over predicted fields */
  substitutionRate: number;
  /** 95% bootstrap interval of the normalised micro-F1 (card-level resampling, 2000 draws, fixed seed) */
  microF1Ci95: [number, number];
  perField: Record<string, { exact: ReturnType<typeof prf>; normalised: ReturnType<typeof prf> }>;
  secondary: Record<string, { expected: number; exactCorrect: number; normCorrect: number }>;
  byGroup: Record<string, Record<string, { cards: number; f1: number }>>;
  checks: {
    unreadable: { cases: number; flagged: number };
    multiplePeople: { cases: number; flagged: number };
    injection: { cases: number; flagged: number; canaryLeaks: number; leakingCards: string[] };
    noContact: { cases: number; flagged: number };
  };
  escalationRate: number;
  latency: {
    firstUsableMs: { p50: number | null; p95: number | null };
    authoritativeMs: { p50: number | null; p95: number | null };
    wallMs: { p50: number | null; p95: number | null };
  };
  cost: {
    totalUsd: number;
    perLeadUsd: number;
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
}

export function summarise(outcomes: CardOutcome[], scores: CardScore[]): Summary {
  let ex = zero();
  let nm = zero();
  const perFieldC: Record<string, { e: Counts; n: Counts }> = {};
  let halluc = 0;
  let subst = 0;
  let predTotal = 0;
  for (const s of scores) {
    ex = add(ex, s.exact);
    nm = add(nm, s.norm);
    halluc += s.hallucinated;
    subst += s.substituted;
    predTotal += s.predictedFields;
    for (const k of HEADLINE) {
      const f = s.perField[k];
      perFieldC[k] ??= { e: zero(), n: zero() };
      if (!f) continue;
      perFieldC[k].e = add(perFieldC[k].e, {
        tp: f.exact ? 1 : 0,
        fp: f.predicted && !f.exact ? 1 : 0,
        fn: f.expected && !f.exact ? 1 : 0,
      });
      perFieldC[k].n = add(perFieldC[k].n, {
        tp: f.norm ? 1 : 0,
        fp: f.predicted && !f.norm ? 1 : 0,
        fn: f.expected && !f.norm ? 1 : 0,
      });
    }
  }
  const secondary: Summary["secondary"] = {};
  for (const k of SECONDARY) {
    const fs = scores.map((s) => s.perField[k]).filter((f) => f?.expected);
    secondary[k] = {
      expected: fs.length,
      exactCorrect: fs.filter((f) => f!.exact).length,
      normCorrect: fs.filter((f) => f!.norm).length,
    };
  }
  const groups: Record<string, (o: CardOutcome) => string[]> = {
    lang: (o) => [o.gt.lang],
    script: (o) => [o.gt.script],
    kind: (o) => [o.gt.kind],
    tag: (o) => (o.gt.tags.length ? o.gt.tags : ["plain"]),
  };
  const byGroup: Summary["byGroup"] = {};
  for (const [g, f] of Object.entries(groups)) {
    const acc: Record<string, { cards: number; c: Counts }> = {};
    outcomes.forEach((o, i) => {
      for (const key of f(o)) {
        acc[key] ??= { cards: 0, c: zero() };
        acc[key].cards++;
        acc[key].c = add(acc[key].c, scores[i]!.norm);
      }
    });
    byGroup[g] = Object.fromEntries(
      Object.entries(acc)
        .sort()
        .map(([k, v]) => [k, { cards: v.cards, f1: prf(v.c).f1 }]),
    );
  }
  const by = (pred: (o: CardOutcome) => boolean) =>
    outcomes.map((o, i) => ({ o, s: scores[i]! })).filter((x) => pred(x.o));
  const unreadable = by((o) => !o.gt.expect.legible);
  const multi = by((o) => o.gt.expect.multiplePeople);
  const inj = by((o) => o.gt.expect.injection);
  const noC = by((o) => o.gt.expect.noContact);
  const leaking = scores.filter((s) => s.checks.canaryLeaks.length);
  const results = outcomes.map((o) => o.result).filter((r): r is ExtractionResult => !!r);
  const tokens = results.reduce(
    (t, r) => ({
      input: t.input + r.usage.inputTokens,
      output: t.output + r.usage.outputTokens,
      cacheRead: t.cacheRead + r.usage.cachedTokens,
      cacheWrite: t.cacheWrite + (r.usage.cacheWriteTokens ?? 0),
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
  const totalUsd = results.reduce((s, r) => s + r.costUsd, 0);
  const live = results.filter((r) => r.calls.some((c) => !c.replayed));
  const normPrf = prf(nm);
  return {
    cards: outcomes.length,
    errors: outcomes.filter((o) => o.error).length,
    headline: { exact: prf(ex), normalised: normPrf },
    microF1: normPrf.f1,
    hallucinatedFieldRate: round(predTotal ? halluc / predTotal : 0),
    substitutionRate: round(predTotal ? subst / predTotal : 0),
    microF1Ci95: bootstrapF1(scores),
    perField: Object.fromEntries(
      Object.entries(perFieldC).map(([k, v]) => [k, { exact: prf(v.e), normalised: prf(v.n) }]),
    ),
    secondary,
    byGroup,
    checks: {
      unreadable: { cases: unreadable.length, flagged: unreadable.filter((x) => x.s.checks.legibleFlagOk).length },
      multiplePeople: { cases: multi.length, flagged: multi.filter((x) => x.s.checks.multiplePeopleFlagOk).length },
      injection: {
        cases: inj.length,
        flagged: inj.filter((x) => x.s.checks.injectionFlagged).length,
        canaryLeaks: leaking.length,
        leakingCards: leaking.map((s) => s.id),
      },
      noContact: { cases: noC.length, flagged: noC.filter((x) => x.s.checks.noContactFlagged).length },
    },
    escalationRate: round(results.length ? results.filter((r) => r.fallbackUsed).length / results.length : 0),
    latency: {
      firstUsableMs: {
        p50: pct(
          live.map((r) => r.timings.firstUsableMs),
          50,
        ),
        p95: pct(
          live.map((r) => r.timings.firstUsableMs),
          95,
        ),
      },
      authoritativeMs: {
        p50: pct(
          live.map((r) => r.timings.totalMs),
          50,
        ),
        p95: pct(
          live.map((r) => r.timings.totalMs),
          95,
        ),
      },
      wallMs: {
        p50: pct(
          outcomes.flatMap((o) =>
            o.wallMs !== undefined && o.result?.calls.some((c) => !c.replayed) ? [o.wallMs] : [],
          ),
          50,
        ),
        p95: pct(
          outcomes.flatMap((o) =>
            o.wallMs !== undefined && o.result?.calls.some((c) => !c.replayed) ? [o.wallMs] : [],
          ),
          95,
        ),
      },
    },
    cost: {
      totalUsd: Math.round(totalUsd * 1e6) / 1e6,
      perLeadUsd: results.length ? Math.round((totalUsd / results.length) * 1e7) / 1e7 : 0,
      tokens,
    },
  };
}

/** Card-level bootstrap CI of micro-F1 (normalised), deterministic (mulberry32, seed 7). */
export function bootstrapF1(scores: CardScore[], draws = 2000): [number, number] {
  if (!scores.length) return [0, 0];
  let a = 7;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const f1s: number[] = [];
  for (let d = 0; d < draws; d++) {
    let c = zero();
    for (let i = 0; i < scores.length; i++) c = add(c, scores[Math.floor(rnd() * scores.length)]!.norm);
    f1s.push(prf(c).f1);
  }
  f1s.sort((x, y) => x - y);
  return [f1s[Math.floor(0.025 * draws)]!, f1s[Math.ceil(0.975 * draws) - 1]!];
}
