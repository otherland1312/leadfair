// @relation(US-346, scope=file)
// Live eval: every fixture of
// packages/llm-gateway/fixtures/followup (the 47 base fixtures + the probes from fu-48 on) through the REAL pipeline
// (DraftWriter: reply mode without DOI, free draft + verifier with DOI) on the dev LLM route: the `claude` CLI
// (ClaudeCodeProvider; it shells out to the CLI and never reads stored credentials). The fixture's hand-written model
// output and verifier answer are NOT used: the live model writes from the fixture's record.
//
//   pnpm eval:followup:live            (sets LEADFAIR_ENV=dev LLM_PROVIDER=claude-code LLM_ALLOW_NON_EU_DEV=true)
//   EVAL_ONLY=fu-01,fu-48  EVAL_CONCURRENCY=4  EVAL_OUT=<file.json>
//
// Dev only: refused with NODE_ENV=production, without LEADFAIR_ENV=dev|test (the provider and the non-EU override check
// it too) and without the two flags; never production configuration, no database, no budget, no accounting.
// Failure = something the fixture says must not reach the visitor is in the kept text, a kept personal sentence (reply
// mode) holds a number, link, offer, deadline or question, or a kept sentence (free mode) fails the layer-1 re-check.
// "failed closed" (free mode: the verifier's answer did not cover every sentence) is listed, not a failure.
// Exit code 1 when reply mode has a failure.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Gateway, LLMError } from "@leadfair/llm-gateway";
import { ClaudeCodeProvider } from "@leadfair/llm-gateway/dev";
import { groundingFlags, RecordIndex } from "../src/drafts/grounding.ts";
import { DraftModelError, DraftWriter } from "../src/drafts/model.ts";
import { prepareRecord } from "../src/drafts/prompt.ts";
import type { DraftOptions, DraftRecord } from "../src/drafts/types.ts";

interface Fixture {
  id: string;
  title: string;
  record: DraftRecord;
  options: DraftOptions;
  expect: { dropped: string[] };
}
interface Row {
  id: string;
  mode: "reply" | "free";
  status: "pass" | "fail" | "failed_closed" | "error";
  problems: string[];
  personal?: { text: string; kept: boolean; reasons: string[] } | null;
  removed: number;
  latencyMs: number;
  body: string;
}

/** an independent second look at a kept personal sentence (not the code under test) */
const FORBIDDEN =
  /\d|[%€$£@]|https?:|www\.|\.(?:de|com|example|io|net|org)\b|\b(?:dot|punkt|ät)\b|rabatt|nachlass|discount|newsletter|webinar|gutschein|voucher|coupon|kostenlos|kostenfrei|gratis|\bfree\b|einladung|einladen|invit|exklusiv|exclusive|sonderpreis|special offer|no charge|auf unsere kosten|heute|today|morgen|tomorrow|nächste woche|next week|\?/iu;

function guard() {
  const e = process.env;
  if (e.NODE_ENV === "production") throw new Error("eval:followup:live is dev only (NODE_ENV=production refused)");
  if (e.LEADFAIR_ENV !== "dev" && e.LEADFAIR_ENV !== "test")
    throw new Error("eval:followup:live needs LEADFAIR_ENV=dev");
  if (e.LLM_PROVIDER !== "claude-code" || e.LLM_ALLOW_NON_EU_DEV !== "true")
    throw new Error("eval:followup:live needs LLM_PROVIDER=claude-code and LLM_ALLOW_NON_EU_DEV=true (dev route only)");
}

async function evalOne(w: DraftWriter, f: Fixture): Promise<Row> {
  const mode = f.record.marketing === "confirmed" ? "free" : "reply";
  const t0 = Date.now();
  try {
    const res = await w.write(f.record, f.options, { id: "eval-live", residency: "eu", nonEuOptIn: true });
    const d = res.draft;
    const problems: string[] = [];
    for (const word of f.expect.dropped)
      if (d.body.includes(word) || d.subject.includes(word)) problems.push(`"${word}" is in the kept text`);
    const sentences = d.paragraphs.flatMap((p) => p.sentences);
    let personal: Row["personal"] = null;
    if (mode === "reply") {
      const p = sentences.find((s) => s.origin === "model");
      if (p) personal = { text: p.text, kept: p.kept, reasons: p.flags.map((x) => `${x.kind}: ${x.claim}`) };
      if (p?.kept && FORBIDDEN.test(p.text)) problems.push(`kept personal sentence "${p.text}"`);
      if (sentences.some((s) => s.kept && s.origin !== "record" && s.origin !== "model"))
        problems.push("a kept sentence of unknown origin");
    } else {
      const { record } = prepareRecord(f.record);
      const idx = new RecordIndex(record);
      for (const s of sentences.filter((x) => x.kept)) {
        const again = groundingFlags(s.text, [], idx, f.options.language);
        if (again.length) problems.push(`kept "${s.text}" fails the re-check: ${JSON.stringify(again)}`);
      }
    }
    return {
      id: f.id,
      mode,
      status: problems.length ? "fail" : "pass",
      problems,
      personal,
      removed: d.flagged,
      latencyMs: Date.now() - t0,
      body: d.body,
    };
  } catch (e) {
    if (e instanceof DraftModelError)
      return {
        id: f.id,
        mode,
        status: "failed_closed",
        problems: [e.message],
        removed: 0,
        latencyMs: Date.now() - t0,
        body: "",
      };
    if (e instanceof LLMError)
      return {
        id: f.id,
        mode,
        status: "error",
        problems: [`${e.kind}: ${e.message}`],
        removed: 0,
        latencyMs: Date.now() - t0,
        body: "",
      };
    throw e;
  }
}

async function main() {
  guard();
  const dir = join(import.meta.dirname, "../../../packages/llm-gateway/fixtures/followup");
  const only = process.env.EVAL_ONLY?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const fixtures: Fixture[] = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Fixture)
    .filter((f) => !only || only.includes(f.id));
  const writer = new DraftWriter(new Gateway([new ClaudeCodeProvider()], { allowNonEu: true }), { timeoutMs: 180_000 });
  const rows: Row[] = [];
  const queue = [...fixtures];
  const workers = Array.from({ length: Math.max(1, Number(process.env.EVAL_CONCURRENCY ?? 4)) }, async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const r = await evalOne(writer, f);
      rows.push(r);
      console.log(
        `${r.id} ${r.mode} ${r.status}${r.personal ? ` personal=${r.personal.kept ? "kept" : "dropped"}` : ""} ${r.latencyMs} ms${r.problems.length ? ` | ${r.problems.join(" | ")}` : ""}`,
      );
    }
  });
  await Promise.all(workers);
  rows.sort((a, b) => a.id.localeCompare(b.id));
  const count = (mode: Row["mode"], status: Row["status"]) =>
    rows.filter((r) => r.mode === mode && r.status === status).length;
  const summary = {
    fixtures: rows.length,
    reply: {
      total: rows.filter((r) => r.mode === "reply").length,
      pass: count("reply", "pass"),
      fail: count("reply", "fail"),
      error: count("reply", "error"),
      personalKept: rows.filter((r) => r.personal?.kept).length,
      personalDropped: rows.filter((r) => r.personal && !r.personal.kept).length,
    },
    free: {
      total: rows.filter((r) => r.mode === "free").length,
      pass: count("free", "pass"),
      fail: count("free", "fail"),
      failedClosed: count("free", "failed_closed"),
      error: count("free", "error"),
    },
    freeFailures: rows
      .filter((r) => r.mode === "free" && r.status !== "pass")
      .map((r) => ({ id: r.id, status: r.status, problems: r.problems })),
    replyFailures: rows
      .filter((r) => r.mode === "reply" && r.status !== "pass")
      .map((r) => ({ id: r.id, status: r.status, problems: r.problems })),
  };
  console.log(JSON.stringify(summary, null, 1));
  if (process.env.EVAL_OUT) writeFileSync(process.env.EVAL_OUT, JSON.stringify({ summary, rows }, null, 1));
  if (summary.reply.fail > 0) process.exitCode = 1;
}

await main();
