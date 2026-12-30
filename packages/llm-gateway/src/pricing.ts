// @relation(REQ-NF-031, scope=file)
// Per-model list prices (USD per million tokens) for cost accounting (SPEC-26).
// Source: claude-api skill model notes (first-party list prices, 2026-11). Bedrock EU prices are
// assumed equal [A: verify against the AWS price list for eu-central-1 profiles].
// Cache writes use the 5-minute TTL (1.25x input); cache reads: Haiku 0.1x, Sonnet 5.5 $0.10.
import type { LLMUsage } from "./types.ts";

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export const PRICES_USD_PER_MTOK: Readonly<Record<string, ModelPrice>> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
};

/** Cost of one call in USD. `inputTokens` is the uncached input (Messages API usage semantics). */
export function costUsd(model: string, u: LLMUsage): number {
  const p = PRICES_USD_PER_MTOK[model];
  if (!p) throw new Error(`no price for model ${model}`);
  return (
    (u.inputTokens * p.input +
      u.outputTokens * p.output +
      u.cachedTokens * p.cacheRead +
      (u.cacheWriteTokens ?? 0) * p.cacheWrite) /
    1e6
  );
}
