// @relation(US-249, US-249-AC5, US-249-AC4, US-123, US-249-AC1, US-249-AC3, scope=file)
// The remote-push signal channel (contract: packages/domain/src/signal.ts).
// One delivery = one signal for its recipients (member user ids): for each recipient with the kind switched on, each
// registered device of an active membership gets one push through the PushProvider.
//   - idempotent per (signal, device) (push_send): all devices are claimed first (a claim is 'sending' with a
//     lease; a device another delivery claimed less than CLAIM_LEASE_S ago is left alone and the delivery retries),
//     then pushed in parallel (POOL at a time, each provider call with its own timeout); a device already pushed (or
//     whose token was found invalid) is never pushed again when the dispatcher repeats the delivery;
//   - a help request answered or expired before the send is not pushed;
//   - an invalid token (FCM UNREGISTERED / APNs 410) is deleted; a configuration error (FCM SENDER_ID_MISMATCH,
//     APNs DeviceTokenNotForTopic) never deletes a token (dead letter + operator alarm in the log), and an APNs
//     BadDeviceToken deletes it only when another token of that platform was accepted in the last 24 h (otherwise it
//     is the sandbox / production mix-up of a misconfigured deploy);
//   - 5xx / 429 make the whole delivery retry (sent devices are skipped then); a permanent failure of every device
//     makes it a dead letter;
//   - at most RECIPIENT_CAP pushes of one kind per recipient per minute (a flooding phone cannot ring the
//     whole team's lock screens); the rest is skipped ("rate_capped") and stays visible in the app's inbox;
//   - tokens of an ended membership (temporary staff after the event) or of a dead session (signed out, expired)
//     are deleted here as well as by the maintenance sweep.
// Payload: pointer only: title/body with the company and the colleague's first name; data with kind,
// conversation id, signal id, source id, collapse key and the tap target. Text in the token's app language.
// a key-account push carries the signal id as its source / collapse key, never the CRM account id.
import type { Db } from "@leadfair/db";
import type {
  PushData,
  Signal,
  SignalChannel,
  SignalChannelResult,
  SignalDelivery,
  SignalKind,
} from "@leadfair/domain";
import { log } from "../obs/log.ts";
import type { PushMessage, PushProvider, PushResult } from "./provider.ts";
import { pushText, pushUrl, type PushLang } from "./texts.ts";

export const PUSH_CHANNEL_KINDS = [
  "handover",
  "mention",
  "help",
  "key_account",
] as const satisfies readonly SignalKind[];
/** how long FCM / APNs may hold a push for a phone that is offline (help: until the request expires) */
const TTL_S = { handover: 3600, mention: 3600, help: 900, key_account: 3600 } as const;
/** parallel provider calls per delivery (200 help recipients must not take minutes) */
export const POOL = 10;
/** a single provider call longer than this counts as a transient failure */
export const SEND_TIMEOUT_MS = 5_000;
/** a device claimed by another delivery less than this ago is not pushed again */
export const CLAIM_LEASE_S = 60;
/** pushes of one kind per recipient per minute */
export const RECIPIENT_CAP = 10;
/** provider codes that mean "the deployment is misconfigured", never "this token is gone" */
export const CONFIG_ERRORS = new Set([
  "SENDER_ID_MISMATCH",
  "DeviceTokenNotForTopic",
  "TopicDisallowed",
  "BadTopic",
  "MissingTopic",
]);

export interface PushChannelDeps {
  db: Db;
  provider: PushProvider;
}

interface TokenRow {
  device_id: string;
  user_id: string;
  session_id: string | null;
  platform: "android" | "ios";
  token: string;
  language: PushLang;
  active: boolean;
}

const sys = (tenantId: string) => ({ tenantId, actor: { type: "system" as const, id: "push" } });
const short = (s: string) => s.replace(/[^\x20-\x7e]/g, "?").slice(0, 200);

async function withTimeout(p: Promise<PushResult>, ms: number): Promise<PushResult> {
  let h: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<PushResult>((r) => (h = setTimeout(() => r({ status: "retry", error: "timeout" }), ms)));
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(h);
  }
}

export class PushChannel implements SignalChannel {
  readonly id = "push";
  readonly kinds = PUSH_CHANNEL_KINDS;
  private readonly deps: () => PushChannelDeps;
  /** deps may be bound late (the test harness creates the database after the channel list) */
  constructor(deps: PushChannelDeps | (() => PushChannelDeps)) {
    this.deps = typeof deps === "function" ? deps : () => deps;
  }

  async deliver(d: SignalDelivery): Promise<SignalChannelResult> {
    const { db, provider } = this.deps();
    const s = d.signal;
    const t = s.tenantId;
    const kind = s.kind as (typeof PUSH_CHANNEL_KINDS)[number];
    if (!s.recipients.length) return { status: "skipped", reason: "no_recipient" };
    const ctx = await db.read(t, async (q) => {
      // @relation(US-249-AC5, scope=range_start)
      // A closed or expired help request is not pushed
      const help =
        kind === "help"
          ? (
              await q.query(
                "select answered_at is not null as answered, expires_at <= now() as expired from help_request where tenant_id = $1 and id::text = $2",
                [t, s.sourceId],
              )
            ).rows[0]
          : null;
      // @relation(US-249-AC5, scope=range_end)
      const off = (
        await q.query<{ user_id: string }>(
          "select user_id from push_pref where tenant_id = $1 and user_id = any($2::uuid[]) and $3 = any(kinds_off)",
          [t, s.recipients, kind],
        )
      ).rows.map((r) => r.user_id);
      // recipients who already got RECIPIENT_CAP pushes of this kind in the last minute (other signals)
      const capped = (
        await q.query<{ user_id: string }>(
          `select p.user_id from push_send x join booth_signal b on b.tenant_id = x.tenant_id and b.id = x.signal_id
             join push_token p on p.tenant_id = x.tenant_id and p.device_id = x.device_id
           where x.tenant_id = $1 and b.kind = $3 and x.signal_id <> $4 and x.status = 'sent' and x.updated_at > now() - interval '1 minute' and p.user_id = any($2::uuid[])
           group by p.user_id, p.device_id having count(*) >= $5`,
          [t, s.recipients, kind, s.id, RECIPIENT_CAP],
        )
      ).rows.map((r) => r.user_id);
      const tokens = (
        await q.query<TokenRow>(
          `select p.device_id, p.user_id, p.session_id, p.platform, p.token, p.language,
                  exists (select 1 from membership m where m.tenant_id = p.tenant_id and m.user_id = p.user_id and m.pending_since is null
                          and (m.access_until is null or m.access_until > now())) as active
           from push_token p join device dv on dv.tenant_id = p.tenant_id and dv.id = p.device_id
           where p.tenant_id = $1 and p.user_id = any($2::uuid[]) and dv.wipe_requested_at is null
           order by p.device_id`,
          [t, s.recipients],
        )
      ).rows;
      const sessions = [...new Set(tokens.map((x) => x.session_id).filter((x): x is string => !!x))];
      const dead = sessions.length
        ? (
            await q.query<{ session_id: string }>("select session_id from push_dead_sessions($1::uuid[])", [sessions])
          ).rows.map((r) => r.session_id)
        : [];
      const booth =
        (
          await q.query<{ booth: string | null }>("select booth from event where tenant_id = $1 and id = $2", [
            t,
            s.eventId,
          ])
        ).rows[0]?.booth ?? null;
      const account =
        kind === "key_account" && s.leadId
          ? ((
              await q.query<{ name: string | null }>(
                "select account_name as name from lead_account where tenant_id = $1 and lead_id = $2",
                [t, s.leadId],
              )
            ).rows[0]?.name ?? null)
          : null;
      return { help, off: new Set(off), capped: new Set(capped), tokens, dead: new Set(dead), booth, account };
    });
    if (ctx.help && (ctx.help.answered || ctx.help.expired))
      return { status: "skipped", reason: ctx.help.answered ? "help_answered" : "help_expired" };
    if (kind === "help" && !ctx.help) return { status: "skipped", reason: "help_gone" };

    // @relation(US-249-AC1, scope=range_start)
    // ended memberships and dead sessions lose their tokens
    const stale = ctx.tokens.filter((x) => !x.active || (x.session_id && ctx.dead.has(x.session_id)));
    // @relation(US-249-AC1, scope=range_end)
    if (stale.length)
      await db.command(sys(t), (tx) =>
        tx.q("delete from push_token where tenant_id = $1 and device_id = any($2)", [t, stale.map((x) => x.device_id)]),
      );
    const live = ctx.tokens.filter((x) => !stale.includes(x));
    const targets = live.filter((x) => !ctx.off.has(x.user_id) && !ctx.capped.has(x.user_id));
    if (!targets.length) {
      const reason =
        live.length && live.every((x) => ctx.off.has(x.user_id))
          ? "switched_off"
          : live.length && live.some((x) => ctx.capped.has(x.user_id))
            ? "rate_capped"
            : "no_device";
      return { status: "skipped", reason };
    }

    const company = ctx.account ?? d.view.company;
    const expires = s.expiresAt ? Math.floor((Date.parse(s.expiresAt) - Date.now()) / 1000) : TTL_S[kind];
    const ttlSeconds = Math.max(1, Math.min(TTL_S[kind], expires));
    // no CRM account id leaves for Google / Apple
    const sourceId = kind === "key_account" ? s.id : s.sourceId;
    const collapseKey = kind === "key_account" ? `key_account:${s.id}` : d.collapseKey;
    const data: PushData = {
      kind,
      signalId: s.id,
      leadId: s.leadId ?? "",
      sourceId,
      collapseKey,
      url: pushUrl(kind, s.leadId, sourceId),
    };
    const coming = kind === "mention" && s.dedupeKey.startsWith("coming:");

    // claim every target first (one transaction); fresh claims of another delivery stay with it
    const claims = await db.command(sys(t), async (tx) => {
      const r = await tx.q<{ device_id: string }>(
        `insert into push_send (tenant_id, signal_id, device_id, status, attempts, provider)
         select $1, $2, x, 'sending', 1, $4 from unnest($3::text[]) as x
         on conflict (tenant_id, signal_id, device_id) do update set status = 'sending', attempts = push_send.attempts + 1, updated_at = now()
           where push_send.status = 'retry' or (push_send.status = 'sending' and push_send.updated_at < now() - $5 * interval '1 second')
         returning device_id`,
        [t, s.id, targets.map((x) => x.device_id), provider.name, CLAIM_LEASE_S],
      );
      const st = (
        await tx.q<{ device_id: string; status: string }>(
          "select device_id, status from push_send where tenant_id = $1 and signal_id = $2 and device_id = any($3)",
          [t, s.id, targets.map((x) => x.device_id)],
        )
      ).rows;
      return { mine: new Set(r.rows.map((x) => x.device_id)), status: new Map(st.map((x) => [x.device_id, x.status])) };
    });
    let sent = 0;
    let failed = 0;
    let inFlight = 0;
    const retries: { error: string; retryAfterMs?: number }[] = [];
    const work: TokenRow[] = [];
    for (const x of targets) {
      if (claims.mine.has(x.device_id)) work.push(x);
      else if (claims.status.get(x.device_id) === "sent") sent++;
      else if (claims.status.get(x.device_id) === "sending") inFlight++;
    }
    const sendOne = async (x: TokenRow) => {
      const text = pushText(kind, x.language === "en" ? "en" : "de", {
        company,
        name: d.view.actorFirstName,
        booth: ctx.booth,
        ...(coming ? { variant: "coming" as const } : {}),
      });
      const msg: PushMessage = {
        token: x.token,
        platform: x.platform,
        collapseKey,
        title: text.title,
        body: text.body,
        data: { ...data },
        ttlSeconds,
        ...(kind === "help" || kind === "key_account" ? { category: kind } : {}),
        channelId: kind,
      };
      let res: PushResult;
      try {
        res = await withTimeout(provider.send(msg), SEND_TIMEOUT_MS);
      } catch (e) {
        res = { status: "retry", error: `exception:${(e as Error)?.name ?? "unknown"}` };
      }
      res = await this.record(db, s, x, res);
      if (res.status === "sent") sent++;
      else if (res.status === "retry")
        retries.push({
          error: res.error,
          ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
        });
      else failed++;
    };
    // bounded pool; workers start in target order (the mock provider sees the calls in device id order)
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(POOL, work.length) }, async () => {
        while (next < work.length) await sendOne(work[next++]!);
      }),
    );
    if (retries.length || inFlight) {
      const after = retries.map((r) => r.retryAfterMs).filter((x): x is number => x !== undefined);
      const error = retries.length ? short(retries[0]!.error) : "claimed_elsewhere";
      return {
        status: "retry",
        error,
        ...(after.length
          ? { retryAfterMs: Math.max(...after) }
          : inFlight && !retries.length
            ? { retryAfterMs: CLAIM_LEASE_S * 1000 }
            : {}),
      };
    }
    if (sent) return { status: "sent", detail: `${sent} device(s)${failed ? `, ${failed} failed` : ""}` };
    return { status: "failed", error: "no_device_accepted" };
  }

  /** Records the outcome; returns it (a config error is reported as failed, a suspect invalid token as failed). */
  private async record(db: Db, s: Signal, x: TokenRow, res0: PushResult): Promise<PushResult> {
    const t = s.tenantId;
    let res = res0;
    // a configuration error keeps the token
    if (res.status === "invalid_token" && CONFIG_ERRORS.has(res.error)) res = { status: "failed", error: res.error };
    return db.command(sys(t), async (tx) => {
      if (res.status === "invalid_token" && res.error === "BadDeviceToken") {
        const ok = await tx.q(
          `select 1 from push_send ps join push_token pt on pt.tenant_id = ps.tenant_id and pt.device_id = ps.device_id
           where ps.tenant_id = $1 and ps.status = 'sent' and pt.platform = $2 and ps.device_id <> $3 and ps.updated_at > now() - interval '24 hours' limit 1`,
          [t, x.platform, x.device_id],
        );
        if (!ok.rowCount) res = { status: "failed", error: "BadDeviceToken_unconfirmed" };
      }
      if (res.status === "failed" && (CONFIG_ERRORS.has(res.error) || res.error === "BadDeviceToken_unconfirmed")) {
        log("error", "push configuration error: tokens kept, check FCM project / APNs topic and environment", {
          tenantId: t,
          platform: x.platform,
          code: res.error,
        });
      }
      if (res.status === "retry") {
        await tx.q(
          "update push_send set status = 'retry', last_error = $4, updated_at = now() where tenant_id = $1 and signal_id = $2 and device_id = $3",
          [t, s.id, x.device_id, short(res.error)],
        );
        return res;
      }
      const status = res.status === "sent" ? "sent" : res.status === "invalid_token" ? "invalid_token" : "failed";
      const err = res.status === "sent" ? null : short(res.error);
      await tx.q(
        "update push_send set status = $4, provider_id = $5, last_error = $6, updated_at = now() where tenant_id = $1 and signal_id = $2 and device_id = $3",
        [t, s.id, x.device_id, status, res.status === "sent" ? ((res.id ?? null)?.slice(0, 200) ?? null) : null, err],
      );
      // @relation(US-249-AC4, scope=range_start)
      // A token the push service reports invalid is deleted (only if it is still the same token)
      if (res.status === "invalid_token") {
        await tx.q("delete from push_token where tenant_id = $1 and device_id = $2 and token = $3", [
          t,
          x.device_id,
          x.token,
        ]);
        log("info", "push token invalid; deleted", { tenantId: t, deviceId: x.device_id, signalId: s.id });
      }
      // @relation(US-249-AC4, scope=range_end)
      return res;
    });
  }
}
