// In-process rate limiters. Each API process keeps its own counters, so a deployment with N API
// processes allows up to N times the configured rate; a shared store (Postgres or Redis) is needed
// before the API scales out horizontally (docs/self-hosting.md).
//   RateLimiter   fixed one-minute window per principal and per tenant (extraction, exports, lookups)
//   TokenBuckets  token buckets with burst and refill (public API /v1, sync uploads, webhook egress)

/** Fixed one-minute window per principal and per tenant. */
export class RateLimiter {
  private perPrincipal: number;
  private perTenant: number;
  private windows = new Map<string, { start: number; n: number }>();
  private now: () => number;
  constructor(opts: { perPrincipalPerMin: number; perTenantPerMin: number }, now: () => number = Date.now) {
    this.perPrincipal = opts.perPrincipalPerMin;
    this.perTenant = opts.perTenantPerMin;
    this.now = now;
  }
  /** Count one request. Returns 0 when allowed, else the seconds until the window resets. */
  take(tenantId: string, principal: string): number {
    const t = this.now();
    const hit = (key: string, max: number) => {
      const w = this.windows.get(key);
      if (!w || t - w.start >= 60_000) {
        this.windows.set(key, { start: t, n: 1 });
        return 0;
      }
      if (w.n >= max) return Math.ceil((w.start + 60_000 - t) / 1000);
      w.n++;
      return 0;
    };
    const a = hit(`p:${tenantId}:${principal}`, this.perPrincipal);
    if (a) return a;
    const b = hit(`t:${tenantId}`, this.perTenant);
    if (this.windows.size > 50_000)
      for (const [k, w] of this.windows) if (t - w.start >= 60_000) this.windows.delete(k);
    return b;
  }
}

/** Token buckets keyed by string, LRU-capped. */
export interface BucketPolicy {
  /** burst size */
  capacity: number;
  /** refill per second */
  ratePerSec: number;
}

export interface TakeResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** seconds until the bucket is full again */
  resetSec: number;
  /** when refused: seconds until one token is available */
  retryAfterSec: number;
  /** when refused: milliseconds until one token is available */
  retryAfterMs: number;
}

export class TokenBuckets {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private readonly now: () => number;
  private readonly maxKeys: number;
  constructor(now: () => number = Date.now, maxKeys = 100_000) {
    this.now = now;
    this.maxKeys = maxKeys;
  }
  get size() {
    return this.buckets.size;
  }
  take(key: string, policy: BucketPolicy, cost = 1): TakeResult {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: policy.capacity, at: t };
    b.tokens = Math.min(policy.capacity, b.tokens + ((t - b.at) / 1000) * policy.ratePerSec);
    b.at = t;
    const allowed = b.tokens >= cost;
    if (allowed) b.tokens -= cost;
    this.buckets.delete(key);
    this.buckets.set(key, b); // LRU order
    if (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    return {
      allowed,
      limit: policy.capacity,
      remaining: Math.max(0, Math.floor(b.tokens)),
      resetSec: Math.ceil((policy.capacity - b.tokens) / policy.ratePerSec),
      retryAfterSec: allowed ? 0 : Math.max(1, Math.ceil((cost - b.tokens) / policy.ratePerSec)),
      retryAfterMs: allowed ? 0 : Math.ceil(((cost - b.tokens) / policy.ratePerSec) * 1000),
    };
  }
}
