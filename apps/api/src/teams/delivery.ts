// @relation(US-261, US-421, scope=file)
// Teams channel delivery. Cards go to the customer's Teams Workflows flow over its webhook URL.
//
//   booth_signal --(booth-signal dispatcher, channel "teams")--> TeamsSignalChannel.deliver()
//        one teams_post per matching channel (scope workspace or the signal's event, card type switched on),
//        idempotent on (channel, "sig:<signal id>"); job teams.drain per channel
//   teams.tenant (every 5 min per workspace, cron teams.tick): evening summaries due (digest_time in the event time
//        zone, once per channel × event × day), the daily warning mail for broken channels, and the sweeper (drain
//        channels with open posts whose job was lost)
//   teams.drain {tenantId, channelId}   (graphile queue tmq.<channel>: one at a time per channel, in order)
//        expire posts older than 6 h; rate window 25 posts / 300 s per channel (excess waits; when more queued posts
//        wait than the window allows, the queued top-lead cards merge into one "N more top leads" card); claim
//        (lease 30 s, attempt counted, no transaction across the HTTP call); render from live rows (pointer only:
//        an erased conversation sends nothing); POST through the egress guard (Workflows host allow-list, https 443,
//        public address pinned, no redirects, 8 s); record:
//          2xx              sent; the channel's failure counter goes back to 0
//          401 / 403 / 404 / 410  the flow is gone, off or its owner lost access: channel "broken" (paused) at once,
//                           warning mail to owners / admins, console banner; the post waits (expires after 6 h)
//          429              retry after Retry-After (default 60 s); not a failure
//          400 / 413        the flow refused the card: dead letter (counts as a failure)
//          other / network  retry with backoff (2 s × 3^n, cap 5 min, 8 attempts, then dead); 5 failures in a row
//                           set the channel "broken"
//        A successful test card (console) sets a broken channel back to "working" and resumes the queue.
// The state machine is the webhook one (ids-only jobs, lease with fencing, backoff with jitter, dead letter;
// nextDelayMs / classifyError of webhooks/deliver.ts), per channel instead of per subscription.
import type { Db, Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import {
  SIGNAL_KINDS,
  type Signal,
  type SignalChannel,
  type SignalChannelResult,
  type SignalDelivery,
  type SignalKind,
} from "@leadfair/domain";
import { egressFetch, EgressRefused, type EgressFetch } from "@leadfair/egress";
import { checkWorkflowsUrl, WORKFLOWS_HOSTS, type WorkflowsPolicy } from "@leadfair/egress/workflows";
import type { Keyring } from "../crm/secrets.ts";
import type { MailProvider } from "../mail/provider.ts";
import { als, log } from "../obs/log.ts";
import { perPersonEnabled } from "../privacy/works-council.ts";
import { classifyError, nextDelayMs, WEBHOOK_POOL, type Clock } from "../webhooks/deliver.ts";
import { firstNameOf, nameOf, TEAMS_ADDRESS_SQL } from "./address.ts";
import {
  CardTooLarge,
  consoleLink,
  renderCard,
  type CardInput,
  type CardLang,
  type MergedTopLeadsCard,
} from "./cards.ts";

export const TEAMS_SIGNAL_CHANNEL = "teams";
export const SEAL_PURPOSE = "teams.webhook";
export const JOB_TEAMS_DRAIN = "teams.drain";
export const JOB_TEAMS_TICK = "teams.tick";
export const JOB_TEAMS_TENANT = "teams.tenant";
export const JOB_TEAMS_WARN = "teams.warn";
export const TEAMS_TICK_CRON = "*/5 * * * *";
/** graphile pool of the Teams jobs: the outbound-webhook pool, so a slow flow never takes the CRM push's slots */
export const TEAMS_POOL = WEBHOOK_POOL;

export const CARD_TYPES = ["top_lead", "help", "handover", "key_account", "digest"] as const;
export type CardType = (typeof CARD_TYPES)[number];
/** the signal kinds the Teams channel posts (mentions are personal: push only) */
export const TEAMS_SIGNAL_KINDS: readonly SignalKind[] = SIGNAL_KINDS.filter((k): k is SignalKind => k !== "mention");

export interface TeamsPolicy {
  baseMs: number;
  factor: number;
  capMs: number;
  jitter: number;
  leaseMs: number;
  maxAttempts: number;
  /** a post older than this is not sent any more (skipped "expired") */
  maxAgeMs: number;
  /** consecutive failed posts that set the channel "broken" */
  failuresToBreak: number;
  /** Workflows / Teams limit: posts per window per channel */
  windowPosts: number;
  windowMs: number;
  /** default wait after a 429 without Retry-After */
  retryAfterMs: number;
  /** one warning mail per broken channel per this interval */
  warnEveryMs: number;
  /** after a failed test card, the next one waits this long */
  testCooldownMs: number;
  /** finished posts (sent, merged, skipped, dead) are deleted after this many days (WEBHOOK_RETENTION_DAYS) */
  retentionDays: number;
}
export const DEFAULT_TEAMS_POLICY: TeamsPolicy = {
  baseMs: 2_000,
  factor: 3,
  capMs: 300_000,
  jitter: 0.2,
  leaseMs: 30_000,
  maxAttempts: 8,
  maxAgeMs: 6 * 3_600_000,
  failuresToBreak: 5,
  windowPosts: 25,
  windowMs: 300_000,
  retryAfterMs: 60_000,
  warnEveryMs: 24 * 3_600_000,
  testCooldownMs: 10_000,
  retentionDays: Number(process.env.WEBHOOK_RETENTION_DAYS ?? 30) || 30,
};

// @relation(US-229, scope=range_start)
/**
 * Key-account owner who is not a leadfair member (the CRM owner). The booth signals take it
 * from their 24 h owner cache;
 * until then a key-account card names the owner only when the signal's recipient is a member.
 */
export type KeyAccountOwnerResolver = (
  tenantId: string,
  signal: Pick<Signal, "id" | "sourceId" | "eventId" | "leadId">,
) => Promise<{ name: string; teamsAddress: string | null } | null>;
// @relation(US-229, scope=range_end)

export interface TeamsDeps {
  db: Db;
  jobs: JobRunner;
  keyring: Keyring;
  /** URL rules (allow-list, https 443); dev / tests may add hosts (teamsEgressFromEnv) */
  egress?: WorkflowsPolicy & { timeoutMs?: number };
  /** HTTP seam (default: egressFetch with the Workflows allow-list) */
  fetch?: EgressFetch;
  consoleUrl?: string;
  mail?: MailProvider;
  mailFrom?: string;
  clock?: Clock;
  random?: () => number;
  policy?: Partial<TeamsPolicy>;
  ownerResolver?: KeyAccountOwnerResolver;
  /** false: no cron (tests run tenantTick() themselves) */
  cron?: boolean;
}

/** Dev / test overrides follow the webhook ones (refused in production): http, loopback targets on any port. */
export function teamsEgressFromEnv(
  env: Record<string, string | undefined> = process.env,
): WorkflowsPolicy & { timeoutMs: number } {
  const allowHttp = env.WEBHOOK_EGRESS_ALLOW_HTTP === "true";
  const allowPrivate = env.WEBHOOK_EGRESS_ALLOW_PRIVATE === "true";
  if (env.NODE_ENV === "production" && (allowHttp || allowPrivate))
    throw new Error("WEBHOOK_EGRESS_ALLOW_HTTP / _ALLOW_PRIVATE are refused in production");
  return {
    allowHttp,
    allowPrivate,
    ...(allowPrivate ? { extraHosts: ["127.0.0.1", "localhost"] } : { allowPorts: [443] }),
    timeoutMs: Number(env.TEAMS_TIMEOUT_MS ?? 8_000),
  };
}

const sys = (tenantId: string, id = "teams") => ({ tenantId, actor: { type: "system" as const, id } });
const errText = (s: string) => s.replace(/[^\x20-\x7e]/g, "?").slice(0, 120);

export type SendOutcome =
  | { kind: "ok"; status: number }
  | { kind: "broken"; status: number; code: string }
  | { kind: "rate"; status: number; retryAfterMs: number }
  | { kind: "refused"; status: number; error: string }
  | { kind: "failed"; status: number | null; error: string };

// @relation(US-261-AC8, scope=range_start)
/** HTTP answer of the flow -> what happens next. */
export function classifyStatus(
  status: number,
  retryAfter: string | null,
  p: Pick<TeamsPolicy, "retryAfterMs">,
): SendOutcome {
  if (status >= 200 && status < 300) return { kind: "ok", status };
  if (status === 401 || status === 403 || status === 404 || status === 410)
    return { kind: "broken", status, code: `http_${status}` };
  if (status === 429) {
    const s = Number(retryAfter);
    const at =
      Number.isFinite(s) && s > 0
        ? Math.min(s * 1000, 3_600_000)
        : retryAfter && Number.isFinite(Date.parse(retryAfter))
          ? Math.max(1000, Date.parse(retryAfter) - Date.now())
          : p.retryAfterMs;
    return { kind: "rate", status, retryAfterMs: at };
  }
  if (status === 400 || status === 413) return { kind: "refused", status, error: `http_${status}` };
  if (status >= 300 && status < 400) return { kind: "failed", status, error: "redirect_not_followed" };
  return { kind: "failed", status, error: `http_${status}` };
}
// @relation(US-261-AC8, scope=range_end)

interface PostRow {
  id: string;
  kind: CardType | "test";
  signal_id: string | null;
  event_id: string | null;
  day: string | null;
  attempts: number;
}
interface ChannelRow {
  id: string;
  name: string;
  event_id: string | null;
  url_sealed: Buffer;
  card_types: string[];
  language: CardLang;
  mentions: boolean;
  status: "working" | "broken";
  hide_captured_by: boolean;
  retry_after_until: Date | null;
}

export class TeamsService {
  readonly policy: TeamsPolicy;
  private readonly d: TeamsDeps;
  private readonly clock: Clock;
  private readonly rand: () => number;
  private readonly http: EgressFetch;
  readonly urlPolicy: WorkflowsPolicy;
  constructor(d: TeamsDeps) {
    this.d = d;
    this.policy = { ...DEFAULT_TEAMS_POLICY, ...d.policy };
    this.clock = d.clock ?? { now: () => Date.now() };
    this.rand = d.random ?? Math.random;
    const e = d.egress ?? teamsEgressFromEnv();
    this.urlPolicy = {
      ...(e.allowHttp ? { allowHttp: true } : {}),
      ...(e.allowPrivate ? { allowPrivate: true } : {}),
      ...(e.extraHosts ? { extraHosts: e.extraHosts } : {}),
      ...(e.allowPorts ? { allowPorts: e.allowPorts } : e.allowHttp || e.allowPrivate ? {} : { allowPorts: [443] }),
    };
    this.http =
      d.fetch ??
      egressFetch({
        allowHttp: e.allowHttp,
        allowPrivate: e.allowPrivate,
        allowHosts: [...WORKFLOWS_HOSTS, ...(e.extraHosts ?? [])],
        ...(this.urlPolicy.allowPorts ? { allowPorts: this.urlPolicy.allowPorts } : {}),
        timeoutMs: e.timeoutMs ?? 8_000,
        maxBytes: 64 * 1024,
      });
  }
  now() {
    return this.clock.now();
  }

  // ------------------------------------------------------------------ channel secret
  async sealUrl(tx: Tx, channelId: string, url: string): Promise<Buffer> {
    return this.d.keyring.seal(tx.ctx.tenantId, SEAL_PURPOSE, channelId, url.trim(), tx.client);
  }
  private openUrl(tenantId: string, channelId: string, sealed: Buffer): Promise<string> {
    return this.d.keyring.open<string>(tenantId, SEAL_PURPOSE, channelId, sealed);
  }

  /** POST one card body to the channel's flow. Never throws; the URL is re-checked against the allow-list first. */
  async post(tenantId: string, channelId: string, sealed: Buffer, body: string): Promise<SendOutcome> {
    let url: string;
    try {
      url = await this.openUrl(tenantId, channelId, sealed);
      checkWorkflowsUrl(url, this.urlPolicy);
    } catch (e) {
      return { kind: "failed", status: null, error: e instanceof EgressRefused ? "egress_refused" : "url_unreadable" };
    }
    try {
      const res = await this.http(url, {
        method: "POST",
        readBody: false,
        headers: { "content-type": "application/json", "user-agent": "leadfair-teams/1" },
        body,
      });
      return classifyStatus(res.status, res.headers.get("retry-after"), this.policy);
    } catch (e) {
      return { kind: "failed", status: null, error: classifyError(e) };
    }
  }

  enqueueDrain(tx: Tx, channelId: string, at = this.now()) {
    return this.d.jobs.enqueue(
      tx.client,
      JOB_TEAMS_DRAIN,
      { tenantId: tx.ctx.tenantId, channelId },
      { jobKey: `tmq.${channelId}`, queue: `tmq.${channelId}`, runAt: new Date(at), maxAttempts: 25 },
    );
  }

  // ------------------------------------------------------------------ signal adapter
  /** Queue one card per matching channel; idempotent per (signal, channel). */
  async queueSignal(d: SignalDelivery): Promise<SignalChannelResult> {
    const s = d.signal;
    if (!TEAMS_SIGNAL_KINDS.includes(s.kind)) return { status: "skipped", reason: "kind_not_posted" };
    const n = await this.d.db.command(sys(s.tenantId), async (tx) => {
      const chans = (
        await tx.q<{ id: string; status: string }>(
          "select id, status from teams_channel where tenant_id = $1 and (event_id is null or event_id = $2) and $3 = any(card_types) order by created_at",
          [s.tenantId, s.eventId, s.kind],
        )
      ).rows;
      for (const c of chans) {
        const r = await tx.q(
          "insert into teams_post (tenant_id, channel_id, kind, signal_id, event_id, dedupe_key, next_attempt_at) values ($1, $2, $3, $4, $5, $6, $7) on conflict (tenant_id, channel_id, dedupe_key) do nothing returning id",
          [s.tenantId, c.id, s.kind, s.id, s.eventId, `sig:${s.id}`, new Date(this.now())],
        );
        if (r.rowCount) await this.enqueueDrain(tx, c.id);
      }
      return { all: chans.length, working: chans.filter((c) => c.status === "working").length };
    });
    // a paused channel still queues the card (it goes out after the repair), but nobody is told "notified"
    if (!n.all) return { status: "skipped", reason: "no_teams_channel" };
    return n.working
      ? { status: "sent", detail: `teams_channels:${n.working}` }
      : { status: "skipped", reason: "teams_paused" };
  }

  // ------------------------------------------------------------------ drain
  /** Send what is due on one channel, in order, within the rate window. */
  async drain(tenantId: string, channelId: string, maxPosts = 30): Promise<{ sent: number; state: string }> {
    const p = this.policy;
    let sent = 0;
    for (let i = 0; i < maxPosts; i++) {
      const now = this.now();
      const step = await this.d.db.command(sys(tenantId), async (tx) => {
        const ch = (
          await tx.q<ChannelRow>(
            "select id, name, event_id, url_sealed, card_types, language, mentions, status, hide_captured_by, retry_after_until from teams_channel where tenant_id = $1 and id = $2 for update",
            [tenantId, channelId],
          )
        ).rows[0];
        if (!ch) return { kind: "gone" } as const;
        if (ch.status === "broken") return { kind: "paused" } as const;
        await this.expire(tx, channelId, now);
        // a 429 holds the whole channel until Retry-After, whoever woke the drain
        if (ch.retry_after_until && new Date(ch.retry_after_until).getTime() > now)
          return { kind: "throttled", at: new Date(ch.retry_after_until).getTime() } as const;
        // a lease that ran out (worker died during the POST): the post is due again (at least once)
        await tx.q(
          "update teams_post set status = 'retrying', lease_until = null where tenant_id = $1 and channel_id = $2 and status = 'sending' and lease_until < $3",
          [tenantId, channelId, new Date(now)],
        );
        const due = (
          await tx.q<PostRow>(
            "select id, kind, signal_id, event_id, to_char(day, 'YYYY-MM-DD') as day, attempts from teams_post where tenant_id = $1 and channel_id = $2 and status in ('pending', 'retrying') and next_attempt_at <= $3 order by seq limit 200",
            [tenantId, channelId, new Date(now)],
          )
        ).rows;
        if (!due.length) {
          const next = (
            await tx.q(
              "select min(coalesce(lease_until, next_attempt_at)) as at from teams_post where tenant_id = $1 and channel_id = $2 and status in ('pending', 'retrying', 'sending')",
              [tenantId, channelId],
            )
          ).rows[0]?.at;
          return { kind: "idle", at: next ? new Date(next).getTime() : null } as const;
        }
        const w = (
          await tx.q(
            "select count(*)::int as n, min(sent_at) as oldest from teams_post where tenant_id = $1 and channel_id = $2 and status = 'sent' and sent_at > $3",
            [tenantId, channelId, new Date(now - p.windowMs)],
          )
        ).rows[0]!;
        if (w.n >= p.windowPosts)
          return { kind: "throttled", at: new Date(w.oldest).getTime() + p.windowMs + 50 } as const;
        const remaining = p.windowPosts - w.n;
        const head = due[0]!;
        const tops = due.filter((x) => x.kind === "top_lead");
        // more cards wait than the window still allows: the queued top leads go out as one card
        const group = head.kind === "top_lead" && tops.length >= 2 && due.length > remaining ? tops : [head];
        await tx.q(
          "update teams_post set status = 'sending', attempts = attempts + 1, lease_until = $3 where tenant_id = $1 and id = any($2::uuid[])",
          [tenantId, group.map((g) => g.id), new Date(now + p.leaseMs)],
        );
        return { kind: "claimed", ch, group: group.map((g) => ({ ...g, attempts: g.attempts + 1 })) } as const;
      });
      if (step.kind === "gone" || step.kind === "paused") return { sent, state: step.kind };
      if (step.kind === "idle" || step.kind === "throttled") {
        if (step.at !== null)
          await this.d.db.command(sys(tenantId), (tx) =>
            this.enqueueDrain(tx, channelId, Math.max(step.at!, this.now() + 250)),
          );
        return { sent, state: step.kind };
      }
      const { ch, group } = step;
      let card: { input: CardInput; posts: string[]; skipped: { id: string; reason: string }[] } | null;
      try {
        card = await this.cardFor(tenantId, ch, group);
      } catch (e) {
        log("warn", "teams card render failed", { tenantId, channelId, error: (e as Error)?.name });
        card = null;
      }
      const end = this.now();
      if (!card || !card.posts.length) {
        await this.d.db.command(sys(tenantId), async (tx) => {
          for (const g of group)
            await tx.q(
              "update teams_post set status = 'skipped', lease_until = null, last_error = $3 where tenant_id = $1 and id = $2 and status = 'sending'",
              [tenantId, g.id, card?.skipped.find((x) => x.id === g.id)?.reason ?? "render_failed"],
            );
        });
        continue;
      }
      let rendered: { body: string; bytes: number };
      try {
        rendered = renderCard(card.input, ch.language);
      } catch (e) {
        await this.d.db.command(sys(tenantId), async (tx) => {
          for (const g of group)
            await tx.q(
              "update teams_post set status = 'dead', lease_until = null, last_error = $3 where tenant_id = $1 and id = $2",
              [tenantId, g.id, e instanceof CardTooLarge ? "card_too_large" : "render_failed"],
            );
        });
        continue;
      }
      const out = await this.post(tenantId, channelId, ch.url_sealed, rendered.body);
      const r = await this.record(tenantId, ch, card.posts, card.skipped, out, rendered.bytes, end);
      if (r === "sent") sent++;
      // a dead letter is no reason to stop; the cards behind it go on
      else if (r !== "dead") return { sent, state: r };
    }
    // more work than one run takes: hand over to a fresh job
    await this.d.db.command(sys(tenantId), (tx) => this.enqueueDrain(tx, channelId));
    return { sent, state: "more" };
  }

  /** Record one POST outcome for the claimed posts (leader first) and the channel. */
  private async record(
    tenantId: string,
    ch: ChannelRow,
    posts: string[],
    skipped: { id: string; reason: string }[],
    out: SendOutcome,
    bytes: number,
    startedAt: number,
  ): Promise<"sent" | "paused" | "waiting" | "dead"> {
    const p = this.policy;
    const now = this.now();
    return this.d.db.command(sys(tenantId), async (tx) => {
      // fencing: only posts still claimed by this run
      const mine = (
        await tx.q<{ id: string; attempts: number }>(
          "select id, attempts from teams_post where tenant_id = $1 and id = any($2::uuid[]) and status = 'sending' for update",
          [tenantId, posts],
        )
      ).rows;
      const ids = posts.filter((id) => mine.some((m) => m.id === id));
      for (const s of skipped)
        await tx.q(
          "update teams_post set status = 'skipped', lease_until = null, last_error = $3 where tenant_id = $1 and id = $2 and status = 'sending'",
          [tenantId, s.id, s.reason],
        );
      if (!ids.length) return "waiting";
      const [leader, ...rest] = ids;
      const http = "status" in out ? out.status : null;
      const failure = async (error: string, dead: boolean) => {
        const c = (
          await tx.q(
            "update teams_channel set consecutive_failures = consecutive_failures + 1, last_failure_at = $3, last_error = $4 where tenant_id = $1 and id = $2 returning consecutive_failures",
            [tenantId, ch.id, new Date(now), errText(error)],
          )
        ).rows[0];
        const attempts = Math.max(...mine.map((m) => m.attempts));
        if (dead || attempts >= p.maxAttempts) {
          await tx.q(
            "update teams_post set status = 'dead', lease_until = null, http_status = $3, last_error = $4 where tenant_id = $1 and id = any($2::uuid[])",
            [tenantId, ids, http, errText(error)],
          );
        } else {
          const at = now + nextDelayMs(attempts, { ...p, maxAgeMs: p.maxAgeMs, disableAfterDead: 0 }, this.rand);
          await tx.q(
            "update teams_post set status = 'retrying', lease_until = null, http_status = $3, last_error = $4, next_attempt_at = $5 where tenant_id = $1 and id = any($2::uuid[])",
            [tenantId, ids, http, errText(error), new Date(at)],
          );
          await this.enqueueDrain(tx, ch.id, at);
        }
        if (c && c.consecutive_failures >= p.failuresToBreak) await this.markBroken(tx, ch.id, "failures", error);
        return dead || attempts >= p.maxAttempts ? "dead" : "waiting";
      };
      switch (out.kind) {
        case "ok":
          await tx.q(
            "update teams_post set status = 'sent', sent_at = $3, lease_until = null, http_status = $4, bytes = $5, last_error = null where tenant_id = $1 and id = $2",
            [tenantId, leader, new Date(now), out.status, bytes],
          );
          if (rest.length)
            await tx.q(
              "update teams_post set status = 'merged', merged_into = $3, sent_at = $4, lease_until = null where tenant_id = $1 and id = any($2::uuid[])",
              [tenantId, rest, leader, new Date(now)],
            );
          await tx.q(
            "update teams_channel set consecutive_failures = 0, last_success_at = $3, last_error = null where tenant_id = $1 and id = $2",
            [tenantId, ch.id, new Date(now)],
          );
          log("info", "teams card sent", { tenantId, channelId: ch.id, posts: ids.length, bytes, ms: now - startedAt });
          return "sent";
        case "broken":
          // the post is not at fault: it waits (attempt not counted) until the channel works again or it expires
          await tx.q(
            "update teams_post set status = 'retrying', attempts = greatest(attempts - 1, 0), lease_until = null, http_status = $3, last_error = $4, next_attempt_at = $5 where tenant_id = $1 and id = any($2::uuid[])",
            [tenantId, ids, out.status, out.code, new Date(now)],
          );
          await tx.q(
            "update teams_channel set last_failure_at = $3, last_error = $4 where tenant_id = $1 and id = $2",
            [tenantId, ch.id, new Date(now), out.code],
          );
          await this.markBroken(tx, ch.id, out.code, out.code);
          return "paused";
        case "rate": {
          const at = now + out.retryAfterMs;
          await tx.q(
            "update teams_post set status = 'retrying', attempts = greatest(attempts - 1, 0), lease_until = null, http_status = 429, last_error = 'http_429', next_attempt_at = $3 where tenant_id = $1 and id = any($2::uuid[])",
            [tenantId, ids, new Date(at)],
          );
          await this.holdChannel(tx, ch.id, at);
          await this.enqueueDrain(tx, ch.id, at);
          return "waiting";
        }
        case "refused":
          return failure(out.error, true);
        case "failed":
          return failure(out.error, false);
      }
    });
  }

  /** Channel -> broken (paused), audited, one warning mail scheduled. No-op when it is broken already. */
  async markBroken(tx: Tx, channelId: string, code: string, error: string) {
    // a broken channel is no longer "confirmed visible"
    const r = await tx.q(
      "update teams_channel set status = 'broken', broken_code = $3, broken_at = $4, last_error = $5, confirmed_at = null, updated_at = $4, version = version + 1 where tenant_id = $1 and id = $2 and status = 'working' returning id",
      [tx.ctx.tenantId, channelId, code, new Date(this.now()), errText(error)],
    );
    if (!r.rowCount) return;
    await tx.audit("teams.channel_broken", "teams_channel", channelId, { code });
    await this.d.jobs.enqueue(
      tx.client,
      JOB_TEAMS_WARN,
      { tenantId: tx.ctx.tenantId, channelId },
      { jobKey: `tmw.${channelId}`, maxAttempts: 5 },
    );
    log("warn", "teams channel broken", { tenantId: tx.ctx.tenantId, channelId, code });
  }

  /** Channel back to working (a test card went through): counters reset, queue resumes. */
  async markWorking(tx: Tx, channelId: string) {
    const r = await tx.q(
      "update teams_channel set status = 'working', broken_code = null, broken_at = null, consecutive_failures = 0, last_error = null, warn_mail_at = null, warn_pending = '{}', retry_after_until = null, last_success_at = $3, updated_at = $3, version = version + (case when status = 'broken' then 1 else 0 end) where tenant_id = $1 and id = $2 returning id",
      [tx.ctx.tenantId, channelId, new Date(this.now())],
    );
    if (r.rowCount) await this.enqueueDrain(tx, channelId);
  }

  /** hold the whole channel (drain and test card) until `at` (Retry-After of a 429). */
  async holdChannel(tx: Tx, channelId: string, at: number) {
    await tx.q(
      "update teams_channel set retry_after_until = greatest(coalesce(retry_after_until, $3), $3) where tenant_id = $1 and id = $2",
      [tx.ctx.tenantId, channelId, new Date(at)],
    );
  }

  /** Posts older than maxAge are not sent any more; the channel counts them ("N cards were dropped"). */
  private async expire(tx: Tx, channelId: string, now: number): Promise<number> {
    const r = await tx.q(
      "update teams_post set status = 'skipped', last_error = 'expired', lease_until = null where tenant_id = $1 and channel_id = $2 and status in ('pending', 'retrying') and created_at < $3",
      [tx.ctx.tenantId, channelId, new Date(now - this.policy.maxAgeMs)],
    );
    if (r.rowCount)
      await tx.q("update teams_channel set dropped = dropped + $3 where tenant_id = $1 and id = $2", [
        tx.ctx.tenantId,
        channelId,
        r.rowCount,
      ]);
    return r.rowCount ?? 0;
  }

  // ------------------------------------------------------------------ rendering (pointer only)
  private link(path: string) {
    return consoleLink(this.d.consoleUrl, path);
  }

  /** The card for a claimed group, from live rows. Posts whose source is gone are skipped with a reason. */
  async cardFor(
    tenantId: string,
    ch: ChannelRow,
    group: PostRow[],
  ): Promise<{ input: CardInput; posts: string[]; skipped: { id: string; reason: string }[] } | null> {
    const lang = ch.language;
    const head = group[0]!;
    if (head.kind === "digest") {
      const input = await this.digestCard(tenantId, head.event_id!, head.day!, lang);
      return input
        ? { input, posts: [head.id], skipped: [] }
        : { input: null as never, posts: [], skipped: [{ id: head.id, reason: "event_gone" }] };
    }
    const ctx = await this.d.db.read(tenantId, async (q) => {
      const out: { post: PostRow; sig: any; lead: any; ev: any }[] = [];
      for (const g of group) {
        const sig = g.signal_id
          ? (await q.query("select * from booth_signal where tenant_id = $1 and id = $2", [tenantId, g.signal_id]))
              .rows[0]
          : null;
        const ev = sig
          ? (
              await q.query(
                "select name, booth, rating, time_zone from event where tenant_id = $1 and id = $2 and deleted_at is null",
                [tenantId, sig.event_id],
              )
            ).rows[0]
          : null;
        const lead = sig?.lead_id
          ? (
              await q.query(
                `select l.id, nullif(trim(l.contact ->> 'company'), '') as company, lc_rating_level(e.rating, l.rating) as level
                   from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
                   where l.tenant_id = $1 and l.id = $2 and l.deleted_at is null and l.erased_at is null`,
                [tenantId, sig.lead_id],
              )
            ).rows[0]
          : null;
        out.push({ post: g, sig, lead, ev });
      }
      return out;
    });
    const skipped: { id: string; reason: string }[] = [];
    // a channel can leave out who captured
    const capturer = (label: string | null | undefined) => (ch.hide_captured_by ? null : firstNameOf(label));
    const level = (l: any) => (l?.level ? String(lang === "de" ? l.level.label_de : l.level.label_en) : null);
    const ok = ctx.filter((c) => {
      const why = !c.sig ? "signal_gone" : !c.ev ? "event_gone" : c.sig.lead_id && !c.lead ? "conversation_gone" : null;
      if (why) skipped.push({ id: c.post.id, reason: why });
      return !why;
    });
    if (!ok.length) return { input: null as never, posts: [], skipped };
    if (group.length > 1) {
      const input: MergedTopLeadsCard = {
        kind: "top_lead_merged",
        event: ok.every((c) => c.sig.event_id === ok[0]!.sig.event_id) ? ok[0]!.ev.name : null,
        items: ok.map((c) => ({
          company: c.lead?.company ?? null,
          rating: level(c.lead),
          capturedBy: capturer(c.sig.actor_label),
          url: this.link(`/leads/${c.sig.lead_id}`),
        })),
      };
      if (input.items.length === 1) {
        const c = ok[0]!;
        return {
          input: {
            kind: "top_lead",
            company: c.lead?.company ?? null,
            rating: level(c.lead),
            capturedBy: capturer(c.sig.actor_label),
            event: c.ev.name,
            url: this.link(`/leads/${c.sig.lead_id}`),
          },
          posts: [c.post.id],
          skipped,
        };
      }
      return { input, posts: ok.map((c) => c.post.id), skipped };
    }
    const c = ok[0]!;
    const s = c.sig;
    const url = s.lead_id ? this.link(`/leads/${s.lead_id}`) : null;
    switch (c.post.kind) {
      case "top_lead":
        return {
          input: {
            kind: "top_lead",
            company: c.lead?.company ?? null,
            rating: level(c.lead),
            capturedBy: capturer(s.actor_label),
            event: c.ev.name,
            url,
          },
          posts: [c.post.id],
          skipped,
        };
      case "handover": {
        const to = s.recipients?.[0] ? await this.memberName(tenantId, s.recipients[0]) : null;
        return {
          input: {
            kind: "handover",
            company: c.lead?.company ?? null,
            from: firstNameOf(s.actor_label),
            to: to ? firstNameOf(to.name) : null,
            event: c.ev.name,
            url,
          },
          posts: [c.post.id],
          skipped,
        };
      }
      case "help": {
        const hr = /^[0-9a-f-]{36}$/i.test(s.source_id)
          ? (
              await this.d.db.read(tenantId, (q) =>
                q.query(
                  "select topic, requester_label, requester_user_id, answered_at, created_at, expires_at from help_request where tenant_id = $1 and id = $2",
                  [tenantId, s.source_id],
                ),
              )
            ).rows[0]
          : null;
        if (hr && (hr.answered_at || new Date(hr.expires_at).getTime() <= this.now()))
          return { input: null as never, posts: [], skipped: [...skipped, { id: c.post.id, reason: "help_closed" }] };
        // a Teams chat button to the requester (colleague data) and the request time in the event's zone
        const req = hr?.requester_user_id ?? s.actor_user_id;
        const reqTeams = req ? ((await this.memberName(tenantId, req))?.teamsAddress ?? null) : null;
        const created = hr ? new Date(hr.created_at) : new Date(s.created_at);
        const at = Number.isFinite(created.getTime())
          ? new Intl.DateTimeFormat("de-DE", {
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23",
              timeZone: c.ev.time_zone || "Europe/Berlin",
            }).format(created)
          : null;
        const openMin = hr ? Math.round((new Date(hr.expires_at).getTime() - created.getTime()) / 60_000) : null;
        return {
          input: {
            kind: "help",
            booth: c.ev.booth ?? null,
            topic: hr?.topic ?? null,
            requester: firstNameOf(s.actor_label ?? hr?.requester_label),
            requesterTeams: reqTeams,
            at,
            openMin: openMin && openMin > 0 ? openMin : null,
            event: c.ev.name,
          },
          posts: [c.post.id],
          skipped,
        };
      }
      case "key_account": {
        const member = s.recipients?.[0] ? await this.memberName(tenantId, s.recipients[0]) : null;
        const owner =
          member ??
          (this.d.ownerResolver
            ? await this.d
                .ownerResolver(tenantId, { id: s.id, sourceId: s.source_id, eventId: s.event_id, leadId: s.lead_id })
                .catch(() => null)
            : null);
        const by = capturer(s.actor_label);
        const byTeams =
          by && s.actor_user_id ? ((await this.memberName(tenantId, s.actor_user_id))?.teamsAddress ?? null) : null;
        return {
          input: {
            kind: "key_account",
            company: c.lead?.company ?? null,
            owner,
            capturedBy: by,
            capturedByTeams: byTeams,
            booth: c.ev.booth ?? null,
            event: c.ev.name,
            url,
            mention: ch.mentions,
          },
          posts: [c.post.id],
          skipped,
        };
      }
      default:
        return { input: null as never, posts: [], skipped: [...skipped, { id: c.post.id, reason: "unknown_kind" }] };
    }
  }

  // @relation(US-248-AC4, scope=range_start)
  /** A member's name and effective Teams address, or null when not a member of this workspace. */
  async memberName(tenantId: string, userId: string): Promise<{ name: string; teamsAddress: string | null } | null> {
    const r = (
      await this.d.db.read(tenantId, (q) =>
        q.query(
          `select u.display_name, u.email, ${TEAMS_ADDRESS_SQL} as teams from membership m join app_user u on u.id = m.user_id
       where m.tenant_id = $1 and m.user_id = $2 and m.pending_since is null and (m.access_until is null or m.access_until > now())`,
          [tenantId, userId],
        ),
      )
    ).rows[0];
    if (!r) return null;
    const name = nameOf(r.display_name, r.email);
    return name ? { name, teamsAddress: r.teams ?? null } : null;
  }
  // @relation(US-248-AC4, scope=range_end)

  // @relation(US-261-AC6, US-356, scope=range_start)
  /** Evening summary: team totals of one event day (event time zone); per person only with on. */
  async digestCard(tenantId: string, eventId: string, day: string, lang: CardLang): Promise<CardInput | null> {
    return this.d.db.read(tenantId, async (q) => {
      const ev = (
        await q.query(
          "select name, rating, time_zone from event where tenant_id = $1 and id = $2 and deleted_at is null",
          [tenantId, eventId],
        )
      ).rows[0];
      if (!ev) return null;
      // the event day in the event's time zone: [from, to)
      const from = "($3::date::timestamp at time zone e.time_zone)";
      const to = "(($3::date + 1)::timestamp at time zone e.time_zone)";
      const leads = (
        await q.query(
          `select lc_rating_index(e.rating, l.rating) as i, count(*)::int as n from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
           where l.tenant_id = $1 and l.event_id = $2 and l.deleted_at is null and l.erased_at is null and l.status <> 'discarded'
             and l.captured_at >= ($3::date::timestamp at time zone e.time_zone) and l.captured_at < (($3::date + 1)::timestamp at time zone e.time_zone)
           group by 1`,
          [tenantId, eventId, day],
        )
      ).rows;
      const one = async (sql: string) => Number((await q.query(sql, [tenantId, eventId, day])).rows[0]?.n ?? 0);
      const help = await one(
        `select count(*)::int as n from help_request h join event e on e.tenant_id = h.tenant_id and e.id = h.event_id where h.tenant_id = $1 and h.event_id = $2 and h.created_at >= ${from} and h.created_at < ${to}`,
      );
      const handovers = await one(
        `select count(*)::int as n from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id where l.tenant_id = $1 and l.event_id = $2 and l.erased_at is null and l.handed_at >= ${from} and l.handed_at < ${to}`,
      );
      const keyAccounts = await one(
        `select count(*)::int as n from booth_signal s join event e on e.tenant_id = s.tenant_id and e.id = s.event_id where s.tenant_id = $1 and s.event_id = $2 and s.kind = 'key_account' and s.created_at >= ${from} and s.created_at < ${to}`,
      );
      const levels: { label_de: string; label_en: string }[] =
        ev.rating?.enabled === false ? [] : (ev.rating?.levels ?? []);
      const byRating = levels.length
        ? levels.map((l, i) => ({
            label: lang === "de" ? l.label_de : l.label_en,
            n: leads.find((r) => r.i === i)?.n ?? 0,
          }))
        : null;
      let perPerson: { name: string; n: number }[] | null = null;
      if (await perPersonEnabled(q, tenantId)) {
        const rows = (
          await q.query(
            `select u.display_name, u.email, count(*)::int as n from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
               left join app_user u on l.captured_by_principal ~ '^user:[0-9a-f-]{36}$' and u.id = substr(l.captured_by_principal, 6)::uuid
             where l.tenant_id = $1 and l.event_id = $2 and l.deleted_at is null and l.erased_at is null and l.status <> 'discarded'
               and l.captured_at >= ($3::date::timestamp at time zone e.time_zone) and l.captured_at < (($3::date + 1)::timestamp at time zone e.time_zone)
             group by 1, 2 order by 3 desc limit 60`,
            [tenantId, eventId, day],
          )
        ).rows;
        perPerson = rows.map((r) => ({
          name: firstNameOf(r.display_name, r.email) ?? (lang === "de" ? "Gerät" : "Device"),
          n: r.n,
        }));
      }
      return {
        kind: "digest",
        event: ev.name,
        day,
        conversations: leads.reduce((a, r) => a + r.n, 0),
        byRating,
        help,
        handovers,
        keyAccounts,
        perPerson,
        url: this.link("/analytics"),
      } satisfies CardInput;
    });
  }
  // @relation(US-261-AC6, US-356, scope=range_end)

  // ------------------------------------------------------------------ per-workspace tick (cron)
  /** Evening summaries due now, warning mails for broken channels, and lost drains. */
  async tenantTick(tenantId: string): Promise<{ digests: number; warned: number; swept: number }> {
    const now = new Date(this.now());
    const r = await this.d.db.command(sys(tenantId), async (tx) => {
      const chans = (
        await tx.q("select id, event_id, status, card_types, digest_time from teams_channel where tenant_id = $1", [
          tenantId,
        ])
      ).rows;
      if (!chans.length) return { digests: 0, warn: [] as string[], swept: 0 };
      // events whose day (event time zone) has reached the channel's summary time; dates: starts_on..ends_on, or (no
      // dates) a day with conversations
      const due = (
        await tx.q(
          // compare local timestamps, not times of day (time '18:00' + 6 h wraps to 00:00); the window may run
          // past midnight, so the previous local date is a candidate day too
          `select c.id as channel_id, e.id as event_id, to_char(d.day, 'YYYY-MM-DD') as day
           from teams_channel c join event e on e.tenant_id = c.tenant_id and (c.event_id is null or e.id = c.event_id) and e.deleted_at is null
           cross join lateral (select (($2::timestamptz) at time zone e.time_zone) as ts) n
           cross join lateral (values (n.ts::date), (n.ts::date - 1)) d(day)
           where c.tenant_id = $1 and 'digest' = any(c.card_types)
             and n.ts >= d.day + c.digest_time
             and n.ts < d.day + c.digest_time + interval '6 hours'
             and case when e.starts_on is not null then d.day between e.starts_on and coalesce(e.ends_on, e.starts_on)
                      else exists (select 1 from lead l where l.tenant_id = e.tenant_id and l.event_id = e.id and l.deleted_at is null
                                    and l.captured_at >= (d.day::timestamp at time zone e.time_zone) and l.captured_at < ((d.day + 1)::timestamp at time zone e.time_zone)) end`,
          [tenantId, now],
        )
      ).rows;
      let digests = 0;
      const wake = new Set<string>();
      for (const d of due) {
        const ins = await tx.q(
          "insert into teams_post (tenant_id, channel_id, kind, event_id, day, dedupe_key, next_attempt_at) values ($1, $2, 'digest', $3, $4, $5, $6) on conflict do nothing returning id",
          [tenantId, d.channel_id, d.event_id, d.day, `digest:${d.event_id}:${d.day}`, now],
        );
        if (ins.rowCount) {
          digests++;
          wake.add(d.channel_id);
        }
      }
      // sweeper: open posts of working channels whose drain may be lost
      const open = (
        await tx.q(
          "select distinct p.channel_id from teams_post p join teams_channel c on c.tenant_id = p.tenant_id and c.id = p.channel_id where p.tenant_id = $1 and c.status = 'working' and p.status in ('pending', 'retrying', 'sending') and coalesce(p.lease_until, p.next_attempt_at) < $2",
          [tenantId, new Date(now.getTime() - 60_000)],
        )
      ).rows;
      for (const o of open) wake.add(o.channel_id);
      for (const id of wake) await this.enqueueDrain(tx, id);
      // cards on a channel that stays paused expire too (counted for the console); finished rows are deleted
      for (const c of chans.filter((x) => x.status === "broken")) await this.expire(tx, c.id, now.getTime());
      await tx.q(
        "delete from teams_post where tenant_id = $1 and status in ('sent', 'merged', 'skipped', 'dead') and created_at < $2",
        [tenantId, new Date(now.getTime() - this.policy.retentionDays * 86_400_000)],
      );
      const warn = chans.filter((c) => c.status === "broken").map((c) => c.id as string);
      return { digests, warn, swept: open.length };
    });
    let warned = 0;
    for (const id of r.warn) warned += await this.warnMail(tenantId, id);
    return { digests: r.digests, warned, swept: r.swept };
  }

  // @relation(US-261-AC8, scope=range_start)
  /**
   * One warning mail per broken channel per day to the workspace's owners and admins. The round
   * is claimed with its recipient list (`warn_pending`); each successful send takes one name off, a failed send stops
   * the round with an error (the job retries) and the retry mails only the ones still pending. The channel's
   * card language first, the other below; with the flow owner, the waiting cards and when they are dropped.
   */
  async warnMail(tenantId: string, channelId: string): Promise<number> {
    if (!this.d.mail) return 0;
    const now = this.now();
    const claim = await this.d.db.command(sys(tenantId, "teams-warn"), async (tx) => {
      const ch = (
        await tx.q(
          "select name, broken_code, language, flow_owner, warn_pending, warn_mail_at, status from teams_channel where tenant_id = $1 and id = $2 for update",
          [tenantId, channelId],
        )
      ).rows[0];
      if (!ch || ch.status !== "broken") return null;
      let to: string[] = ch.warn_pending ?? [];
      if (!to.length) {
        if (ch.warn_mail_at && new Date(ch.warn_mail_at).getTime() > now - this.policy.warnEveryMs + 60_000)
          return null;
        to = (
          await tx.q(
            "select distinct u.email from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and m.role in ('owner', 'admin') and m.pending_since is null and u.email is not null order by u.email",
            [tenantId],
          )
        ).rows.map((x) => x.email as string);
        await tx.q("update teams_channel set warn_mail_at = $3, warn_pending = $4 where tenant_id = $1 and id = $2", [
          tenantId,
          channelId,
          new Date(now),
          to,
        ]);
        await tx.audit("teams.warning_mail", "teams_channel", channelId, {
          recipients: to.length,
          code: ch.broken_code,
        });
      }
      const waiting = Number(
        (
          await tx.q(
            "select count(*)::int as n from teams_post where tenant_id = $1 and channel_id = $2 and status in ('pending', 'retrying', 'sending')",
            [tenantId, channelId],
          )
        ).rows[0]?.n ?? 0,
      );
      return {
        to,
        name: ch.name as string,
        code: ch.broken_code as string,
        lang: ch.language as CardLang,
        owner: (ch.flow_owner as string | null) ?? null,
        waiting,
      };
    });
    if (!claim || !claim.to.length) return 0;
    const m = warnMailText({
      ...claim,
      link: consoleLink(this.d.consoleUrl, "/teams"),
      hours: Math.round(this.policy.maxAgeMs / 3_600_000),
    });
    const day = new Date(now).toISOString().slice(0, 10);
    let n = 0;
    for (const to of claim.to) {
      await this.d.mail.send({
        from: { name: "leadfair", address: this.d.mailFrom ?? "no-reply@leadfair.local" },
        to,
        subject: m.subject,
        text: m.text,
        attachments: [],
        messageId: `teams-broken-${channelId}-${day}-${to.replace(/[^A-Za-z0-9._-]/g, "_")}@leadfair`,
        tags: { tenant: tenantId, message: channelId, kind: "teams_broken" },
      });
      n++;
      await this.d.db.command(sys(tenantId, "teams-warn"), (tx) =>
        tx.q(
          "update teams_channel set warn_pending = array_remove(warn_pending, $3) where tenant_id = $1 and id = $2",
          [tenantId, channelId, to],
        ),
      );
    }
    return n;
  }
  // @relation(US-261-AC8, scope=range_end)
}

/** The warning mail: the channel's language first, the other below. No URL, no visitor data. */
export function warnMailText(c: {
  name: string;
  code: string;
  lang: CardLang;
  owner: string | null;
  waiting: number;
  link: string | null;
  hours: number;
}): { subject: string; text: string } {
  const name = c.name.replace(/[\r\n]+/g, " ").slice(0, 80);
  const owner = c.owner ? c.owner.replace(/[\r\n]+/g, " ").slice(0, 200) : null;
  const gone = c.code === "http_404" || c.code === "http_410";
  const en = [
    `leadfair paused the Teams channel "${name}" because ${c.code === "failures" ? "the last cards failed several times in a row" : gone ? "the flow no longer exists (it was deleted)" : "the flow refused the card (it is turned off, or the person who created it lost access)"}. Booth cards are not posted to Teams until it works again.`,
    owner ? `The flow belongs to: ${owner}.` : "leadfair does not know whose flow it is (no flow owner entered).",
    c.waiting
      ? `${c.waiting === 1 ? "1 card is" : `${c.waiting} cards are`} waiting; cards older than ${c.hours} hours are dropped.`
      : `New cards wait up to ${c.hours} hours, then they are dropped.`,
    `Fix: ${gone ? "create the flow again with a team or service account and replace the URL" : "open the flow in Teams (Workflows) and turn it on; if the person who created it has left, ask your Microsoft 365 admin to give the flow a new owner (Power Platform admin center), or create it again with a service account"}, then send a test card in ${c.link ?? "the leadfair console (Teams)"}.`,
  ].join("\n");
  const de = [
    `leadfair hat den Teams-Kanal "${name}" pausiert, weil ${c.code === "failures" ? "die letzten Karten mehrmals hintereinander fehlschlugen" : gone ? "der Flow nicht mehr existiert (gelöscht)" : "der Flow die Karte ablehnt (ausgeschaltet, oder die Person, die ihn angelegt hat, hat keinen Zugriff mehr)"}. Bis er wieder funktioniert, kommen keine Messe-Karten in Teams an.`,
    owner ? `Der Flow gehört: ${owner}.` : "leadfair weiß nicht, wem der Flow gehört (kein Flow-Besitzer eingetragen).",
    c.waiting
      ? `${c.waiting === 1 ? "1 Karte wartet" : `${c.waiting} Karten warten`}; Karten, die älter als ${c.hours} Stunden sind, werden verworfen.`
      : `Neue Karten warten bis zu ${c.hours} Stunden, dann werden sie verworfen.`,
    `Lösung: ${gone ? "den Flow mit einem Team- oder Dienstkonto neu anlegen und die URL ersetzen" : "den Flow in Teams (Workflows) öffnen und einschalten; wenn die Person, die ihn angelegt hat, gegangen ist, die Microsoft-365-Administration bitten, dem Flow einen neuen Besitzer zu geben (Power Platform Admin Center), oder ihn mit einem Dienstkonto neu anlegen"}, dann in ${c.link ?? "der leadfair-Konsole (Teams)"} eine Testkarte senden.`,
  ].join("\n");
  return c.lang === "de"
    ? { subject: `leadfair: Teams-Kanal "${name}" ist pausiert / is paused`, text: `${de}\n\n${en}` }
    : { subject: `leadfair: Teams channel "${name}" is paused / ist pausiert`, text: `${en}\n\n${de}` };
}

/** The SignalChannel adapter: one card per Teams channel that wants this kind. */
export class TeamsSignalChannel implements SignalChannel {
  readonly id = TEAMS_SIGNAL_CHANNEL;
  readonly kinds = TEAMS_SIGNAL_KINDS;
  private svc: TeamsService | null = null;
  bind(svc: TeamsService) {
    this.svc = svc;
  }
  async deliver(d: SignalDelivery): Promise<SignalChannelResult> {
    if (!this.svc) return { status: "retry", error: "teams_not_ready" };
    return this.svc.queueSignal(d);
  }
}

/** The process-wide adapter listed in signals/channels.ts; registerTeamsJobs() binds it. */
export const teamsSignalChannel = new TeamsSignalChannel();

/** Register the Teams jobs (API process, worker, tests). Returns the service. */
export function registerTeamsJobs(d: TeamsDeps & { channel?: TeamsSignalChannel }): TeamsService {
  const svc = new TeamsService(d);
  (d.channel ?? teamsSignalChannel).bind(svc);
  const ID = /^[0-9a-f-]{36}$/i;
  d.jobs.register(
    JOB_TEAMS_DRAIN,
    (p, ctx) =>
      als.run(
        { tenantId: p.tenantId, jobId: ctx.jobId },
        async () => void (p.channelId && ID.test(p.channelId) ? await svc.drain(p.tenantId, p.channelId) : null),
      ),
    { pool: TEAMS_POOL },
  );
  d.jobs.register(
    JOB_TEAMS_WARN,
    (p) =>
      p.channelId && ID.test(p.channelId)
        ? svc.warnMail(p.tenantId, p.channelId).then(() => undefined)
        : Promise.resolve(),
    { pool: TEAMS_POOL },
  );
  d.jobs.register(
    JOB_TEAMS_TENANT,
    (p, ctx) =>
      als.run({ tenantId: p.tenantId, jobId: ctx.jobId }, async () => void (await svc.tenantTick(p.tenantId))),
    { pool: TEAMS_POOL },
  );
  d.jobs.register(
    JOB_TEAMS_TICK,
    async () => {
      const ids = (await d.db.unscoped("select * from sched_tenant_ids()", [])).rows.map((r) => r.tenant_id as string);
      const slot = Math.floor(svc.now() / 300_000);
      for (const tenantId of ids)
        await d.db.command(sys(tenantId), (tx) =>
          d.jobs.enqueue(
            tx.client,
            JOB_TEAMS_TENANT,
            { tenantId },
            { jobKey: `tmt.${tenantId}.${slot}`, maxAttempts: 3 },
          ),
        );
    },
    { pool: TEAMS_POOL, ...(d.cron === false ? {} : { cron: TEAMS_TICK_CRON }) },
  );
  return svc;
}
