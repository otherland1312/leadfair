// Booth signal dispatcher (contract: packages/domain/src/signal.ts).
//   emitSignal(tx, jobs, input)     producer side, inside the causing transaction: one booth_signal row per dedupe key
//                                   + job signal.fanout (ids only, job key sigf.<signal>)
//   signal.fanout {tenantId, signalId}           one booth_signal_delivery row + job signal.deliver per channel
//                                                that handles the kind (job key sigd.<signal>.<channel>)
//   signal.deliver {tenantId, signalId, channel} one attempt: claim (lease, attempt counted) -> resolve the
//                                                pointer-only view -> channel.deliver() -> record the outcome
// Delivery state: pending -> delivering -> succeeded | skipped | retrying -> ... | dead. A retry is rescheduled with
// backoff (or the channel's retryAfterMs); a signal past expires_at is skipped ("expired"), one older than maxAgeMs
// goes dead ("too_old"); a conversation that was deleted or erased is skipped ("conversation_gone"). No transaction
// stays open across channel.deliver(). At-least-once: channels are idempotent per (signal, channel).
import type { Db, Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import {
  SIGNAL_CHANNEL_ID,
  SignalInput,
  signalCollapseKey,
  signalDedupeKey,
  type Signal,
  type SignalChannel,
  type SignalChannelResult,
  type SignalView,
} from "@leadfair/domain";
import { log } from "../obs/log.ts";
import { nextDelayMs, type Clock, type RetryPolicy } from "../webhooks/deliver.ts";

export const JOB_SIGNAL_FANOUT = "signal.fanout";
export const JOB_SIGNAL_DELIVER = "signal.deliver";

export interface SignalRetryPolicy extends Pick<RetryPolicy, "baseMs" | "factor" | "capMs" | "jitter" | "leaseMs"> {
  /** attempts per (signal, channel) before the delivery goes dead */
  maxAttempts: number;
  /** a signal older than this is not delivered any more (dead, "too_old") */
  maxAgeMs: number;
}
// @relation(US-249-AC2, scope=range_start)
/** Short: booth signals are only useful within minutes (help: 5 s target). */
export const DEFAULT_SIGNAL_RETRY: SignalRetryPolicy = {
  baseMs: 2_000,
  factor: 3,
  capMs: 300_000,
  jitter: 0.2,
  leaseMs: 30_000,
  maxAttempts: 8,
  maxAgeMs: 6 * 3_600_000,
};
// @relation(US-249-AC2, scope=range_end)

export interface SignalDeps {
  db: Db;
  jobs: JobRunner;
  channels: readonly SignalChannel[];
  clock?: Clock;
  random?: () => number;
  retry?: Partial<SignalRetryPolicy>;
}

export type DeliverOutcome =
  | { kind: "succeeded" | "skipped" | "dead"; reason?: string }
  | { kind: "retrying" | "busy" | "not_due"; at: number }
  | { kind: "done" | "gone" };

const sys = (tenantId: string) => ({ tenantId, actor: { type: "system" as const, id: "signals" } });
const errText = (s: string) => s.replace(/[^\x20-\x7e]/g, "?").slice(0, 300);

interface SignalRow {
  id: string;
  tenant_id: string;
  event_id: string;
  kind: Signal["kind"];
  lead_id: string | null;
  source_id: string;
  dedupe_key: string;
  recipients: string[];
  actor_user_id: string | null;
  actor_label: string | null;
  created_at: Date;
  expires_at: Date | null;
}
const toSignal = (r: SignalRow): Signal => ({
  id: r.id,
  tenantId: r.tenant_id,
  eventId: r.event_id,
  kind: r.kind,
  leadId: r.lead_id,
  sourceId: r.source_id,
  dedupeKey: r.dedupe_key,
  recipients: r.recipients ?? [],
  actorUserId: r.actor_user_id,
  actorLabel: r.actor_label,
  createdAt: new Date(r.created_at).toISOString(),
  expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
});

/**
 * Producer entry point: write the signal in the caller's transaction and schedule its fan-out. Idempotent per
 * (tenant, dedupe key): a second emit with the same key returns the first signal's id and `created: false`.
 */
export async function emitSignal(
  tx: Tx,
  jobs: JobRunner,
  input: SignalInput,
): Promise<{ id: string; created: boolean }> {
  const i = SignalInput.parse(input);
  const dedupe = signalDedupeKey(i);
  const ins = await tx.q<{ id: string }>(
    `insert into booth_signal (tenant_id, event_id, kind, lead_id, source_id, dedupe_key, recipients, actor_user_id, actor_label, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7::uuid[], $8, $9, $10)
     on conflict (tenant_id, dedupe_key) do nothing returning id`,
    [
      tx.ctx.tenantId,
      i.eventId,
      i.kind,
      i.leadId,
      i.sourceId,
      dedupe,
      [...new Set(i.recipients)],
      i.actorUserId,
      i.actorLabel || null,
      i.expiresAt,
    ],
  );
  if (ins.rows[0]) {
    const id = ins.rows[0].id;
    await jobs.enqueue(
      tx.client,
      JOB_SIGNAL_FANOUT,
      { tenantId: tx.ctx.tenantId, signalId: id },
      { jobKey: `sigf.${id}`, maxAttempts: 10 },
    );
    return { id, created: true };
  }
  const old = await tx.q<{ id: string }>("select id from booth_signal where tenant_id = $1 and dedupe_key = $2", [
    tx.ctx.tenantId,
    dedupe,
  ]);
  return { id: old.rows[0]!.id, created: false };
}

export class SignalDispatcher {
  readonly policy: SignalRetryPolicy;
  private readonly d: SignalDeps;
  private readonly byId: Map<string, SignalChannel>;
  private readonly clock: Clock;
  private readonly rand: () => number;
  constructor(d: SignalDeps) {
    this.d = d;
    this.policy = { ...DEFAULT_SIGNAL_RETRY, ...d.retry };
    this.clock = d.clock ?? { now: () => Date.now() };
    this.rand = d.random ?? Math.random;
    this.byId = new Map();
    for (const c of d.channels) {
      if (!SIGNAL_CHANNEL_ID.test(c.id))
        throw new Error(`signal channel id ${JSON.stringify(c.id)}: [a-z][a-z0-9_.-]{0,39}`);
      if (this.byId.has(c.id)) throw new Error(`signal channel ${c.id} registered twice`);
      this.byId.set(c.id, c);
    }
  }
  get channels(): SignalChannel[] {
    return [...this.byId.values()];
  }
  emit(tx: Tx, input: SignalInput) {
    return emitSignal(tx, this.d.jobs, input);
  }

  private enqueueDeliver(tx: Tx, tenantId: string, signalId: string, channel: string, at: number) {
    return this.d.jobs.enqueue(
      tx.client,
      JOB_SIGNAL_DELIVER,
      { tenantId, signalId, channel },
      { jobKey: `sigd.${signalId}.${channel}`, runAt: new Date(at), maxAttempts: 25 },
    );
  }

  /** One delivery row + job per channel that handles the signal's kind. Returns the channel ids. */
  async fanout(tenantId: string, signalId: string): Promise<string[]> {
    const now = this.clock.now();
    return this.d.db.command(sys(tenantId), async (tx) => {
      const s = (
        await tx.q<{ kind: Signal["kind"] }>("select kind from booth_signal where tenant_id = $1 and id = $2", [
          tenantId,
          signalId,
        ])
      ).rows[0];
      if (!s) return [];
      const out: string[] = [];
      for (const c of this.byId.values()) {
        if (!c.kinds.includes(s.kind)) continue;
        const r = await tx.q(
          "insert into booth_signal_delivery (tenant_id, signal_id, channel, next_attempt_at) values ($1, $2, $3, $4) on conflict do nothing returning channel",
          [tenantId, signalId, c.id, new Date(now)],
        );
        if (r.rowCount) await this.enqueueDeliver(tx, tenantId, signalId, c.id, now);
        out.push(c.id);
      }
      return out;
    });
  }

  /** Pointer-only display values: the live conversation's company and the colleague's first name. */
  private async view(tenantId: string, s: Signal): Promise<SignalView | null> {
    const actorFirstName = s.actorLabel ? (s.actorLabel.trim().split(/\s+/)[0] ?? null) : null;
    if (!s.leadId) return { company: null, actorFirstName };
    const r = (
      await this.d.db.read(tenantId, (q) =>
        q.query<{ company: string | null }>(
          "select nullif(trim(contact ->> 'company'), '') as company from lead where tenant_id = $1 and id = $2 and deleted_at is null and erased_at is null",
          [tenantId, s.leadId],
        ),
      )
    ).rows[0];
    return r ? { company: r.company, actorFirstName } : null;
  }

  /** One attempt of one (signal, channel) delivery, if it is due. */
  async deliver(tenantId: string, signalId: string, channelId: string): Promise<DeliverOutcome> {
    const now = this.clock.now();
    const p = this.policy;
    const channel = this.byId.get(channelId);
    const claim = await this.d.db.command(sys(tenantId), async (tx) => {
      const r = (
        await tx.q(
          `select d.status, d.attempts, d.next_attempt_at, d.lease_until, s.*
           from booth_signal_delivery d join booth_signal s on s.tenant_id = d.tenant_id and s.id = d.signal_id
           where d.tenant_id = $1 and d.signal_id = $2 and d.channel = $3 for update of d`,
          [tenantId, signalId, channelId],
        )
      ).rows[0];
      if (!r) return { kind: "gone" } as const;
      if (r.status === "succeeded" || r.status === "skipped" || r.status === "dead") return { kind: "done" } as const;
      const end = async (status: "skipped" | "dead", reason: string) => {
        await tx.q(
          "update booth_signal_delivery set status = $4, next_attempt_at = null, lease_until = null, last_error = $5, updated_at = $6, done_at = $6 where tenant_id = $1 and signal_id = $2 and channel = $3",
          [tenantId, signalId, channelId, status, reason, new Date(now)],
        );
        return { kind: status === "dead" ? "dead" : "skipped", reason } as const;
      };
      if (r.status === "delivering" && r.lease_until && new Date(r.lease_until).getTime() > now) {
        const at = new Date(r.lease_until).getTime() + 1000;
        await this.enqueueDeliver(tx, tenantId, signalId, channelId, at);
        return { kind: "busy", at } as const;
      }
      if (r.status === "retrying" && r.next_attempt_at && new Date(r.next_attempt_at).getTime() > now) {
        const at = new Date(r.next_attempt_at).getTime();
        await this.enqueueDeliver(tx, tenantId, signalId, channelId, at);
        return { kind: "not_due", at } as const;
      }
      if (!channel) return end("dead", "channel_not_registered");
      if (r.expires_at && new Date(r.expires_at).getTime() <= now) return end("skipped", "expired");
      if (now >= new Date(r.created_at).getTime() + p.maxAgeMs) return end("dead", "too_old");
      if (r.attempts >= p.maxAttempts) return end("dead", "max_attempts");
      const attempts = (r.attempts as number) + 1;
      await tx.q(
        "update booth_signal_delivery set status = 'delivering', attempts = $4, lease_until = $5, updated_at = $6 where tenant_id = $1 and signal_id = $2 and channel = $3",
        [tenantId, signalId, channelId, attempts, new Date(now + p.leaseMs), new Date(now)],
      );
      return { kind: "claimed", attempts, signal: toSignal(r as SignalRow) } as const;
    });
    if (claim.kind !== "claimed") return claim;

    const view = await this.view(tenantId, claim.signal);
    let res: SignalChannelResult;
    if (!view) res = { status: "skipped", reason: "conversation_gone" };
    else {
      try {
        res = await channel!.deliver({
          signal: claim.signal,
          view,
          attempt: claim.attempts,
          collapseKey: signalCollapseKey(claim.signal),
        });
      } catch (e) {
        // no message text: it may echo a payload; the class name is enough to triage
        res = { status: "retry", error: `exception:${(e as Error)?.name ?? "unknown"}` };
      }
    }

    const done = this.clock.now();
    return this.d.db.command(sys(tenantId), async (tx) => {
      // fencing: only the claim that counted this attempt records its outcome
      const cur = (
        await tx.q(
          "select status, attempts from booth_signal_delivery where tenant_id = $1 and signal_id = $2 and channel = $3 for update",
          [tenantId, signalId, channelId],
        )
      ).rows[0];
      if (!cur || cur.status !== "delivering" || cur.attempts !== claim.attempts) return { kind: "done" } as const;
      const set = (status: string, error: string | null, next: number | null, final: boolean) =>
        tx.q(
          "update booth_signal_delivery set status = $4, last_error = $5, next_attempt_at = $6, lease_until = null, updated_at = $7, done_at = $8 where tenant_id = $1 and signal_id = $2 and channel = $3",
          [
            tenantId,
            signalId,
            channelId,
            status,
            error === null ? null : errText(error),
            next === null ? null : new Date(next),
            new Date(done),
            final ? new Date(done) : null,
          ],
        );
      switch (res.status) {
        case "sent":
          await set("succeeded", null, null, true);
          return { kind: "succeeded" } as const;
        case "skipped":
          await set("skipped", res.reason, null, true);
          return { kind: "skipped", reason: res.reason } as const;
        case "failed":
          await set("dead", res.error, null, true);
          log("warn", "signal delivery dead", { tenantId, signalId, channel: channelId, error: errText(res.error) });
          return { kind: "dead", reason: res.error } as const;
        case "retry": {
          if (claim.attempts >= p.maxAttempts) {
            await set("dead", res.error, null, true);
            log("warn", "signal delivery dead", {
              tenantId,
              signalId,
              channel: channelId,
              error: errText(res.error),
              attempts: claim.attempts,
            });
            return { kind: "dead", reason: res.error } as const;
          }
          const at =
            done +
            Math.max(
              0,
              res.retryAfterMs ??
                nextDelayMs(claim.attempts, { ...p, maxAgeMs: p.maxAgeMs, disableAfterDead: 0 }, this.rand),
            );
          await set("retrying", res.error, at, false);
          await this.enqueueDeliver(tx, tenantId, signalId, channelId, at);
          return { kind: "retrying", at } as const;
        }
      }
    });
  }
}

/** Register signal.fanout + signal.deliver. Called by the API process, the standalone worker and the test harness. */
export function registerSignalJobs(d: SignalDeps): SignalDispatcher {
  const dispatcher = new SignalDispatcher(d);
  d.jobs.register(
    JOB_SIGNAL_FANOUT,
    async (payload) => void (await dispatcher.fanout(payload.tenantId, payload.signalId!)),
  );
  d.jobs.register(
    JOB_SIGNAL_DELIVER,
    async (payload) => void (await dispatcher.deliver(payload.tenantId, payload.signalId!, payload.channel!)),
  );
  return dispatcher;
}
