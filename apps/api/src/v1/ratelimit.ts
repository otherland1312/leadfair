// @relation(REQ-NF-075, scope=file)
// Token-bucket rate limits of the public API (SPEC-17, defaults: 10 req/s, burst 50 per
// key; one bucket per API key, shared by its OAuth tokens, and one per tenant). In process: each
// API process keeps its own buckets. Headers follow the IETF
// RateLimit fields draft (RateLimit-Limit/-Remaining/-Reset, RateLimit-Policy) plus Retry-After.
import type { BucketPolicy, TakeResult } from "../http/ratelimit.ts";

export interface RateLimits {
  perKey: BucketPolicy;
  perTenant: BucketPolicy;
}

export const DEFAULT_LIMITS: RateLimits = {
  perKey: { capacity: 50, ratePerSec: 10 },
  perTenant: { capacity: 500, ratePerSec: 100 },
};

export function limitsFromEnv(env: Record<string, string | undefined> = process.env): RateLimits {
  const n = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    perKey: { capacity: n(env.API_RATE_BURST, 50), ratePerSec: n(env.API_RATE_PER_SEC, 10) },
    perTenant: { capacity: n(env.API_TENANT_RATE_BURST, 500), ratePerSec: n(env.API_TENANT_RATE_PER_SEC, 100) },
  };
}

export function rateHeaders(r: TakeResult, policy: BucketPolicy): Record<string, string> {
  const h: Record<string, string> = {
    "ratelimit-limit": String(r.limit),
    "ratelimit-remaining": String(r.remaining),
    "ratelimit-reset": String(r.resetSec),
    "ratelimit-policy": `${policy.capacity};w=${Math.ceil(policy.capacity / policy.ratePerSec)}`,
  };
  if (!r.allowed) h["retry-after"] = String(r.retryAfterSec);
  return h;
}
