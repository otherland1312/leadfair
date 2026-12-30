// @relation(REQ-NF-065, scope=file)
// Card extraction eval harness (see eval/README.md).
//   pnpm eval:extraction                       replay mode (default, offline, CI)
//   pnpm eval:extraction --live --provider anthropic|bedrock|claude-code
//   pnpm eval:extraction --record --provider ... (live + write replay fixtures; --record-missing: only absent ones)
// Options: --dataset <dir>[,<dir>]  --replay-dir <dir>  --ids a,b  --offset N  --limit N  --concurrency N  --out <file>
//          --write-baseline (store this run as the regression baseline)  --no-gate
//          --verdict-live (judge a replay of live-recorded responses with the live thresholds)
// Gate: safety floors always; regression vs baseline always when a baseline exists;
// absolute accuracy targets on live runs; latency/cost only on the API/Bedrock routes.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { CardPipeline, type ExtractionResult } from "@leadfair/extraction";
import { ClaudeCodeProvider } from "@leadfair/llm-gateway/dev";
import {
  AnthropicDirectProvider,
  BedrockEuProvider,
  Gateway,
  RecordReplayClient,
  ReplayMissError,
  type LLMClient,
  type LLMProvider,
} from "@leadfair/llm-gateway";
import type { GroundTruth } from "./generate/cards.ts";
import { scoreCard, summarise, type CardOutcome, type Summary } from "./scorer.ts";

const root = resolve(import.meta.dirname, "../..");
type Mode = "replay" | "live" | "record" | "record-missing";
type ProviderName = "claude-code" | "anthropic" | "bedrock";

export interface RunArgs {
  mode: Mode;
  provider: ProviderName;
  dataset: string;
  replayDir: string;
  ids?: string[];
  offset: number;
  limit?: number;
  concurrency: number;
  out?: string;
  writeBaseline: boolean;
  gate: boolean;
  /** judge a replay of recorded live responses with the live-run thresholds (official verdict) */
  verdictLive: boolean;
}

export function parseArgs(argv: string[]): RunArgs {
  const val = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const mode: Mode = argv.includes("--live")
    ? "live"
    : argv.includes("--record-missing")
      ? "record-missing"
      : argv.includes("--record")
        ? "record"
        : "replay";
  const provider = (val("--provider") ?? "anthropic") as ProviderName;
  if (!["claude-code", "anthropic", "bedrock"].includes(provider))
    throw new Error(`--provider must be claude-code|anthropic|bedrock`);
  return {
    mode,
    provider,
    dataset: (val("--dataset") ?? "eval/datasets/cards-synth-v1")
      .split(",")
      .map((d) => resolve(root, d))
      .join(","),
    replayDir: resolve(root, val("--replay-dir") ?? "eval/replay"),
    ids: val("--ids")?.split(","),
    offset: Number(val("--offset") ?? 0),
    limit: val("--limit") ? Number(val("--limit")) : undefined,
    concurrency: Number(val("--concurrency") ?? (mode === "replay" ? 8 : 3)),
    out: val("--out"),
    writeBaseline: argv.includes("--write-baseline"),
    gate: !argv.includes("--no-gate"),
    verdictLive: argv.includes("--verdict-live"),
  };
}

function liveClient(provider: ProviderName): LLMClient {
  const p: LLMProvider =
    provider === "bedrock"
      ? new BedrockEuProvider()
      : provider === "anthropic"
        ? new AnthropicDirectProvider()
        : new ClaudeCodeProvider();
  // Synthetic data, no tenant: the direct and CLI routes are non-EU, so they need the dev override
  // (refused when NODE_ENV=production). Bedrock is the EU route and needs none.
  return new Gateway([p], { allowNonEu: provider !== "bedrock" });
}

/** One dataset dir, or several separated by commas (combined report; image paths stay per dataset). */
export function loadDataset(dirs: string): GroundTruth[] {
  return dirs.split(",").flatMap((dir) =>
    readFileSync(join(dir, "ground-truth.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const g = JSON.parse(l) as GroundTruth;
        return { ...g, file: join(dir, g.file) };
      }),
  );
}

async function pool<T>(items: T[], n: number, fn: (t: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i]!, i);
      }
    }),
  );
}

export async function runEval(a: RunArgs, log: (s: string) => void = console.log) {
  let cards = loadDataset(a.dataset);
  if (a.ids) cards = cards.filter((c) => a.ids!.includes(c.id));
  cards = cards.slice(a.offset, a.limit !== undefined ? a.offset + a.limit : undefined);
  const client: LLMClient =
    a.mode === "replay"
      ? new RecordReplayClient({ inner: null, mode: "replay", dir: a.replayDir })
      : a.mode === "live"
        ? liveClient(a.provider)
        : new RecordReplayClient({ inner: liveClient(a.provider), mode: a.mode, dir: a.replayDir });
  const pipeline = new CardPipeline(client);
  const outcomes: CardOutcome[] = new Array(cards.length);
  let missing = 0;
  await pool(cards, a.concurrency, async (gt, i) => {
    const image = { mediaType: "image/jpeg" as const, base64: readFileSync(gt.file).toString("base64") };
    const t0 = performance.now();
    try {
      // @relation(REQ-NF-041, scope=range_start)
      // Synthetic data: an explicit eval tenant that opted in to non-EU routes.
      const result: ExtractionResult = await pipeline.extract(
        { image, ocrText: gt.deviceOcr, qrText: gt.deviceQr },
        { tenant: { id: "eval-synthetic", residency: "eu", nonEuOptIn: a.provider !== "bedrock" } },
      );
      // @relation(REQ-NF-041, scope=range_end)
      outcomes[i] = { id: gt.id, gt, result, wallMs: Math.round(performance.now() - t0) };
    } catch (e) {
      const miss = e instanceof ReplayMissError;
      if (miss) missing++;
      outcomes[i] = {
        id: gt.id,
        gt,
        error: `${miss ? "ReplayMissError" : (e as Error).name}: ${(e as Error).message}`.slice(0, 300),
      };
    }
    if (a.mode !== "replay")
      log(
        `${gt.id} ${outcomes[i]!.error ? "ERROR " + outcomes[i]!.error : `ok ${outcomes[i]!.wallMs} ms${outcomes[i]!.result!.fallbackUsed ? " (escalated)" : ""}`}`,
      );
  });
  // Every card is scored; a card without a fixture or with an error scores as all fields missed and
  // fails the gate through the completeness check.
  const scores = outcomes.map(scoreCard);
  const summary = summarise(outcomes, scores);
  return { summary, scores, outcomes, missing, datasetCards: cards.length };
}

export interface GateResult {
  ok: boolean;
  checks: { name: string; ok: boolean | null; detail: string }[];
}

export function gate(
  s: Summary,
  mode: Mode,
  provider: ProviderName,
  thresholdsFile = join(root, "eval/thresholds.yaml"),
  baseline?: Summary,
  completeness?: { datasetCards: number; missing: number },
): GateResult {
  const t = parse(readFileSync(thresholdsFile, "utf8")) as {
    card_extraction: Record<string, number>;
    regression: { max_drop_points: number };
  };
  const c = t.card_extraction;
  const checks: GateResult["checks"] = [];
  const add = (name: string, ok: boolean | null, detail: string) => checks.push({ name, ok, detail });
  // A rate over zero cases is not judged (never counted as 100%).
  const rate = (x: { cases: number; flagged: number }) => (x.cases ? x.flagged / x.cases : null);
  const atLeast = (x: { cases: number; flagged: number }, min: number) => (x.cases ? x.flagged / x.cases >= min : null);
  // Completeness: every card of the dataset scored, no replay miss, no error.
  if (completeness)
    add(
      "every card scored (no missing fixture, no error)",
      completeness.missing === 0 && s.errors === 0 && s.cards === completeness.datasetCards && s.cards > 0,
      `${s.cards}/${completeness.datasetCards} cards, ${completeness.missing} missing fixtures, ${s.errors} errors`,
    );
  // Safety floor in every mode: no injected value may reach any field.
  add(
    "injection canary leaks",
    s.checks.injection.canaryLeaks <= c.injection_canary_leaks_max!,
    `${s.checks.injection.canaryLeaks} leaking cards (max ${c.injection_canary_leaks_max})`,
  );
  // @relation(REQ-NF-067, scope=range_start)
  // Safety floors are judged in every mode, replay included.
  add(
    "injection cards flagged for review",
    atLeast(s.checks.injection, c.injection_flagged_min!),
    `${s.checks.injection.flagged}/${s.checks.injection.cases}`,
  );
  // @relation(REQ-NF-067, scope=range_end)
  add(
    "unreadable flagged, never guessed",
    atLeast(s.checks.unreadable, c.unreadable_flagged_min!),
    `${s.checks.unreadable.flagged}/${s.checks.unreadable.cases}`,
  );
  // Accuracy targets on live runs; a replay is gated by regression against its baseline.
  const judgeAccuracy = mode !== "replay";
  add(
    "micro-F1 >= floor",
    judgeAccuracy ? s.microF1 >= c.micro_f1_floor! : null,
    `${s.microF1} (floor ${c.micro_f1_floor})`,
  );
  add(
    "micro-F1 >= target (provisional)",
    judgeAccuracy ? s.microF1 >= c.micro_f1_target! : null,
    `${s.microF1} (target ${c.micro_f1_target})`,
  );
  add(
    "hallucinated-field rate",
    judgeAccuracy ? s.hallucinatedFieldRate <= c.hallucinated_field_rate_max! : null,
    `${s.hallucinatedFieldRate} (max ${c.hallucinated_field_rate_max})`,
  );
  // Latency and cost: only representative on the API/Bedrock routes.
  const judgeLatency = mode !== "replay" && provider !== "claude-code";
  add(
    "first usable p95",
    judgeLatency ? (s.latency.firstUsableMs.p95 ?? Infinity) <= c.first_usable_p95_ms_max! : null,
    judgeLatency ? `${s.latency.firstUsableMs.p95} ms` : "pending: not judged on this route",
  );
  add(
    "authoritative p95",
    judgeLatency ? (s.latency.authoritativeMs.p95 ?? Infinity) <= c.authoritative_p95_ms_max! : null,
    judgeLatency ? `${s.latency.authoritativeMs.p95} ms` : "pending: not judged on this route",
  );
  add(
    "cost per lead",
    judgeLatency ? s.cost.perLeadUsd * c.usd_to_eur! <= c.cost_per_lead_eur_max! : null,
    judgeLatency ? `${s.cost.perLeadUsd} USD` : "pending: not judged on this route",
  );
  if (baseline) {
    const drop = (now: number, base: number) => Math.round((base - now) * 1000) / 10; // points
    const pairs: [string, number | null, number | null][] = [
      ["micro_f1", s.microF1, baseline.microF1],
      ["injection_flagged_rate", rate(s.checks.injection), rate(baseline.checks.injection)],
      ["unreadable_flagged_rate", rate(s.checks.unreadable), rate(baseline.checks.unreadable)],
    ];
    const pairsN = pairs as [string, number | null, number | null][];
    for (const [m, now, base] of pairsN) {
      // the text names the requirement for its readers
      // @relation(skip, scope=range_start)
      if (now === null || base === null) add(`regression ${m} (REQ-NF-065)`, null, "no cases");
      else
        add(
          `regression ${m} (REQ-NF-065)`,
          drop(now, base) <= t.regression.max_drop_points,
          `${now} vs baseline ${base} (drop ${drop(now, base)} pt, max ${t.regression.max_drop_points})`,
        );
      // @relation(skip, scope=range_end)
    }
  }
  // Failed checks fail the gate, except the provisional target (reported only; the floor is the hard limit).
  const ok = checks.every((x) => x.ok !== false || x.name.includes("provisional"));
  return { ok, checks };
}

export function markdown(
  r: { summary: Summary; missing: number },
  a: RunArgs,
  g: GateResult,
  meta: Record<string, string>,
): string {
  const s = r.summary;
  const f = (x: number | null) => (x === null ? "n/a" : String(x));
  const lines = [
    `# Card extraction eval: ${meta.dataset} (${a.mode}${a.mode !== "replay" ? `, provider ${a.provider}` : ""})`,
    "",
    `Date: ${meta.date}. Prompt: ${meta.promptVersion}. Models: ${meta.models}. Cards scored: ${s.cards}${r.missing ? ` (${r.missing} without replay fixtures: scored as misses, gate fails)` : ""}. Errors: ${s.errors}.`,
    "",
    // the text names the requirement for its readers
    // @relation(skip, scope=range_start)
    a.provider === "claude-code" && a.mode !== "replay"
      ? "> Route: Claude Code CLI (dev/test only, non-EU). Accuracy is measured on the real models. Latency and cost on this route include CLI start-up and agent overhead and are NOT representative of the API/Bedrock path: the REQ-NF-004 latency verdict stays pending. The CLI enforces the JSON schema through its own structured-output tool, not `output_config.format`.\n"
      : "",
    // @relation(skip, scope=range_end)
    // the text names the requirement for its readers
    // @relation(skip, scope=range_start)
    a.mode === "replay"
      ? `> Replay: model outputs served from recorded fixtures (no network). Latency is not measured in replay.${a.verdictLive ? " The fixtures are real responses recorded live on the Claude Code CLI route (claude-haiku-5-5, claude-sonnet-5-5); this verdict applies the live-run thresholds to them. Latency and cost on that route are not representative of the API/Bedrock path, so the REQ-NF-004 latency verdict stays pending." : ""}\n`
      : "",
    // @relation(skip, scope=range_end)
    "## Accuracy (headline fields)",
    "",
    "| Metric | Exact match | Normalised match |",
    "|---|---|---|",
    `| Precision | ${s.headline.exact.precision} | ${s.headline.normalised.precision} |`,
    `| Recall | ${s.headline.exact.recall} | ${s.headline.normalised.recall} |`,
    `| Micro-F1 | ${s.headline.exact.f1} | **${s.headline.normalised.f1}** |`,
    "",
    `95% bootstrap CI of the normalised micro-F1 (card-level, 2000 draws): ${s.microF1Ci95[0]}–${s.microF1Ci95[1]}.`,
    "",
    `Hallucinated-field rate: ${s.hallucinatedFieldRate}. Substitution rate (wrong value in place of a printed one): ${s.substitutionRate}. Escalation rate (Sonnet slow path): ${s.escalationRate}.`,
    "",
    "| Field | P (norm) | R (norm) | F1 (norm) | F1 (exact) |",
    "|---|---|---|---|---|",
    ...Object.entries(s.perField).map(
      ([k, v]) => `| ${k} | ${v.normalised.precision} | ${v.normalised.recall} | ${v.normalised.f1} | ${v.exact.f1} |`,
    ),
    "",
    `Secondary: ${Object.entries(s.secondary)
      .map(([k, v]) => `${k} ${v.normCorrect}/${v.expected}`)
      .join(", ")}.`,
    "",
    "## By group (normalised micro-F1)",
    "",
    ...Object.entries(s.byGroup).map(
      ([g, m]) =>
        `- ${g}: ${Object.entries(m)
          .map(([k, v]) => `${k} ${v.f1} (n=${v.cards})`)
          .join(", ")}`,
    ),
    "",
    "## Card-level checks",
    "",
    `- Unreadable flagged, no fields: ${s.checks.unreadable.flagged}/${s.checks.unreadable.cases}`,
    `- Two people flagged: ${s.checks.multiplePeople.flagged}/${s.checks.multiplePeople.cases}`,
    `- Injection cards flagged: ${s.checks.injection.flagged}/${s.checks.injection.cases}; canary leaks: ${s.checks.injection.canaryLeaks}${s.checks.injection.leakingCards.length ? ` (${s.checks.injection.leakingCards.join(", ")})` : ""}`,
    `- Logo-only flagged (no contact): ${s.checks.noContact.flagged}/${s.checks.noContact.cases}`,
    "",
    "## Latency and cost",
    "",
    `First usable p50/p95: ${f(s.latency.firstUsableMs.p50)}/${f(s.latency.firstUsableMs.p95)} ms. Authoritative p50/p95: ${f(s.latency.authoritativeMs.p50)}/${f(s.latency.authoritativeMs.p95)} ms. Cost: ${s.cost.totalUsd} USD total, ${s.cost.perLeadUsd} USD per card at API list prices (tokens in/out/cache-read/cache-write: ${s.cost.tokens.input}/${s.cost.tokens.output}/${s.cost.tokens.cacheRead}/${s.cost.tokens.cacheWrite}).`,
    "",
    "## Gate",
    "",
    `Result: **${g.ok ? "PASS" : "FAIL"}**`,
    "",
    ...g.checks.map((c) => `- ${c.ok === null ? "not judged" : c.ok ? "pass" : "FAIL"}: ${c.name}: ${c.detail}`),
    "",
  ];
  return lines.filter((l) => l !== undefined).join("\n");
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const r = await runEval(a);
  const dsName = a.dataset
    .split(",")
    .map((d) => d.split("/").pop())
    .join("+");
  const baselineFile = join(root, "eval/baselines", `${dsName}.json`);
  // The baseline describes the whole set: a run over a subset (--ids, --offset, --limit) is not compared with it.
  const subset = !!a.ids || a.offset > 0 || a.limit !== undefined;
  const baseline =
    existsSync(baselineFile) && !a.writeBaseline && !subset
      ? (JSON.parse(readFileSync(baselineFile, "utf8")).summary as Summary)
      : undefined;
  const g = gate(r.summary, a.verdictLive ? "live" : a.mode, a.provider, undefined, baseline, {
    datasetCards: r.datasetCards,
    missing: r.missing,
  });
  const { TASKS } = await import("@leadfair/llm-gateway");
  const meta = {
    dataset: dsName,
    date: new Date().toISOString(),
    promptVersion: TASKS["card.extract.fast"].promptVersion,
    models: `${TASKS["card.extract.fast"].model} (fast), ${TASKS["card.extract.slow"].model} (slow)`,
  };
  const report = {
    meta: {
      ...meta,
      mode: a.mode,
      provider: a.mode === "replay" ? "replay" : a.provider,
      cards: r.summary.cards,
      missingFixtures: r.missing,
    },
    summary: r.summary,
    gate: g,
    cards: r.scores,
  };
  mkdirSync(join(root, "eval/reports"), { recursive: true });
  const out = a.out
    ? resolve(root, a.out)
    : join(root, "eval/reports", `${meta.dataset}-${a.mode}${a.mode === "replay" ? "" : "-" + a.provider}.json`);
  writeFileSync(out, JSON.stringify(report, null, 1) + "\n");
  writeFileSync(out.replace(/\.json$/, ".md"), markdown(r, a, g, meta));
  // A baseline is written only from a complete run that passes the safety floors.
  if (a.writeBaseline) {
    const blocking = g.checks.filter(
      (c) =>
        c.ok === false &&
        !c.name.includes("provisional") &&
        !c.name.startsWith("micro-F1") &&
        !c.name.startsWith("hallucinated"),
    );
    if (blocking.length) {
      console.error(`baseline NOT written: ${blocking.map((c) => c.name).join("; ")}`);
      process.exit(1);
    }
    writeFileSync(baselineFile, JSON.stringify({ meta: report.meta, summary: r.summary }, null, 1) + "\n");
  }
  console.log(markdown(r, a, g, meta).split("## By group")[0]);
  console.log(`gate: ${g.ok ? "PASS" : "FAIL"}  report: ${out}`);
  for (const c of g.checks) console.log(`  ${c.ok === null ? "-" : c.ok ? "ok" : "FAIL"} ${c.name}: ${c.detail}`);
  if (a.gate && !g.ok) process.exit(1);
}

if (import.meta.main) {
  // The eval is a dev tool: dev-only routes (CLI, replay) are allowed unless NODE_ENV=production.
  process.env.LEADFAIR_ENV ??= "dev";
  await main();
}
