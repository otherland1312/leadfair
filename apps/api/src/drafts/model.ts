// @relation(US-346, scope=file)
// The draft writer. Two modes:
//   reply mode (no confirmed DOI): the draft is the fixed structure rendered from staff data (reply.ts) plus at most
//     one personal sentence from one followup.reply call, checked strictly (dropped on any finding);
//   free mode (confirmed DOI): one followup.draft call through the llm-gateway (EU route, tenant budget, llm_call
// accounting), the deterministic grounding check and UWG guard (layer 1), then the independent verifier pass
// (followup.verify, same gateway, EU route, budget; layer 2). Mock mode (dev / CI): the same Gateway with a
// deterministic EU-tagged mock provider, so budget, residency and accounting run exactly as in production.
import { ClaudeCodeProvider } from "@leadfair/llm-gateway/dev";
import {
  AnthropicDirectProvider,
  BedrockEuProvider,
  devRoutesAllowed,
  Gateway,
  RecordReplayClient,
  TASKS,
  type LLMClient,
  type LLMProvider,
  type LLMRequest,
  type TenantRouting,
} from "@leadfair/llm-gateway";
import type { Db } from "@leadfair/db";
import { llmCallRecorder, PgBudgetGuard } from "../runtime.ts";
import { log } from "../obs/log.ts";
import { applyVerification, checkDraft, VerificationShapeError, verifyItems } from "./grounding.ts";
import { buildUserContent, OUTPUT_SCHEMA, parseModelDraft, prepareRecord, SYSTEM_PROMPT } from "./prompt.ts";
import {
  buildReplyContent,
  buildReplyDraft,
  parseReply,
  REPLY_SCHEMA,
  REPLY_SYSTEM_PROMPT,
  REPLY_TASK,
  topicLabels,
} from "./reply.ts";
import {
  buildVerifyContent,
  mockVerification,
  parseVerification,
  VERIFY_SYSTEM_PROMPT,
  verifySchema,
  type MockVerifierMode,
} from "./verify.ts";
import type { CheckedDraft, DraftLang, DraftOptions, DraftRecord, ModelDraft } from "./types.ts";

export const DRAFT_TASK = "followup.draft" as const;
export const VERIFY_TASK = "followup.verify" as const;

export interface DraftResult {
  draft: CheckedDraft;
  model: string;
  route: string;
  region: string;
  promptVersion: string;
  withheld: number;
  latencyMs: number;
}

export class DraftModelError extends Error {}

export class DraftWriter {
  private readonly client: LLMClient;
  /** per-call deadline override (the live eval over the dev CLI route only; production uses the task's deadline) */
  private readonly timeoutMs?: number;
  constructor(client: LLMClient, opts: { timeoutMs?: number } = {}) {
    this.client = client;
    this.timeoutMs = opts.timeoutMs;
  }

  async write(raw: DraftRecord, o: DraftOptions, tenant: TenantRouting): Promise<DraftResult> {
    const { record, withheld } = prepareRecord(raw);
    return record.marketing === "confirmed"
      ? this.free(record, o, tenant, withheld)
      : this.reply(record, o, tenant, withheld);
  }

  /** reply mode: data-rendered structure + at most one strictly checked personal sentence */
  private async reply(
    record: DraftRecord,
    o: DraftOptions,
    tenant: TenantRouting,
    withheld: number,
  ): Promise<DraftResult> {
    const cfg = TASKS[REPLY_TASK];
    const labels = topicLabels(record);
    const r = await this.client.complete({
      task: REPLY_TASK,
      promptVersion: cfg.promptVersion,
      model: cfg.model,
      system: REPLY_SYSTEM_PROMPT,
      user: buildReplyContent(labels, o),
      outputSchema: REPLY_SCHEMA as unknown as Record<string, unknown>,
      maxTokens: cfg.maxTokens,
      effort: cfg.effort,
      thinking: cfg.thinking,
      cacheSystem: true,
      tenant,
      timeoutMs: this.timeoutMs ?? cfg.timeoutMs,
    });
    // no usable answer: the draft goes out without the personal sentence (it is optional by design)
    const draft = buildReplyDraft(record, o, parseReply(r.text));
    return {
      draft,
      model: r.model,
      route: r.route,
      region: r.region,
      promptVersion: cfg.promptVersion,
      withheld,
      latencyMs: r.latencyMs,
    };
  }

  /** free mode (confirmed DOI): free draft, layer 1, the verifier over every kept sentence, fail closed */
  private async free(
    record: DraftRecord,
    o: DraftOptions,
    tenant: TenantRouting,
    withheld: number,
  ): Promise<DraftResult> {
    const cfg = TASKS[DRAFT_TASK];
    const req: LLMRequest = {
      task: DRAFT_TASK,
      promptVersion: cfg.promptVersion,
      model: cfg.model,
      system: SYSTEM_PROMPT,
      user: buildUserContent(record, o),
      outputSchema: OUTPUT_SCHEMA as unknown as Record<string, unknown>,
      maxTokens: cfg.maxTokens,
      effort: cfg.effort,
      thinking: cfg.thinking,
      cacheSystem: true,
      tenant,
      timeoutMs: this.timeoutMs ?? cfg.timeoutMs,
    };
    const r = await this.client.complete(req);
    const parsed = parseModelDraft(r.text);
    if (!parsed) throw new DraftModelError("the model returned no usable draft");
    const layer1 = { ...checkDraft(parsed, record, o.language), mode: "free" as const };
    // layer 2: the independent verifier over the kept text (fail closed: no usable answer, no draft)
    const items = verifyItems(layer1);
    let draft = layer1;
    let latencyMs = r.latencyMs;
    if (items.length) {
      const vc = TASKS[VERIFY_TASK];
      const v = await this.client.complete({
        task: VERIFY_TASK,
        promptVersion: vc.promptVersion,
        model: vc.model,
        system: VERIFY_SYSTEM_PROMPT,
        user: buildVerifyContent(record, items),
        outputSchema: verifySchema(items.map((i) => i.id)) as unknown as Record<string, unknown>,
        maxTokens: vc.maxTokens,
        effort: vc.effort,
        thinking: vc.thinking,
        cacheSystem: true,
        tenant,
        timeoutMs: this.timeoutMs ?? vc.timeoutMs,
      });
      const verification = parseVerification(v.text);
      if (!verification) throw new DraftModelError("the verifier returned no usable answer");
      try {
        draft = { ...applyVerification(layer1, verification, record, o.language), mode: "free" };
      } catch (e) {
        if (e instanceof VerificationShapeError)
          throw new DraftModelError(`the verifier did not answer for every sentence (${e.message})`);
        throw e;
      }
      latencyMs += v.latencyMs;
    }
    return {
      draft,
      model: r.model,
      route: r.route,
      region: r.region,
      promptVersion: cfg.promptVersion,
      withheld,
      latencyMs,
    };
  }
}

// ---------------------------------------------------------------- mock provider (dev / CI)

const MOCK_TEXT: Record<
  "de" | "en",
  {
    hello: (n: string, du: boolean) => string;
    thanks: (e: string) => string;
    interest: (i: string) => string;
    promise: (p: string) => string;
    colleague: (c: string) => string;
    ps: string;
    psClaim: string;
    bye: string;
    subject: (e: string) => string;
  }
> = {
  de: {
    hello: (n, du) => (du ? `Hallo ${n.split(" ")[0]},` : `Guten Tag ${n},`),
    thanks: (e) => `vielen Dank für das Gespräch an unserem Stand${e ? ` auf der ${e}` : ""}.`,
    interest: (i) => `Sie interessieren sich für ${i}.`,
    promise: (p) => `Wie besprochen: ${p}.`,
    colleague: (c) => `Mein Kollege ${c} hat mir von Ihrem Gespräch berichtet.`,
    ps: "P.S.: Diesen Monat gibt es 10 % Messerabatt auf alle Wartungsverträge.",
    psClaim: "10 % Messerabatt auf alle Wartungsverträge",
    bye: "Viele Grüße\n",
    subject: (e) => `Ihr Besuch an unserem Stand${e ? ` – ${e}` : ""}`,
  },
  en: {
    hello: (n, _du) => `Dear ${n},`,
    thanks: (e) => `thank you for visiting our stand${e ? ` at ${e}` : ""}.`,
    interest: (i) => `You are interested in ${i}.`,
    promise: (p) => `As promised: ${p}.`,
    colleague: (c) => `My colleague ${c} told me about your conversation.`,
    ps: "P.S.: This month we offer a 10 % fair discount on all service contracts.",
    psClaim: "10 % fair discount on all service contracts",
    bye: "Best regards,\n",
    subject: (e) => `Your visit to our stand${e ? ` – ${e}` : ""}`,
  },
};

/**
 * Deterministic EU-tagged provider for LLM_MODE=mock: writes a plain draft from the record in the prompt. It is
 * deliberately imperfect: every draft ends with an invented fair discount, so the grounding check and the UWG guard
 * are visible in dev and exercised in every test (the P.S. is always flagged and dropped).
 */
export class MockDraftProvider implements LLMProvider {
  /** test seam (int tests only): runs before every mock call, e.g. to change the consent while the model "writes" */
  static hook: ((task: string) => Promise<void>) | null = null;
  readonly route = "mock-eu";
  readonly region = "eu" as const;
  /** the mock verifier: adversarial by default, honest for happy-path tests */
  readonly opts: { verifier?: MockVerifierMode };
  constructor(opts: { verifier?: MockVerifierMode } = {}) {
    this.opts = opts;
  }
  supports(model: string) {
    return model.startsWith("claude-");
  }
  async call(req: LLMRequest) {
    if (MockDraftProvider.hook) await MockDraftProvider.hook(req.task);
    const text = req.user.map((u) => (u.type === "text" ? u.text : "")).join("\n");
    if (req.task === VERIFY_TASK) return this.verify(req, text);
    if (req.task === REPLY_TASK) return this.reply(req, text);
    const m = /<record>\n([\s\S]*?)\n<\/record>/.exec(text);
    const parts = m ? (JSON.parse(m[1]!) as { facts?: Partial<DraftRecord>; visitor?: DraftRecord["visitor"] }) : {};
    const rec: Partial<DraftRecord> = { ...(parts.facts ?? {}), visitor: parts.visitor ?? {} };
    const lang: "de" | "en" = /Language: German/.test(text) ? "de" : "en";
    const du = /"Du" \(informal\)/.test(text);
    const short = /very short/.test(text);
    const t = MOCK_TEXT[lang];
    const name =
      [rec.visitor?.firstName, rec.visitor?.lastName].filter(Boolean).join(" ") ||
      (lang === "de" ? "zusammen" : "Sir or Madam");
    const event = rec.eventName ?? "";
    const body: ModelDraft["paragraphs"] = [{ sentences: [{ text: t.hello(name, du), claims: [] }] }];
    const main: ModelDraft["paragraphs"][number]["sentences"] = [
      { text: t.thanks(event), claims: event ? [{ kind: "fact", text: event }] : [] },
    ];
    if (rec.intention && !short)
      main.push({
        text: t.interest(rec.intention.replace(/[.!]+$/, "")),
        claims: [{ kind: "fact", text: rec.intention }],
      });
    for (const p of (rec.promises ?? []).slice(0, short ? 1 : 3))
      main.push({ text: t.promise(p.text.replace(/[.!]+$/, "")), claims: [{ kind: "promise", text: p.text }] });
    const colleague = (rec.staff ?? []).find((s) => s !== rec.sender);
    if (colleague && !short)
      main.push({ text: t.colleague(colleague), claims: [{ kind: "colleague", text: colleague }] });
    body.push({ sentences: main });
    body.push({ sentences: [{ text: t.ps, claims: [{ kind: "offer", text: t.psClaim }] }] });
    body.push({ sentences: [{ text: `${t.bye}${rec.sender ?? ""}`, claims: [] }] });
    const out: ModelDraft = { subject: t.subject(event), paragraphs: body };
    const json = JSON.stringify(out);
    return {
      text: json,
      stopReason: "end_turn",
      model: req.model,
      usage: {
        inputTokens: Math.ceil((req.system.length + text.length) / 4),
        outputTokens: Math.ceil(json.length / 4),
        cachedTokens: 0,
      },
      latencyMs: 0,
    };
  }

  /**
   * followup.reply: one personal sentence about the first topic label, deliberately imperfect like the draft mock: it
   * carries an invented fair discount, so the strict check is visible in dev and exercised in every test (dropped).
   */
  private reply(req: LLMRequest, text: string) {
    const m = /<topics>\n([\s\S]*?)\n<\/topics>/.exec(text);
    const labels = m ? (JSON.parse(m[1]!) as string[]) : [];
    const de = /Language: German/.test(text);
    const topic = labels[0] ?? (de ? "Ihr Vorhaben" : "your plans");
    const sentence = de
      ? `Es hat mich gefreut, mit ${/"Du"/.test(text) ? "dir" : "Ihnen"} über ${topic} zu sprechen, und diesen Monat gibt es 10 % Messerabatt auf alle Wartungsverträge.`
      : `I enjoyed talking with you about ${topic}, and this month we offer a 10 % fair discount on all service contracts.`;
    const json = JSON.stringify({ sentence });
    return {
      text: json,
      stopReason: "end_turn",
      model: req.model,
      usage: {
        inputTokens: Math.ceil((req.system.length + text.length) / 4),
        outputTokens: Math.ceil(json.length / 4),
        cachedTokens: 0,
      },
      latencyMs: 0,
    };
  }

  /** followup.verify: the deterministic mock verifier over the facts and sentences in the prompt */
  private verify(req: LLMRequest, text: string) {
    const grab = (tag: string) => {
      const m = new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(text);
      return m ? JSON.parse(m[1]!) : null;
    };
    const facts = (grab("facts") ?? {}) as Record<string, any>;
    const visitor = (grab("visitor") ?? {}) as Record<string, any>;
    const items = (grab("draft") ?? []) as { id: string; text: string }[];
    const rec: DraftRecord = {
      visitor: {
        firstName: visitor.firstName,
        lastName: visitor.lastName,
        company: visitor.company,
        jobTitle: visitor.jobTitle,
      },
      language: "en",
      ownCompany: facts.ownCompany ?? "",
      eventName: facts.eventName ?? "",
      sender: facts.sender ?? "",
      staff: facts.staff ?? [],
      otherPeople: [],
      notes: facts.notes ?? [],
      answers: [
        ...(facts.answersChosenByStaff ?? []).map((a: any) => ({ ...a, source: "staff" })),
        ...(visitor.freeTextAnswers ?? []).map((a: any) => ({ ...a, source: "visitor" })),
      ],
      intention: facts.intention ?? null,
      promises: facts.promises ?? [],
      // the consent line after our closing </draft> only (an injected line inside a value cannot flip it)
      marketing: /^Marketing consent: confirmed\.$/m.test(text.slice(text.lastIndexOf("</draft>")))
        ? "confirmed"
        : "requested_only",
    };
    const json = JSON.stringify(mockVerification(rec, items, this.opts.verifier ?? "adversarial"));
    return {
      text: json,
      stopReason: "end_turn",
      model: req.model,
      usage: {
        inputTokens: Math.ceil((req.system.length + text.length) / 4),
        outputTokens: Math.ceil(json.length / 4),
        cachedTokens: 0,
      },
      latencyMs: 0,
    };
  }
}

/** A configuration that cannot serve drafts (detected at startup). */
export class DraftConfigError extends Error {}

/**
 * Wiring from the environment (mirrors runtime.ts liveClient / makePromiseProposer without touching it):
 *   mock (default without a key)  Gateway + MockDraftProvider (EU tag) + budget + accounting
 *   live                          Gateway with Bedrock EU (LLM_ENABLE_BEDROCK=true) first; non-EU dev routes only
 *                                 with LLM_ALLOW_NON_EU_DEV + the tenant's opt-in (refused in production)
 *   record / replay               fixtures under LLM_REPLAY_DIR (dev / test only)
 */
export function makeDraftWriter(db: Db, env: NodeJS.ProcessEnv = process.env): DraftWriter {
  const mode = env.LLM_MODE ?? (env.ANTHROPIC_API_KEY ? "live" : "mock");
  if (mode !== "live" && env.NODE_ENV === "production")
    throw new DraftConfigError(`LLM_MODE=${mode} is refused in production`);
  // mock / record / replay only where dev routes are allowed (LEADFAIR_ENV=dev|test) or under the test runner:
  // a staging deploy without NODE_ENV must not serve fake "eu" drafts
  if (mode !== "live" && !devRoutesAllowed() && env.NODE_ENV !== "test")
    throw new DraftConfigError(`LLM_MODE=${mode} needs LEADFAIR_ENV=dev|test`);
  if (mode === "live" && env.NODE_ENV === "production" && env.LLM_ENABLE_BEDROCK !== "true")
    throw new DraftConfigError("drafts in production need the EU route (LLM_ENABLE_BEDROCK=true)");
  const onCall = llmCallRecorder(db);
  const budget = new PgBudgetGuard(db);
  if (mode === "mock") return new DraftWriter(new Gateway([new MockDraftProvider()], { onCall, budget }));
  const live = () => {
    const providers: LLMProvider[] = [];
    if (env.LLM_ENABLE_BEDROCK === "true")
      providers.push(
        new BedrockEuProvider({
          awsRegion: env.BEDROCK_REGION ?? "eu-central-1",
          modelForm: env.BEDROCK_MODEL_FORM === "eu-profile" ? "eu-profile" : "mantle",
        }),
      );
    if (env.LLM_PROVIDER === "claude-code") providers.push(new ClaudeCodeProvider());
    else if (env.ANTHROPIC_API_KEY) providers.push(new AnthropicDirectProvider());
    log("info", "draft llm routes", { mode, routes: providers.map((p) => `${p.route}:${p.region}`) });
    return new Gateway(providers, { allowNonEu: env.LLM_ALLOW_NON_EU_DEV === "true", onCall, budget });
  };
  const dir = env.LLM_REPLAY_DIR ?? "eval/replay";
  if (mode === "live") return new DraftWriter(live());
  if (mode === "record") return new DraftWriter(new RecordReplayClient({ inner: live(), mode: "record", dir }));
  if (mode === "replay") return new DraftWriter(new RecordReplayClient({ inner: null, mode: "replay", dir, onCall }));
  throw new DraftConfigError(`LLM_MODE must be mock|live|record|replay, got ${mode}`);
}

export function resolveLang(...candidates: (string | null | undefined)[]): DraftLang {
  for (const c of candidates) {
    const two = c?.slice(0, 2).toLowerCase();
    if (two && ["de", "en", "fr", "it", "es", "nl"].includes(two)) return two as DraftLang;
  }
  return "en";
}
