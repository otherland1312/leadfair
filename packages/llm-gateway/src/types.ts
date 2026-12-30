// SPEC-26 LLM gateway: the single way to call models. Provider-neutral request/response types.
export type Residency = "eu" | "sovereign";
/** "sovereign": routes allowed for the sovereign profile (ADR-014: no Claude, no US hyperscaler). */
export type RegionTag = "eu" | "global" | "us" | "sovereign";

// @relation(REQ-NF-041, scope=range_start)
/** Tenant routing context. nonEuOptIn: the tenant's stored opt-in for non-EU routes. */
export interface TenantRouting {
  id: string;
  residency: Residency;
  nonEuOptIn?: boolean;
}
// @relation(REQ-NF-041, scope=range_end)

/**
 * Dev/test-only features (non-EU routes, the Claude Code CLI, record/replay) fail closed: they need
 * an explicit LEADFAIR_ENV=dev|test and are always refused when NODE_ENV=production.
 */
export function devRoutesAllowed(): boolean {
  return (
    process.env.NODE_ENV !== "production" && (process.env.LEADFAIR_ENV === "dev" || process.env.LEADFAIR_ENV === "test")
  );
}

export type LLMContent =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: "image/jpeg" | "image/png" | "image/webp"; base64: string };

export interface LLMRequest {
  task: string; // key in TASKS (tasks.ts)
  promptVersion: string;
  model: string;
  system: string;
  user: LLMContent[];
  /** JSON schema for structured output (output_config.format) */
  outputSchema?: Record<string, unknown>;
  maxTokens: number;
  effort?: "low" | "medium" | "high";
  /** Sonnet/Opus 5.5: server-side refusal fallback (beta). Haiku 5.5 has none. */
  refusalFallback?: boolean;
  /**
   * "off": no extended thinking (latency-bound extraction). Mapped per model by the provider:
   * Haiku 5.5 `{type:"disabled"}`, Sonnet 5.5 `{type:"between_tools"}` (disabled 400s there).
   */
  thinking?: "off" | "adaptive";
  /** Mark the system prompt as a prompt-cache breakpoint (SPEC-26 caching). Not part of the replay key. */
  cacheSystem?: boolean;
  tenant?: TenantRouting;
  /** Per-call deadline in ms (no SDK retries when set). Not part of the replay key. */
  timeoutMs?: number;
  /** Abort the call (e.g. the caller's latency budget ran out). Not part of the replay key. */
  signal?: AbortSignal;
}

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
  /** cache reads */
  cachedTokens: number;
  /** cache writes (billed at 1.25x input for the 5-minute TTL) */
  cacheWriteTokens?: number;
}

export interface LLMResponse {
  text: string;
  stopReason: string;
  model: string;
  route: string;
  region: RegionTag;
  usage: LLMUsage;
  latencyMs: number;
  /** the provider's own model id, e.g. eu.anthropic.claude-haiku-5-5 on Bedrock */
  providerModel?: string;
  /** true when served from a replay fixture */
  replayed: boolean;
  requestHash: string;
}

export interface LLMClient {
  complete(req: LLMRequest): Promise<LLMResponse>;
}

/** One concrete route to a model provider (direct API, Bedrock EU, Vertex EU, ...). */
export interface LLMProvider {
  readonly route: string;
  readonly region: RegionTag;
  supports(model: string): boolean;
  call(req: LLMRequest): Promise<Omit<LLMResponse, "route" | "region" | "replayed" | "requestHash">>;
}

export class ResidencyError extends Error {}
export class ReplayMissError extends Error {}

/**
 * Provider failure, classified so callers can decide: rate_limit / overloaded / timeout mean
 * "queue and retry later" (SPEC-08: fast path returns 202 queued), the rest are hard errors.
 */
export type LLMErrorKind =
  | "rate_limit"
  | "overloaded"
  | "timeout"
  | "aborted"
  | "invalid_request"
  | "auth"
  | "server"
  | "unknown"
  | "budget"
  | "config";
/** "config" (e.g. unknown model id) and "auth" must fail loudly; "budget" is a hard per-tenant stop. */
export class LLMError extends Error {
  readonly kind: LLMErrorKind;
  readonly status?: number;
  constructor(kind: LLMErrorKind, message: string, status?: number) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
  get retryable() {
    return (
      this.kind === "rate_limit" ||
      this.kind === "overloaded" ||
      this.kind === "timeout" ||
      this.kind === "server" ||
      this.kind === "aborted"
    );
  }
}
