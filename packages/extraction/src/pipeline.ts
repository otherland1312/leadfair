// @relation(REQ-NF-004, scope=file)
// SPEC-08 card extraction pipeline (ADR-007, ADR-008):
//   preprocess OCR -> fast path (Haiku 5.5: device OCR text + image) -> normalise/validate ->
//   escalate to the slow path (Sonnet 5.5 on the image) when fields are missing, confidence is low,
//   the card is unreadable or the script is not Latin -> merge -> review flags.
// Latency budget: the fast call has its own deadline (2.5 s); a caller-supplied total
// deadline bounds the slow call. A fast path that times out, is rate-limited or finds the process
// saturated raises ExtractionQueuedError, so the API answers 202 and the backfill job takes over.
import { createHash, createHmac } from "node:crypto";
import {
  costUsd,
  errorCode,
  LLMError,
  TASKS,
  type LLMClient,
  type LLMResponse,
  type LLMUsage,
  type TaskName,
  type TenantRouting,
} from "@leadfair/llm-gateway";
import type { ContactFields } from "@leadfair/domain";
import { AdmissionGate, DeadlineError, systemClock, withDeadline, type Clock } from "./clock.ts";
import { detectInjection, buildUserContent, SYSTEM_PROMPT } from "./prompt.ts";
import { parseQr } from "@leadfair/badge-decode";
import { CARD_SCHEMA, parseModelCard } from "./schema.ts";
import {
  DETAIL_KEYS,
  normaliseCompany,
  normaliseEmail,
  normaliseModelCard,
  normalisePhone,
  normaliseWebsite,
  type DetailKey,
  type FieldValue,
  type NormalisedCard,
} from "./normalise/index.ts";

export type CardImage = { mediaType: "image/jpeg" | "image/png" | "image/webp"; base64: string };

export interface CardInput {
  image?: CardImage;
  /** device OCR text (Apple Vision / ML Kit), when the app provides it */
  ocrText?: string;
  /** device OCR mean confidence 0..1 */
  ocrConfidence?: number;
  /** device locale, e.g. de-DE (country hint for phone numbers) */
  locale?: string;
  /** decoded QR payload printed on the card (vCard/MeCard) */
  qrText?: string;
}

// @relation(REQ-NF-060, scope=range_start)
/** Provenance of AI-filled values. */
export interface Provenance {
  model: string;
  route: string; // provider route, e.g. bedrock-eu-central-1
  region: string;
  promptVersion: string;
}
// @relation(REQ-NF-060, scope=range_end)

export type FieldSource = "fast" | "slow" | "both" | "qr";
export interface FieldDetail extends FieldValue {
  source: FieldSource;
  provenance: Provenance;
}

export interface CallInfo {
  task: string;
  model: string;
  route: string;
  region: string;
  latencyMs: number;
  stopReason?: string;
  usage?: LLMUsage;
  costUsd?: number;
  error?: string;
  replayed?: boolean;
}

export interface ExtractionTimings {
  fastMs?: number;
  slowMs?: number;
  /** capture -> first usable fields (fast path done, normalised) */
  firstUsableMs: number;
  /** capture -> authoritative fields */
  totalMs: number;
}

export interface ExtractionResult {
  /** the contact as written to the lead (ContactFields contract) */
  fields: ContactFields;
  /** model that produced the final fields ("mock" in demo mode, "qr" for QR-only) */
  model: string;
  fallbackUsed: boolean;
  ms: number;
  provenance: Provenance;
  // @relation(REQ-F-021, REQ-NF-060, scope=range_start)
  /** per-field value, confidence, evidence, source and provenance */
  detail: Partial<Record<DetailKey, FieldDetail>>;
  // @relation(REQ-F-021, REQ-NF-060, scope=range_end)
  /** all emails/phones found (the first ones are in `fields`) */
  extras: { emails: string[]; phones: { e164: string; type: string }[] };
  /** field keys below the review threshold, plus "card" for card-level problems */
  needsReview: string[];
  reviewReasons: string[];
  flags: {
    legible: boolean;
    peopleCount: number;
    injectionSuspected: boolean;
    kind: string;
    script: string;
    language: string | null;
  };
  /** false when the slow path was needed but did not finish (timeout/error): fast result only */
  authoritative: boolean;
  escalation: { reasons: string[]; error?: string } | null;
  timings: ExtractionTimings;
  usage: LLMUsage;
  costUsd: number;
  calls: CallInfo[];
  /** sha256 of the inputs (image + OCR + QR), for extraction_run */
  inputHash: string;
}

export interface ExtractContext {
  tenant?: TenantRouting;
  /** per-tenant key for the input hash (HMAC); unkeyed sha256 when absent (eval, tests) */
  hashKey?: string;
  // @relation(REQ-F-021, scope=range_start)
  /** Tenant review threshold 0.50-0.99 (default 0.85) */
  reviewThreshold?: number;
  // @relation(REQ-F-021, scope=range_end)
}

export interface RunOptions {
  /** fast-path deadline; default the task's timeoutMs (2.5 s) */
  fastDeadlineMs?: number;
  /** overall budget incl. the slow path (API: ~7.5 s for the 8 s authoritative target); none = unbounded */
  totalDeadlineMs?: number;
  /** sync API path: throw ExtractionQueuedError instead of waiting (saturation, timeout, quota) */
  sync?: boolean;
  /** per-call deadline outside the sync path (backfill: e.g. 30 s; the job runner retries) */
  callTimeoutMs?: number;
}

export class ExtractionQueuedError extends Error {
  readonly reason: "saturated" | "timeout" | "rate_limit" | "overloaded";
  constructor(reason: ExtractionQueuedError["reason"], detail?: string) {
    super(`extraction queued: ${reason}${detail ? ` (${detail})` : ""}`);
    this.reason = reason;
  }
}

export interface Extractor {
  extract(input: CardInput, ctx?: ExtractContext, opts?: RunOptions): Promise<ExtractionResult>;
  /** image-only entry point (same result as extract with an image) */
  extractCard(image: CardImage, ctx?: ExtractContext): Promise<ExtractionResult>;
}

export interface PipelineOptions {
  fastTask?: TaskName;
  slowTask?: TaskName;
  clock?: Clock;
  /** escalate when a key field is below this confidence (default 0.85) */
  escalateThreshold?: number;
  /** ADR-007 cost route: text-only fast path for confident Latin OCR. Default "always" sends the image too */
  fastImage?: "always" | "auto";
  /** ADR-007: non-Latin scripts go to the image model (default true) */
  escalateNonLatin?: boolean;
  /** cap on concurrent synchronous extractions in this process (default 64) */
  maxInFlight?: number;
}

const KEY_FIELDS: DetailKey[] = ["firstName", "lastName", "company", "email", "phone", "mobile", "jobTitle"];
export const DEFAULT_REVIEW_THRESHOLD = 0.85;

const isLatinText = (s: string) => {
  const letters = s.match(/\p{L}/gu) ?? [];
  if (!letters.length) return true;
  const latin = letters.filter((c) => /\p{Script=Latin}/u.test(c)).length;
  return latin / letters.length >= 0.9;
};

/** Collapse repeated OCR lines (front/back scans, double detections), keep order (SPEC-08 step 1). */
export function preprocessOcr(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.replace(/[ \t]+/g, " ").trim();
    if (!l) continue;
    const k = l.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(l);
  }
  return out.length ? out.join("\n") : undefined;
}

export function hashInput(input: CardInput, key?: string): string {
  const h = key ? createHmac("sha256", key) : createHash("sha256");
  h.update(input.image?.base64 ?? "");
  h.update("\u0000");
  h.update(input.ocrText ?? "");
  h.update("\u0000");
  h.update(input.qrText ?? "");
  return h.digest("hex");
}

interface Stage {
  card: NormalisedCard | null;
  call: CallInfo;
  provenance: Provenance;
  failed?: string;
}

export class CardPipeline implements Extractor {
  private client: LLMClient;
  readonly fastTask: TaskName;
  readonly slowTask: TaskName;
  readonly clock: Clock;
  readonly gate: AdmissionGate;
  private escalateThreshold: number;
  private fastImage: "always" | "auto";
  private escalateNonLatin: boolean;

  constructor(client: LLMClient, opts: PipelineOptions = {}) {
    this.client = client;
    this.fastTask = opts.fastTask ?? "card.extract.fast";
    this.slowTask = opts.slowTask ?? "card.extract.slow";
    this.clock = opts.clock ?? systemClock;
    this.gate = new AdmissionGate(opts.maxInFlight ?? 64);
    this.escalateThreshold = opts.escalateThreshold ?? 0.85;
    this.fastImage = opts.fastImage ?? "always";
    this.escalateNonLatin = opts.escalateNonLatin ?? true;
  }

  extractCard(image: CardImage, ctx: ExtractContext = {}) {
    return this.extract({ image }, ctx);
  }

  private async stage(
    task: TaskName,
    input: CardInput,
    ocr: string | undefined,
    injectionLines: string[],
    ctx: ExtractContext,
    deadlineMs: number | undefined,
    withImage: boolean,
  ): Promise<Stage> {
    const t = TASKS[task];
    const t0 = this.clock.now();
    const provenanceOf = (r?: Pick<LLMResponse, "model" | "route" | "region">): Provenance => ({
      model: r?.model ?? t.model,
      route: r?.route ?? "none",
      region: r?.region ?? "none",
      promptVersion: t.promptVersion,
    });
    let res: LLMResponse;
    try {
      res = await withDeadline(this.clock, deadlineMs, (signal) =>
        this.client.complete({
          task,
          promptVersion: t.promptVersion,
          model: t.model,
          system: SYSTEM_PROMPT,
          user: buildUserContent({ image: withImage ? input.image : undefined, ocrText: ocr, locale: input.locale }),
          outputSchema: CARD_SCHEMA as unknown as Record<string, unknown>,
          maxTokens: t.maxTokens,
          effort: t.effort,
          thinking: t.thinking,
          cacheSystem: true,
          refusalFallback: t.refusalFallback,
          tenant: ctx.tenant,
          timeoutMs: deadlineMs,
          signal,
        }),
      );
    } catch (e) {
      const latencyMs = Math.round(this.clock.now() - t0);
      const call: CallInfo = { task, model: t.model, route: "none", region: "none", latencyMs, error: errorCode(e) };
      if (e instanceof DeadlineError || (e instanceof LLMError && e.retryable))
        throw Object.assign(e as Error, { call });
      // Anything that is not a classified provider error (replay miss, bug) must surface, not degrade;
      // so must deployment errors (unknown model id, auth) and a tenant budget stop.
      if (!(e instanceof LLMError) || e.kind === "config" || e.kind === "auth" || e.kind === "budget") throw e;
      return { card: null, call, provenance: provenanceOf(), failed: `error:${e.kind}` };
    }
    const latencyMs = Math.round(this.clock.now() - t0);
    const call: CallInfo = {
      task,
      model: res.model,
      route: res.route,
      region: res.region,
      latencyMs,
      stopReason: res.stopReason,
      usage: res.usage,
      costUsd: safeCost(res.model, res.usage),
      replayed: res.replayed,
    };
    const provenance = provenanceOf(res);
    if (res.stopReason === "refusal") return { card: null, call, provenance, failed: "refusal" };
    const parsed = parseModelCard(res.text);
    if (!parsed)
      return {
        card: null,
        call,
        provenance,
        failed: res.stopReason === "max_tokens" ? "max_tokens" : "schema_invalid",
      };
    return {
      card: normaliseModelCard(parsed, {
        ocrText: ocr,
        hadImage: withImage && !!input.image,
        locale: input.locale,
        injectionLines,
      }),
      call,
      provenance,
    };
  }

  async extract(input: CardInput, ctx: ExtractContext = {}, opts: RunOptions = {}): Promise<ExtractionResult> {
    if (!input.image && !input.ocrText?.trim() && !input.qrText?.trim())
      throw new Error("extract needs an image, OCR text or a QR payload");
    const t0 = this.clock.now();
    const elapsed = () => this.clock.now() - t0;
    const tau = ctx.reviewThreshold ?? DEFAULT_REVIEW_THRESHOLD;
    const ocr = preprocessOcr(input.ocrText);
    const ocrScan = detectInjection(ocr);
    const qrScan = detectInjection(input.qrText); // QR payloads are untrusted too
    const scan = { suspected: ocrScan.suspected || qrScan.suspected, lines: ocrScan.lines };
    const qr = qrScan.suspected ? null : qrDetail(input.qrText);

    // ADR-007: a deterministic QR/vCard needs no model call when there is no photo to read. With a
    // photo the model still runs (printed address/country are often not in the QR); QR values win.
    if (qr && !input.image && !ocr && qr.lastName && (qr.email || qr.phone || qr.mobile)) {
      return this.finish({
        input,
        t0,
        tau,
        fast: null,
        slow: null,
        qr,
        scan,
        escalation: null,
        authoritative: true,
        firstUsableMs: elapsed(),
        hashKey: ctx.hashKey,
      });
    }

    const release = opts.sync ? this.gate.tryAcquire() : () => {};
    if (!release) throw new ExtractionQueuedError("saturated", `${this.gate.active}/${this.gate.max} in flight`);
    try {
      // --- fast path ---
      const fastWithImage =
        !!input.image && !(this.fastImage === "auto" && ocr && (input.ocrConfidence ?? 0) >= 0.8 && isLatinText(ocr));
      const fastDeadline = opts.fastDeadlineMs ?? (opts.sync ? TASKS[this.fastTask].timeoutMs : opts.callTimeoutMs);
      let fast: Stage;
      try {
        fast = await this.stage(this.fastTask, input, ocr, scan.lines, ctx, fastDeadline, fastWithImage);
      } catch (e) {
        if (opts.sync) throw queued(e);
        throw e; // backfill: the job runner retries with backoff
      }
      const firstUsableMs = elapsed();

      // --- escalation decision ---
      const reasons = escalationReasons(fast, this.escalateThreshold, this.escalateNonLatin, fastWithImage);
      const canEscalate = !!input.image && reasons.length > 0;
      if (!canEscalate) {
        return this.finish({
          input,
          t0,
          tau,
          fast,
          slow: null,
          qr,
          scan,
          escalation: reasons.length ? { reasons, error: "no image for the slow path" } : null,
          authoritative: true,
          firstUsableMs,
          hashKey: ctx.hashKey,
        });
      }

      // --- slow path (Sonnet on the image) ---
      const remaining = opts.totalDeadlineMs !== undefined ? opts.totalDeadlineMs - elapsed() : opts.callTimeoutMs;
      let slow: Stage | null = null;
      let slowError: string | undefined;
      try {
        if (remaining !== undefined && remaining < 500) throw new DeadlineError(Math.max(0, Math.round(remaining)));
        slow = await this.stage(this.slowTask, input, ocr, scan.lines, ctx, remaining, true);
        if (slow.failed) slowError = slow.failed;
      } catch (e) {
        if (
          !(e instanceof DeadlineError || e instanceof LLMError) ||
          (e instanceof LLMError && (e.kind === "config" || e.kind === "auth" || e.kind === "budget"))
        )
          throw e;
        if (!opts.sync && !fast.card) throw e; // backfill with nothing usable: retry later
        slowError = e instanceof DeadlineError ? "timeout" : e instanceof LLMError ? e.kind : (e as Error).message;
        const call = (e as unknown as { call?: CallInfo }).call;
        slow = call ? { card: null, call, provenance: fast.provenance, failed: slowError } : null;
      }
      const authoritative = !!slow?.card;
      return this.finish({
        input,
        t0,
        tau,
        fast,
        slow,
        qr,
        scan,
        escalation: { reasons, ...(slowError ? { error: slowError } : {}) },
        authoritative,
        firstUsableMs,
        hashKey: ctx.hashKey,
      });
    } finally {
      release();
    }
  }

  private finish(a: {
    input: CardInput;
    t0: number;
    tau: number;
    fast: Stage | null;
    slow: Stage | null;
    qr: Partial<Record<DetailKey, FieldValue>> | null;
    scan: { suspected: boolean };
    escalation: ExtractionResult["escalation"];
    authoritative: boolean;
    firstUsableMs: number;
    hashKey?: string;
  }): ExtractionResult {
    const { fast, slow, qr, tau } = a;
    const fc = fast?.card ?? null;
    const sc = slow?.card ?? null;
    const detail: ExtractionResult["detail"] = {};
    const qrProv: Provenance = { model: "qr", route: "device", region: "device", promptVersion: "qr-v1" };

    for (const k of DETAIL_KEYS) {
      const fv = fc?.values[k];
      const sv = sc?.values[k];
      const qv = qr?.[k];
      if (qv) {
        // QR and print disagree: another person's or a crafted vCard must not win silently.
        const printed = sv ?? fv;
        const disagree = !!printed && !sameValue(k, qv.value, printed.value);
        detail[k] = disagree
          ? { ...qv, confidence: 0.8, issues: [...qv.issues, "qr_print_disagree"], source: "qr", provenance: qrProv }
          : { ...qv, source: "qr", provenance: qrProv };
        continue;
      }
      if (sv && fv && sameValue(k, sv.value, fv.value)) {
        detail[k] = {
          ...sv,
          confidence: Math.min(0.99, Math.max(sv.confidence, fv.confidence) + 0.05),
          source: "both",
          provenance: slow!.provenance,
        };
      } else if (sv) {
        detail[k] = {
          ...sv,
          source: "slow",
          provenance: slow!.provenance,
          ...(fv ? { issues: [...sv.issues, "fast_path_disagreed"] } : {}),
        };
      } else if (fv) {
        // The stronger model ran and did not see this value: keep it, but send it to review.
        const demoted = sc
          ? { confidence: Math.min(fv.confidence, 0.7), issues: [...fv.issues, "slow_path_missing"] }
          : {};
        detail[k] = { ...fv, ...demoted, source: "fast", provenance: fast!.provenance };
      }
    }

    const final = sc ?? fc;
    const injectionSuspected =
      a.scan.suspected ||
      !!final?.modelFlaggedInjection ||
      !!fc?.modelFlaggedInjection ||
      !!fc?.outputInjection ||
      !!sc?.outputInjection;
    const reviewReasons: string[] = [];
    if (injectionSuspected) {
      reviewReasons.push("injection_suspected");
      for (const d of Object.values(detail))
        if (d.confidence > 0.8) Object.assign(d, { confidence: 0.8, issues: [...d.issues, "injection_suspected"] });
    }
    const legible = qr ? true : final ? final.legible : false;
    if (!legible) {
      reviewReasons.push("not_legible");
      // Unreadable -> flagged for review, never guessed: drop anything the model offered.
      for (const k of Object.keys(detail) as DetailKey[]) if (detail[k]!.source !== "qr") delete detail[k];
    }
    if (!fc && !sc && !qr) reviewReasons.push(fast?.failed ? `fast_${fast.failed}` : "no_result");
    if ((final?.peopleCount ?? 1) > 1) reviewReasons.push("multiple_people");
    if (!a.authoritative) reviewReasons.push("not_authoritative");
    if (!detail.lastName && !detail.email && !detail.phone && !detail.mobile) reviewReasons.push("no_contact_data");

    const fields: ContactFields = {};
    for (const k of [
      "firstName",
      "lastName",
      "email",
      "company",
      "jobTitle",
      "phone",
      "mobile",
      "website",
      "street",
      "city",
      "zip",
      "country",
    ] as const) {
      const d = detail[k];
      if (d) fields[k] = d.value;
    }
    const needsReview = [
      ...(Object.keys(detail) as DetailKey[]).filter((k) => detail[k]!.confidence < tau),
      ...(reviewReasons.length ? ["card"] : []),
    ];

    const calls = [fast?.call, slow?.call].filter((c): c is CallInfo => !!c);
    const usage = calls.reduce<LLMUsage>(
      (u, c) => ({
        inputTokens: u.inputTokens + (c.usage?.inputTokens ?? 0),
        outputTokens: u.outputTokens + (c.usage?.outputTokens ?? 0),
        cachedTokens: u.cachedTokens + (c.usage?.cachedTokens ?? 0),
        cacheWriteTokens: (u.cacheWriteTokens ?? 0) + (c.usage?.cacheWriteTokens ?? 0),
      }),
      { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
    );
    const costUsdTotal = calls.reduce((s, c) => s + (c.costUsd ?? 0), 0);
    const totalMs = Math.round(this.clock.now() - a.t0);
    const top = sc ? slow! : (fast ?? null);
    const provenance = top ? top.provenance : qrProv;
    const pick = <T>(xs: T[] | undefined, ys: T[] | undefined) => (xs && xs.length ? xs : (ys ?? []));

    return {
      fields,
      model: sc ? slow!.provenance.model : fc ? fast!.provenance.model : qr ? "qr" : (fast?.provenance.model ?? "none"),
      fallbackUsed: !!slow,
      ms: totalMs,
      provenance,
      detail,
      extras: {
        emails: pick(sc?.emails, fc?.emails).map((e) => e.value),
        phones: pick(sc?.phones, fc?.phones).map((p) => ({ e164: p.value, type: p.type })),
      },
      needsReview,
      reviewReasons,
      flags: {
        legible,
        peopleCount: final?.peopleCount ?? (qr ? 1 : 0),
        injectionSuspected,
        kind: final?.kind ?? (qr ? "business_card" : "other"),
        script: final?.script ?? "latin",
        language: final?.language ?? null,
      },
      authoritative: a.authoritative,
      escalation: a.escalation,
      timings: {
        ...(fast ? { fastMs: fast.call.latencyMs } : {}),
        ...(slow ? { slowMs: slow.call.latencyMs } : {}),
        firstUsableMs: Math.round(a.firstUsableMs),
        totalMs,
      },
      usage,
      costUsd: costUsdTotal,
      calls,
      inputHash: hashInput(a.input, a.hashKey),
    };
  }
}

function safeCost(model: string, usage: LLMUsage) {
  try {
    return costUsd(model, usage);
  } catch {
    return undefined;
  }
}

/** The sync result needs an authoritative re-extraction (slow path skipped or failed). */
export function needsAuthoritativeRerun(r: ExtractionResult): boolean {
  return !r.authoritative && !!r.escalation && r.escalation.error !== "no image for the slow path";
}

function queued(e: unknown): Error {
  if (e instanceof DeadlineError) return new ExtractionQueuedError("timeout", e.message);
  if (e instanceof LLMError && e.retryable)
    return new ExtractionQueuedError(
      e.kind === "rate_limit" ? "rate_limit" : e.kind === "overloaded" ? "overloaded" : "timeout",
      e.message,
    );
  return e as Error;
}

function sameValue(k: DetailKey, a: string, b: string) {
  const n = (s: string) =>
    s
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\s.,-]+/g, "");
  return k === "email" || k === "phone" || k === "mobile" || k === "website" ? a === b : n(a) === n(b);
}

/** Reasons to call the slow path (SPEC-08 step 2 + ADR-008 low-confidence fallback). */
export function escalationReasons(
  fast: Stage,
  threshold: number,
  escalateNonLatin: boolean,
  fastHadImage: boolean,
): string[] {
  if (!fast.card) return [`fast_${fast.failed ?? "failed"}`];
  const c = fast.card;
  const r: string[] = [];
  if (!c.legible) r.push("not_legible");
  // Badges print no email/phone by design: the image model cannot add them.
  const noContact = !c.values.email && !c.values.phone && !c.values.mobile;
  if (!c.values.lastName || !c.values.company || (noContact && c.kind !== "badge")) r.push("missing_key_fields");
  for (const k of KEY_FIELDS) {
    const v = c.values[k];
    // A value capped only because the (noisy) device OCR lacks it, while the model saw it clearly in the
    // image, goes to review but does not need the image model again.
    const ocrGapOnly =
      !!v &&
      v.issues.length > 0 &&
      v.issues.every((i) => i === "evidence_not_in_ocr") &&
      (v.modelConfidence ?? 0) >= threshold;
    if (v && v.confidence < threshold && !ocrGapOnly) r.push(`low_confidence:${k}`);
  }
  if (escalateNonLatin && (c.script === "cjk" || c.script === "cyrillic" || c.script === "other") && !fastHadImage)
    r.push("non_latin_script");
  return r;
}

/** QR/vCard fields as detail values (deterministic, confidence 0.99). */
function qrDetail(text: string | undefined): Partial<Record<DetailKey, FieldValue>> | null {
  if (!text?.trim()) return null;
  const r = parseQr(text);
  if (r.kind === "unknown") return null;
  const out: Partial<Record<DetailKey, FieldValue>> = {};
  const v = (value: string): FieldValue => ({ value, confidence: 0.99, evidence: "qr", inferred: false, issues: [] });
  for (const [k, val] of Object.entries(r.fields) as [keyof ContactFields, string | undefined][]) {
    if (!val) continue;
    if (k === "email") {
      const e = normaliseEmail(val);
      if (e?.valid) out.email = v(e.value);
    } else if (k === "phone" || k === "mobile") {
      const p = normalisePhone(val);
      if (p?.valid) out[p.type === "mobile" ? "mobile" : "phone"] = v(p.e164);
    } else if (k === "website") {
      const w = normaliseWebsite(val);
      if (w) out.website = v(w);
    } else if (k === "company") {
      const c = normaliseCompany(val);
      if (c) {
        out.company = v(c.name);
        if (c.legalForm) out.legalForm = v(c.legalForm.form);
      }
    } else out[k] = v(val);
  }
  return Object.keys(out).length ? out : null;
}
