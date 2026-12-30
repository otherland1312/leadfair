// Per-tenant, per-integration rate limiting (SPEC-12): a token bucket per named bucket, plus a
// pause set from CRM signals (429, Retry-After, HubSpot/Salesforce limit headers).
// Reservation style: acquire() always takes the tokens and returns how long the caller must wait,
// so concurrent callers queue fairly instead of stampeding when the bucket refills.
import { AsyncLocalStorage } from "node:async_hooks";
import { ConnectorError } from "./errors.ts";
import type { RateLimitPolicy } from "./types.ts";

export interface RateLimiter {
  /** reserve `cost` tokens in `bucket`; resolves after the wait. Throws rateLimited if the wait is too long. */
  acquire(bucket: string, cost?: number): Promise<number>;
  /** stop all calls until `untilMs` (epoch ms) */
  pause(untilMs: number, reason: string): Promise<void>;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** Pure token-bucket step, shared by the memory and the Postgres limiter. */
export function reserve(
  state: { tokens: number; updatedAt: number; pausedUntil: number },
  bucket: { capacity: number; refillPerSec: number },
  cost: number,
  now: number,
): { tokens: number; waitMs: number } {
  const refilled = Math.min(bucket.capacity, state.tokens + ((now - state.updatedAt) / 1000) * bucket.refillPerSec);
  const tokens = refilled - cost;
  const bucketWait = tokens >= 0 ? 0 : Math.ceil((-tokens / bucket.refillPerSec) * 1000);
  return { tokens, waitMs: Math.max(bucketWait, state.pausedUntil - now, 0) };
}

export class MemoryRateLimiter implements RateLimiter {
  private state = new Map<string, { tokens: number; updatedAt: number; pausedUntil: number }>();
  private pausedUntil = 0;
  private readonly policy: RateLimitPolicy;
  private readonly clock: Clock;
  constructor(policy: RateLimitPolicy, clock: Clock = realClock) {
    this.policy = policy;
    this.clock = clock;
  }
  async acquire(bucket: string, cost = 1) {
    const b = this.policy.buckets[bucket] ?? this.policy.buckets.default;
    if (!b) throw new Error(`no rate-limit bucket ${bucket}`);
    const now = this.clock.now();
    const s = this.state.get(bucket) ?? { tokens: b.capacity, updatedAt: now, pausedUntil: 0 };
    const r = reserve({ ...s, pausedUntil: this.pausedUntil }, b, cost, now);
    if (r.waitMs > this.policy.maxInlineWaitMs) {
      throw new ConnectorError(`rate limited (${bucket}): wait ${r.waitMs} ms`, true, 429, {
        code: "RATE_LIMIT",
        rateLimited: true,
        retryAfterMs: r.waitMs,
      });
    }
    this.state.set(bucket, { tokens: r.tokens, updatedAt: now, pausedUntil: 0 });
    if (r.waitMs > 0) {
      currentMeter()?.addRateLimited(r.waitMs);
      await this.clock.sleep(r.waitMs);
    }
    return r.waitMs;
  }
  async pause(untilMs: number, _reason?: string) {
    this.pausedUntil = Math.max(this.pausedUntil, untilMs);
  }
}

export class NoRateLimiter implements RateLimiter {
  async acquire() {
    return 0;
  }
  async pause() {}
}

// @relation(REQ-NF-003, scope=range_start)
// ---------- call meter (rate-limit time is excluded from the latency SLO and logged) ----------
export class CallMeter {
  calls = 0;
  crmMs = 0;
  rateLimitedMs = 0;
  retries = 0;
  addCall(ms: number) {
    this.calls++;
    this.crmMs += ms;
  }
  addRateLimited(ms: number) {
    this.rateLimitedMs += ms;
  }
  toJSON() {
    return {
      calls: this.calls,
      crmMs: Math.round(this.crmMs),
      rateLimitedMs: Math.round(this.rateLimitedMs),
      retries: this.retries,
    };
  }
}
// @relation(REQ-NF-003, scope=range_end)
const meterStore = new AsyncLocalStorage<CallMeter>();
export const withMeter = <T>(m: CallMeter, fn: () => Promise<T>) => meterStore.run(m, fn);
export const currentMeter = () => meterStore.getStore();
