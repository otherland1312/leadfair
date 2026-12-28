// Shared mapping between the gateway's provider-neutral request and the Claude Messages API.
// The direct API and Bedrock (Mantle endpoint) take the same request body; only the model id,
// the endpoint and authentication differ. Keeping one mapping means one contract to test.
import Anthropic from "@anthropic-ai/sdk";
import { LLMError, type LLMRequest, type LLMResponse } from "./types.ts";

type ProviderResult = Omit<LLMResponse, "route" | "region" | "replayed" | "requestHash">;

/**
 * thinking "off" per model (claude-api skill, model notes): Haiku 5.5 accepts `disabled` at effort
 * high or below; Sonnet 5.5 rejects `disabled` with a 400 and uses `between_tools` instead.
 * Other models: leave thinking unset (model default).
 */
export function thinkingOff(model: string): Anthropic.ThinkingConfigParam | undefined {
  if (model === "claude-sonnet-5-5") return { type: "between_tools" };
  if (model === "claude-haiku-5-5") return { type: "disabled" };
  return undefined;
}

export function toMessageParams(req: LLMRequest, providerModel: string): Anthropic.MessageCreateParamsNonStreaming {
  const thinking = req.thinking === "off" ? thinkingOff(req.model) : undefined;
  const system: Anthropic.MessageCreateParamsNonStreaming["system"] = req.cacheSystem
    ? [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }]
    : req.system;
  return {
    model: providerModel,
    max_tokens: req.maxTokens,
    system,
    messages: [
      {
        role: "user",
        content: req.user.map((c) =>
          c.type === "text"
            ? { type: "text" as const, text: c.text }
            : { type: "image" as const, source: { type: "base64" as const, media_type: c.mediaType, data: c.base64 } },
        ),
      },
    ],
    ...(thinking ? { thinking } : {}),
    output_config: {
      ...(req.effort ? { effort: req.effort } : {}),
      ...(req.outputSchema ? { format: { type: "json_schema" as const, schema: req.outputSchema } } : {}),
    },
  };
}

/** SDK request options: a deadline disables SDK retries (the caller decides to queue instead). */
export function requestOptions(req: LLMRequest): Anthropic.RequestOptions {
  return {
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.timeoutMs ? { timeout: req.timeoutMs, maxRetries: 0 } : {}),
  };
}

export function fromMessage(res: Anthropic.Message, req: LLMRequest, latencyMs: number): ProviderResult {
  const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  return {
    text,
    stopReason: res.stop_reason ?? "unknown",
    // Provenance uses the canonical model name; the provider's id is kept alongside.
    model: req.model,
    providerModel: res.model,
    usage: {
      inputTokens: res.usage.input_tokens,
      outputTokens: res.usage.output_tokens,
      cachedTokens: res.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: res.usage.cache_creation_input_tokens ?? 0,
    },
    latencyMs,
  };
}

/** Map SDK errors to LLMError kinds (SPEC-08 queues on rate_limit / overloaded / timeout). */
export function classifyError(e: unknown): LLMError {
  if (e instanceof LLMError) return e;
  if (e instanceof Anthropic.APIUserAbortError) return new LLMError("aborted", "request aborted");
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new LLMError("timeout", "request timed out");
  if (e instanceof Anthropic.APIError) {
    const s = e.status;
    const type = (e.error as { error?: { type?: string } } | undefined)?.error?.type ?? "";
    const text = e.message ?? "";
    // An unknown model / inference profile is a deployment error: fail loudly.
    const config =
      s === 404 ||
      (s === 400 &&
        /(?:model|inference profile).{0,60}(?:not found|invalid|unknown|does not exist|not available)|(?:invalid|unknown) model/i.test(
          text,
        ));
    const kind = config
      ? "config"
      : s === 429
        ? "rate_limit"
        : s === 529 || s === 503
          ? "overloaded"
          : s === 408
            ? "timeout"
            : s === 401 || s === 403
              ? "auth"
              : s === 400 || s === 413 || s === 422
                ? "invalid_request"
                : s && s >= 500
                  ? "server"
                  : "unknown";
    // Provider text is not copied: it may echo request content.
    return new LLMError(kind, `provider error ${s ?? "?"}${type ? ` ${type}` : ""}`, s);
  }
  if (e instanceof Anthropic.APIConnectionError) return new LLMError("server", "connection error");
  return new LLMError("unknown", (e as Error)?.name ?? "error");
}

/** Minimal surface both clients share (Anthropic and AnthropicBedrockMantle). */
export interface MessagesClient {
  messages: {
    create(
      body: Anthropic.MessageCreateParamsNonStreaming,
      options?: Anthropic.RequestOptions,
    ): PromiseLike<Anthropic.Message>;
  };
}
