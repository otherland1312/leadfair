// @relation(REQ-F-081, REQ-NF-074, scope=file)
// Outbound webhook delivery (SPEC-18). graphile-worker jobs carry ids only:
//   webhook.deliver {tenantId, deliveryId}      one delivery (ordering "none"), job key whd.<id>
//   webhook.drain   {tenantId, subscriptionId}  ordered subscriptions: oldest open delivery first,
//                                              queue + job key whq.<subscription>
// State machine of a delivery: pending -> delivering -> succeeded | retrying -> ... | dead.
//   - claim: a short transaction takes a lease (60 s, fencing token) and counts the attempt; no
//     transaction stays open across the HTTP call
//   - send: egress-guarded POST (SSRF rules of @leadfair/egress, 10 s total, no redirects, body not
//     read), Standard Webhooks headers, one signature per active secret
//   - record: 2xx = succeeded; 410 = dead + subscription disabled; anything else = retry with
//     exponential backoff and jitter (10 s x 3^n, max 1 h, +-25 %), last attempt at 24 h after the
//     event, then dead (dead-letter list = deliveries with status dead)
//   - N consecutive dead letters (default 5) disable the subscription (audited); re-enable via PATCH
//   - per-workspace limits (rate, in flight), the subscription creator's grant checked at claim,
//     and a sweeper for deliveries whose job died (maintenance job)
// At-least-once: a crash after the receiver answered but before the outcome was written repeats the
// delivery; receivers deduplicate on `webhook-id` (the event id). The clock is injectable, so the
// chaos suite runs 24 h+ of retries in virtual time.
import { randomUUID } from "node:crypto";
import type { Db, Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { EgressRefused, EgressTimeout, type EgressFetch, type EgressPolicy } from "@leadfair/egress";
import type { Keyring } from "../crm/secrets.ts";
import { log } from "../obs/log.ts";
import { TokenBuckets } from "../http/ratelimit.ts";
import { signatureHeader } from "./signature.ts";
import { UUID } from "../http/index.ts";

export const JOB_WEBHOOK_DELIVER = "webhook.deliver";
export const JOB_WEBHOOK_DRAIN = "webhook.drain";
export const JOB_WEBHOOK_MAINTENANCE = "webhook.maintenance";
/** graphile pool of all webhook jobs: its own slots, never the CRM push's */
export const WEBHOOK_POOL = "webhooks";
export const SECRET_PURPOSE = "webhook_secret";

export interface RetryPolicy {
  baseMs: number;
  factor: number;
  capMs: number;
  /** +- fraction of the delay */
  jitter: number;
  /** retries end this long after the event; then dead-letter */
  maxAgeMs: number;
  leaseMs: number;
  /** consecutive dead letters that disable a subscription (0 = never) */
  disableAfterDead: number;
}

export const DEFAULT_RETRY: RetryPolicy = {
  baseMs: 10_000,
  factor: 3,
  capMs: 3_600_000,
  jitter: 0.25,
  maxAgeMs: 24 * 3_600_000,
  leaseMs: 60_000,
  disableAfterDead: 5,
};

/**
 * Abuse limits per workspace, per API/worker process: a token bucket on delivery
 * attempts and a cap on attempts in flight. A delivery over a limit is rescheduled shortly (no
 * attempt is counted), so one workspace's burst or tarpit cannot hold every webhook slot.
 */
export interface DeliveryLimits {
  tenantRatePerSec: number;
  tenantBurst: number;
  tenantInFlight: number;
}
export const DEFAULT_LIMITS: DeliveryLimits = { tenantRatePerSec: 20, tenantBurst: 50, tenantInFlight: 2 };

export interface Clock {
  now(): number;
}

export interface WebhookRuntime {
  db: Db;
  jobs: JobRunner;
  keyring: Keyring;
  fetch: EgressFetch;
  clock?: Clock;
  random?: () => number;
  retry?: Partial<RetryPolicy>;
  limits?: Partial<DeliveryLimits>;
}

/** Delay before the attempt after `attempts` failed ones (attempts >= 1). */
export function nextDelayMs(attempts: number, p: RetryPolicy, rand: () => number = Math.random): number {
  const raw = Math.min(p.capMs, p.baseMs * p.factor ** Math.max(0, attempts - 1));
  return Math.max(Math.min(1000, p.baseMs), Math.round(raw * (1 - p.jitter + 2 * p.jitter * rand())));
}

export function webhookEgressFromEnv(env: Record<string, string | undefined> = process.env): EgressPolicy {
  const allowHttp = env.WEBHOOK_EGRESS_ALLOW_HTTP === "true";
  const allowPrivate = env.WEBHOOK_EGRESS_ALLOW_PRIVATE === "true";
  if (env.NODE_ENV === "production" && (allowHttp || allowPrivate))
    throw new Error("WEBHOOK_EGRESS_ALLOW_HTTP / _ALLOW_PRIVATE are refused in production");
  // HTTPS on 443 / 8443 only (no port scanning of third parties); any port with the dev override.
  // 5 s total per attempt by default (a tarpit holds a slot for at most that long).
  return {
    allowHttp,
    allowPrivate,
    ...(allowHttp ? {} : { allowPorts: [443, 8443] }),
    timeoutMs: Number(env.WEBHOOK_TIMEOUT_MS ?? 5_000),
    maxBytes: 64 * 1024,
  };
}

export function classifyError(e: unknown): string {
  if (e instanceof EgressRefused) return "egress_refused";
  if (e instanceof EgressTimeout) return "timeout";
  const code = (e as NodeJS.ErrnoException)?.code ?? "";
  if (code === "ECONNREFUSED") return "connection_refused";
  if (code === "ECONNRESET" || code === "EPIPE") return "connection_reset";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns_error";
  if (code === "ETIMEDOUT" || code === "ABORT_ERR") return "timeout";
  if (/CERT|TLS|SSL|SELF_SIGNED/i.test(code)) return "tls_error";
  return "network_error";
}

export type Outcome =
  | { kind: "succeeded" | "dead" | "done" | "gone" | "handoff" }
  | { kind: "retrying" | "not_due" | "busy" | "throttled"; at: number }
  | { kind: "lost" };

const sys = (tenantId: string) => ({ tenantId, actor: { type: "system" as const, id: "webhooks" } });

export class WebhookDeliverer {
  readonly policy: RetryPolicy;
  /** mutable so tests can tighten them */
  limits: DeliveryLimits;
  private readonly buckets: TokenBuckets;
  private readonly inFlight = new Map<string, number>();
  private readonly rt: WebhookRuntime;
  private readonly clock: Clock;
  private readonly rand: () => number;
  constructor(rt: WebhookRuntime) {
    this.rt = rt;
    this.policy = { ...DEFAULT_RETRY, ...rt.retry };
    this.limits = { ...DEFAULT_LIMITS, ...rt.limits };
    this.clock = rt.clock ?? { now: () => Date.now() };
    this.buckets = new TokenBuckets(() => this.clock.now(), 10_000);
    this.rand = rt.random ?? Math.random;
  }

  private enqueueDeliver(tx: Tx, tenantId: string, deliveryId: string, at: number) {
    return this.rt.jobs.enqueue(
      tx.client,
      JOB_WEBHOOK_DELIVER,
      { tenantId, deliveryId },
      { jobKey: `whd.${deliveryId}`, runAt: new Date(at), maxAttempts: 25 },
    );
  }
  enqueueDrain(tx: Tx, tenantId: string, subscriptionId: string, at: number) {
    return this.rt.jobs.enqueue(
      tx.client,
      JOB_WEBHOOK_DRAIN,
      { tenantId, subscriptionId },
      { jobKey: `whq.${subscriptionId}`, queue: `whq.${subscriptionId}`, runAt: new Date(at), maxAttempts: 25 },
    );
  }
  now() {
    return this.clock.now();
  }
  /** Schedule a delivery (redelivery through the API): the right job for the subscription's ordering. */
  async schedule(tx: Tx, deliveryId: string, subscriptionId: string, ordering: string) {
    const now = this.clock.now();
    if (ordering === "per_subscription") await this.enqueueDrain(tx, tx.ctx.tenantId, subscriptionId, now);
    else await this.enqueueDeliver(tx, tx.ctx.tenantId, deliveryId, now);
  }

  /** One attempt of one delivery, if it is due. `ordered`: called by the drain (it schedules itself). */
  async deliver(tenantId: string, deliveryId: string, opts: { ordered?: boolean } = {}): Promise<Outcome> {
    // per-workspace limits first: over a limit, the attempt is moved (not counted, no slot held)
    const flying = this.inFlight.get(tenantId) ?? 0;
    const take =
      flying < this.limits.tenantInFlight
        ? this.buckets.take(`d:${tenantId}`, {
            capacity: this.limits.tenantBurst,
            ratePerSec: this.limits.tenantRatePerSec,
          })
        : null;
    if (!take || !take.allowed) {
      const at = this.clock.now() + (take ? Math.max(250, take.retryAfterSec * 1000) : 1000);
      if (!opts.ordered)
        await this.rt.db.command(sys(tenantId), (tx) => this.enqueueDeliver(tx, tenantId, deliveryId, at));
      return { kind: "throttled", at };
    }
    this.inFlight.set(tenantId, flying + 1);
    try {
      return await this.attempt(tenantId, deliveryId, opts);
    } finally {
      const n = (this.inFlight.get(tenantId) ?? 1) - 1;
      if (n <= 0) this.inFlight.delete(tenantId);
      else this.inFlight.set(tenantId, n);
    }
  }

  private async attempt(tenantId: string, deliveryId: string, opts: { ordered?: boolean }): Promise<Outcome> {
    const now = this.clock.now();
    const p = this.policy;
    const claim = await this.rt.db.command(sys(tenantId), async (tx) => {
      const r = (
        await tx.q(
          `select d.id, d.status, d.attempts, d.next_attempt_at, d.lease_until, d.created_at, d.event_id, d.subscription_id,
                  s.url, s.status as sub_status, s.deleted_at as sub_deleted, s.ordering, s.secret,
                  _lc_webhook_creator_ok(d.tenant_id, s.created_by, d.event_type) as creator_ok,
                  o.type, o.payload, o.created_at as occurred_at
           from webhook_delivery d
           join webhook_subscription s on s.tenant_id = d.tenant_id and s.id = d.subscription_id
           join outbox_event o on o.tenant_id = d.tenant_id and o.id = d.outbox_id
           where d.tenant_id = $1 and d.id = $2 for update of d`,
          [tenantId, deliveryId],
        )
      ).rows[0];
      if (!r) return { kind: "gone" } as const;
      if (r.status === "succeeded" || r.status === "dead") return { kind: "done" } as const;
      if (r.sub_status === "disabled" || r.sub_deleted || !r.creator_ok) {
        // a revoked / expired key or a removed admin no longer receives anything
        await tx.q(
          "update webhook_delivery set status = 'dead', next_attempt_at = null, lease_token = null, lease_until = null, last_error = $3 where tenant_id = $1 and id = $2",
          [tenantId, deliveryId, r.creator_ok ? "endpoint_disabled" : "creator_not_allowed"],
        );
        return { kind: "dead" } as const;
      }
      if (!opts.ordered && r.ordering === "per_subscription") {
        await this.enqueueDrain(tx, tenantId, r.subscription_id, now);
        return { kind: "handoff" } as const;
      }
      if (r.status === "delivering" && new Date(r.lease_until).getTime() > now) {
        const at = new Date(r.lease_until).getTime() + 1000;
        if (!opts.ordered) await this.enqueueDeliver(tx, tenantId, deliveryId, at);
        return { kind: "busy", at } as const;
      }
      // the retry window is over (a late worker): dead-letter without another attempt. Not counted
      // towards auto-disable: a backlog of ours says nothing about the receiver.
      if (now >= new Date(r.created_at).getTime() + p.maxAgeMs) {
        await tx.q(
          "update webhook_delivery set status = 'dead', next_attempt_at = null, lease_token = null, lease_until = null, last_error = coalesce(last_error, 'expired') where tenant_id = $1 and id = $2",
          [tenantId, deliveryId],
        );
        return { kind: "dead" } as const;
      }
      // a URL change is re-verified first: the delivery waits, inside its retry window
      if (r.sub_status === "unverified") {
        const at = now + 60_000;
        await tx.q(
          "update webhook_delivery set status = 'retrying', next_attempt_at = $3, last_error = 'endpoint_unverified' where tenant_id = $1 and id = $2",
          [tenantId, deliveryId, new Date(at)],
        );
        if (!opts.ordered) await this.enqueueDeliver(tx, tenantId, deliveryId, at);
        return { kind: "not_due", at } as const;
      }
      const due = r.next_attempt_at ? new Date(r.next_attempt_at).getTime() : now;
      if (due > now) {
        if (!opts.ordered) await this.enqueueDeliver(tx, tenantId, deliveryId, due);
        return { kind: "not_due", at: due } as const;
      }
      const token = randomUUID();
      await tx.q(
        `update webhook_delivery set status = 'delivering', attempts = attempts + 1, lease_token = $3, lease_until = $4,
           first_attempt_at = coalesce(first_attempt_at, $5), last_attempt_at = $5 where tenant_id = $1 and id = $2`,
        [tenantId, deliveryId, token, new Date(now + p.leaseMs), new Date(now)],
      );
      // current secret + every retired one still inside its overlap (several may sign)
      const retired = await tx.q(
        "select secret from webhook_secret where tenant_id = $1 and subscription_id = $2 and expires_at > $3 order by id desc limit 4",
        [tenantId, r.subscription_id, new Date(now)],
      );
      const secrets: Buffer[] = [r.secret, ...retired.rows.map((x) => x.secret as Buffer)];
      const opened: string[] = [];
      for (const s of secrets)
        opened.push(await this.rt.keyring.open<string>(tenantId, SECRET_PURPOSE, r.subscription_id, s, tx.client));
      return { kind: "claimed", r, token, attempt: Number(r.attempts) + 1, secrets: opened } as const;
    });
    if (claim.kind !== "claimed") return claim;

    const { r, token, attempt, secrets } = claim;
    const body = JSON.stringify({
      id: r.event_id,
      type: r.type,
      timestamp: new Date(r.occurred_at).toISOString(),
      tenantId,
      data: r.payload,
    });
    const ts = Math.floor(now / 1000);
    let status: number | null = null;
    let error: string | null = null;
    const t0 = performance.now();
    try {
      const res = await this.rt.fetch(r.url, {
        method: "POST",
        readBody: false,
        headers: {
          "content-type": "application/json",
          "user-agent": "leadfair-webhooks/1",
          "webhook-id": r.event_id,
          "webhook-timestamp": String(ts),
          "webhook-signature": signatureHeader(secrets, r.event_id, ts, body),
        },
        body,
      });
      status = res.status;
      if (status >= 300 && status < 400) error = "redirect_not_followed";
      else if (status < 200 || status >= 300) error = `http_${status}`;
    } catch (e) {
      error = classifyError(e);
      if (e instanceof EgressRefused)
        log("warn", "webhook delivery refused by the egress guard", { deliveryId, reason: e.message });
    }
    const latencyMs = Math.round(performance.now() - t0);
    return this.record(tenantId, deliveryId, token, attempt, { status, error, latencyMs }, opts.ordered ?? false);
  }

  private async record(
    tenantId: string,
    deliveryId: string,
    token: string,
    attempt: number,
    res: { status: number | null; error: string | null; latencyMs: number },
    ordered: boolean,
  ): Promise<Outcome> {
    const now = this.clock.now();
    const p = this.policy;
    return this.rt.db.command(sys(tenantId), async (tx) => {
      const d = (
        await tx.q(
          "select status, lease_token, created_at, subscription_id from webhook_delivery where tenant_id = $1 and id = $2 for update",
          [tenantId, deliveryId],
        )
      ).rows[0];
      // erased with its lead while the request was in flight: nothing to record
      if (!d) return { kind: "lost" } as const;
      await tx.q(
        "insert into webhook_attempt (tenant_id, delivery_id, attempt, at, status_code, error, latency_ms) values ($1, $2, $3, $4, $5, $6, $7)",
        [tenantId, deliveryId, attempt, new Date(now), res.status, res.error, res.latencyMs],
      );
      // fencing: a lease that expired and was taken over is not ours to settle
      if (d.lease_token !== token || d.status !== "delivering") return { kind: "lost" } as const;
      const base = "lease_token = null, lease_until = null, last_status_code = $3, last_error = $4";
      if (res.error === null) {
        await tx.q(
          `update webhook_delivery set status = 'succeeded', delivered_at = $5, next_attempt_at = null, ${base} where tenant_id = $1 and id = $2`,
          [tenantId, deliveryId, res.status, null, new Date(now)],
        );
        await tx.q(
          "update webhook_subscription set consecutive_dead = 0 where tenant_id = $1 and id = $2 and consecutive_dead <> 0",
          [tenantId, d.subscription_id],
        );
        return { kind: "succeeded" } as const;
      }
      const deadline = new Date(d.created_at).getTime() + p.maxAgeMs;
      if (res.status === 410 || now >= deadline - 1000) {
        await tx.q(
          `update webhook_delivery set status = 'dead', next_attempt_at = null, ${base} where tenant_id = $1 and id = $2`,
          [tenantId, deliveryId, res.status, res.error],
        );
        await this.afterDead(tx, d.subscription_id, res.status === 410 ? "the receiver answered 410 Gone" : null);
        log("warn", "webhook delivery dead-lettered", { deliveryId, attempts: attempt, last: res.error });
        return { kind: "dead" } as const;
      }
      // the last attempt is scheduled just inside the window; a failure there dead-letters
      const at = Math.min(now + nextDelayMs(attempt, p, this.rand), deadline - 1000);
      await tx.q(
        `update webhook_delivery set status = 'retrying', next_attempt_at = $5, ${base} where tenant_id = $1 and id = $2`,
        [tenantId, deliveryId, res.status, res.error, new Date(at)],
      );
      if (!ordered) await this.enqueueDeliver(tx, tenantId, deliveryId, at);
      return { kind: "retrying", at } as const;
    });
  }

  /** Count a dead letter; disable the subscription on 410 or after N in a row (audited). */
  private async afterDead(tx: Tx, subscriptionId: string, forceReason: string | null) {
    const t = tx.ctx.tenantId;
    const n = (
      await tx.q(
        "update webhook_subscription set consecutive_dead = consecutive_dead + 1 where tenant_id = $1 and id = $2 returning consecutive_dead, status",
        [t, subscriptionId],
      )
    ).rows[0];
    if (!n || n.status !== "active") return;
    const limit = this.policy.disableAfterDead;
    const reason =
      forceReason ??
      (limit > 0 && n.consecutive_dead >= limit
        ? `${n.consecutive_dead} deliveries in a row were dead-lettered`
        : null);
    if (!reason) return;
    await tx.q(
      "update webhook_subscription set status = 'disabled', disabled_reason = $3, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
      [t, subscriptionId, reason],
    );
    await tx.q(
      "update webhook_delivery set status = 'dead', next_attempt_at = null, lease_token = null, lease_until = null, last_error = coalesce(last_error, 'endpoint_disabled') where tenant_id = $1 and subscription_id = $2 and status in ('pending', 'retrying')",
      [t, subscriptionId],
    );
    await tx.audit("webhook.disabled", "webhook_subscription", subscriptionId, { reason });
    log("warn", "webhook subscription disabled", { subscriptionId, reason });
  }

  /** Ordered subscription: deliver open deliveries oldest first; stop at the first one that must wait. */
  async drain(tenantId: string, subscriptionId: string, maxPerRun = 20, maxRunMs = 20_000): Promise<void> {
    // a drain holds a slot for a bounded time, then hands over to a fresh job
    const end = Date.now() + maxRunMs;
    for (let i = 0; i < maxPerRun && Date.now() < end; i++) {
      const head = await this.rt.db.read(tenantId, (q) =>
        q.query(
          "select id from webhook_delivery where tenant_id = $1 and subscription_id = $2 and status in ('pending', 'delivering', 'retrying') order by seq limit 1",
          [tenantId, subscriptionId],
        ),
      );
      if (!head.rows[0]) return;
      const r = await this.deliver(tenantId, head.rows[0].id, { ordered: true });
      if (r.kind === "retrying" || r.kind === "not_due" || r.kind === "busy" || r.kind === "throttled") {
        await this.rt.db.command(sys(tenantId), (tx) => this.enqueueDrain(tx, tenantId, subscriptionId, r.at));
        return;
      }
      if (r.kind === "lost") {
        await this.rt.db.command(sys(tenantId), (tx) =>
          this.enqueueDrain(tx, tenantId, subscriptionId, this.clock.now() + this.policy.leaseMs),
        );
        return;
      }
    }
    await this.rt.db.command(sys(tenantId), (tx) => this.enqueueDrain(tx, tenantId, subscriptionId, this.clock.now()));
  }
}

export function registerWebhookJobs(rt: WebhookRuntime): WebhookDeliverer {
  const d = new WebhookDeliverer(rt);
  rt.jobs.register(
    JOB_WEBHOOK_DELIVER,
    async (p) => {
      if (!p.deliveryId || !UUID.test(p.deliveryId)) return;
      await d.deliver(p.tenantId, p.deliveryId);
    },
    { pool: WEBHOOK_POOL },
  );
  rt.jobs.register(
    JOB_WEBHOOK_DRAIN,
    async (p) => {
      if (!p.subscriptionId || !UUID.test(p.subscriptionId)) return;
      await d.drain(p.tenantId, p.subscriptionId);
    },
    { pool: WEBHOOK_POOL },
  );
  return d;
}

/**
 * Sweeper: re-enqueue open deliveries that no live job will run any more (the job failed
 * permanently, or its worker died holding the graphile lock). Due + grace for pending / retrying,
 * an expired lease for delivering. The job key makes this idempotent: an unlocked job is replaced,
 * a locked (dead) one loses its key and a fresh job runs. Called by the maintenance job.
 */
export async function sweepDeliveries(d: WebhookDeliverer, tx: Tx, graceMs = 120_000, max = 500): Promise<number> {
  const t = tx.ctx.tenantId;
  const now = d.now();
  const rows = (
    await tx.q(
      `select d.id, d.subscription_id, s.ordering from webhook_delivery d
         join webhook_subscription s on s.tenant_id = d.tenant_id and s.id = d.subscription_id
        where d.tenant_id = $1 and ((d.status in ('pending', 'retrying') and d.next_attempt_at < $2) or (d.status = 'delivering' and d.lease_until < $2))
        order by d.seq limit $3`,
      [t, new Date(now - graceMs), max],
    )
  ).rows;
  const drained = new Set<string>();
  for (const r of rows) {
    if (r.ordering === "per_subscription") {
      if (drained.has(r.subscription_id)) continue;
      drained.add(r.subscription_id);
    }
    await d.schedule(tx, r.id, r.subscription_id, r.ordering);
  }
  return rows.length;
}
