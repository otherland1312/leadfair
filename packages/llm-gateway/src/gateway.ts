import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { canonical, sha256hex } from "./canonical.ts";
import { costUsd } from "./pricing.ts";
import {
  devRoutesAllowed,
  LLMError,
  ReplayMissError,
  ResidencyError,
  type LLMClient,
  type LLMProvider,
  type LLMRequest,
  type LLMResponse,
} from "./types.ts";

/** Replay key: hash(task, prompt version, model, canonical inputs) (SPEC-26). */
export function requestHash(req: LLMRequest): string {
  // thinking changes the output, so it is part of the key; caching, deadlines and tenant are not.
  const { task, promptVersion, model, system, user, outputSchema, maxTokens, effort, thinking } = req;
  return sha256hex(canonical({ task, promptVersion, model, system, user, outputSchema, maxTokens, effort, thinking }));
}

export interface CallRecord {
  tenantId?: string;
  task: string;
  promptVersion: string;
  model: string;
  route: string;
  region: string;
  usage: LLMResponse["usage"];
  latencyMs: number;
  replayed: boolean;
  requestHash: string;
  /** list-price cost in USD (pricing.ts); undefined for models without a price entry */
  costUsd?: number;
  /** set when the call failed (no usage billed) */
  error?: string;
}

const priced = (model: string, usage: LLMResponse["usage"]) => {
  try {
    return costUsd(model, usage);
  } catch {
    return undefined;
  }
};

/** Per-tenant spend control (SPEC-26 budget). check() throws LLMError("budget") at the limit. */
export interface BudgetGuard {
  check(tenantId: string): Promise<void>;
}

export interface GatewayOptions {
  /**
   * Dev only: non-EU routes are enabled at all. A request still needs its tenant's stored opt-in
   * (TenantRouting.nonEuOptIn). Needs LEADFAIR_ENV=dev|test; refused in production.
   */
  allowNonEu?: boolean;
  budget?: BudgetGuard;
  onCall?: (r: CallRecord) => void | Promise<void>;
}

/** Error text for records and clients: kind and status only, never provider text. */
export const errorCode = (e: unknown) =>
  e instanceof LLMError ? `${e.kind}${e.status ? ` ${e.status}` : ""}` : ((e as Error)?.name ?? "error");

/**
 * Routing + residency guard (SPEC-26). Picks the first provider that supports the model and
 * satisfies the tenant's residency. A violation is a hard error, never a silent fallback.
 */
export class Gateway implements LLMClient {
  private providers: LLMProvider[];
  private opts: GatewayOptions;
  constructor(providers: LLMProvider[], opts: GatewayOptions = {}) {
    if (opts.allowNonEu && !devRoutesAllowed())
      throw new ResidencyError("allowNonEu needs LEADFAIR_ENV=dev|test and is refused in production");
    this.providers = providers;
    this.opts = opts;
  }

  route(req: LLMRequest): LLMProvider {
    const candidates = this.providers.filter((p) => p.supports(req.model));
    if (!candidates.length) throw new Error(`no route for model ${req.model}`);
    const residency = req.tenant?.residency ?? "eu"; // unknown tenant: EU, without opt-in
    // @relation(REQ-NF-041, scope=range_start)
    // sovereign (ADR-014): only routes tagged sovereign. eu: EU routes; a non-EU route only with the
    // tenant's stored opt-in AND the dev switch (explicit tenant opt-in).
    const allowed =
      residency === "sovereign"
        ? candidates.filter((p) => p.region === "sovereign")
        : candidates.filter(
            (p) =>
              p.region === "eu" ||
              (this.opts.allowNonEu === true && req.tenant?.nonEuOptIn === true && p.region !== "sovereign"),
          );
    // @relation(REQ-NF-041, scope=range_end)
    if (!allowed.length) throw new ResidencyError(`tenant residency ${residency}: no permitted route for ${req.model}`);
    return allowed[0]!;
  }

  async complete(req: LLMRequest): Promise<LLMResponse> {
    const p = this.route(req);
    if (req.tenant && this.opts.budget) await this.opts.budget.check(req.tenant.id);
    const t0 = performance.now();
    let r: Awaited<ReturnType<LLMProvider["call"]>>;
    try {
      r = await p.call(req);
    } catch (e) {
      const zero = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
      await this.opts.onCall?.({
        tenantId: req.tenant?.id,
        task: req.task,
        promptVersion: req.promptVersion,
        model: req.model,
        route: p.route,
        region: p.region,
        usage: zero,
        latencyMs: Math.round(performance.now() - t0),
        replayed: false,
        requestHash: requestHash(req),
        costUsd: 0,
        error: errorCode(e),
      });
      throw e;
    }
    const out: LLMResponse = { ...r, route: p.route, region: p.region, replayed: false, requestHash: requestHash(req) };
    await this.record(req, out);
    return out;
  }

  private async record(req: LLMRequest, r: LLMResponse) {
    await this.opts.onCall?.({
      tenantId: req.tenant?.id,
      task: req.task,
      promptVersion: req.promptVersion,
      model: r.model,
      route: r.route,
      region: r.region,
      usage: r.usage,
      latencyMs: r.latencyMs,
      replayed: r.replayed,
      requestHash: r.requestHash,
      costUsd: priced(r.model, r.usage),
    });
  }
}

/** record-missing: serve recorded fixtures, record only what is missing (re-recording after a change). */
export type ReplayMode = "record" | "replay" | "record-missing";

/**
 * Record/replay (SPEC-26). replay: serve fixtures only; a miss is an error (CI has no network).
 * record: call the inner client and write fixtures. Fixtures hold the model output, not inputs.
 */
export class RecordReplayClient implements LLMClient {
  private inner: LLMClient | null;
  private mode: ReplayMode;
  private dir: string;
  private onCall?: GatewayOptions["onCall"];
  constructor(opts: { inner: LLMClient | null; mode: ReplayMode; dir: string; onCall?: GatewayOptions["onCall"] }) {
    this.inner = opts.inner;
    this.mode = opts.mode;
    this.dir = opts.dir;
    this.onCall = opts.onCall;
    if (!devRoutesAllowed())
      throw new ResidencyError(`LLM ${opts.mode} mode is dev/test only (LEADFAIR_ENV=dev|test, never production)`);
    if (opts.mode !== "replay" && !opts.inner) throw new Error(`${opts.mode} mode needs an inner client`);
  }
  private file(req: LLMRequest, hash: string) {
    return join(this.dir, req.task, `${hash}.json`);
  }
  async complete(req: LLMRequest): Promise<LLMResponse> {
    const hash = requestHash(req);
    const f = this.file(req, hash);
    if (this.mode === "replay" || (this.mode === "record-missing" && existsSync(f))) {
      if (!existsSync(f))
        throw new ReplayMissError(`no replay fixture for ${req.task} ${hash.slice(0, 12)} (run with LLM_MODE=record)`);
      const fx = JSON.parse(readFileSync(f, "utf8")) as Omit<LLMResponse, "replayed" | "requestHash" | "latencyMs"> & {
        latencyMs?: number;
      };
      // Replays are instant; a fixture's recorded latency is kept as data (recordedLatencyMs) only.
      const { text, stopReason, model, route, region, usage } = fx;
      const out: LLMResponse = {
        text,
        stopReason,
        model,
        route,
        region,
        usage,
        latencyMs: 0,
        replayed: true,
        requestHash: hash,
      };
      await this.onCall?.({
        tenantId: req.tenant?.id,
        task: req.task,
        promptVersion: req.promptVersion,
        model: out.model,
        route: out.route,
        region: out.region,
        usage: out.usage,
        latencyMs: 0,
        replayed: true,
        requestHash: hash,
        costUsd: priced(out.model, out.usage),
      });
      return out;
    }
    const out = await this.inner!.complete(req);
    mkdirSync(join(this.dir, req.task), { recursive: true });
    const { text, stopReason, model, route, region, usage, latencyMs } = out;
    writeFileSync(
      f,
      JSON.stringify(
        {
          source: "recorded",
          recordedAt: new Date().toISOString(),
          task: req.task,
          promptVersion: req.promptVersion,
          text,
          stopReason,
          model,
          route,
          region,
          usage,
          recordedLatencyMs: latencyMs,
        },
        null,
        1,
      ) + "\n",
    );
    return out;
  }
}
