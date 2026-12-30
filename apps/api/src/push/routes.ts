// @relation(US-249, US-249-AC1, US-249-AC7, US-229-AC6, US-249-AC4, scope=file)
// Remote push REST:
//   POST   /api/push/token                the phone registers its FCM / APNs token for its device session
//   DELETE /api/push/token/:deviceId      the phone drops it (sign-out from the app; the server also deletes on
//                                         session revoke, wipe and member removal, migration 0811)
//   GET    /api/push/prefs                notification switches, one per kind, all on by default
//   PUT    /api/push/prefs
//   POST   /api/signals/:id/opened        a tap on a push by one of its recipients: +1 on the opened count of the
//                                         signal's event, kind and day (no row per signal or person)
//   POST   /api/signals/:id/coming        the account owner answers a key-account alert "I'm coming": a note in
//                                         the conversation and a push to the capturer ("Jonas is coming to the booth")
//   GET    /s/:ref                        a member's key-account e-mail link: counts an open, then the console's
//                                         conversation page (sign-in required there)
//   GET    /api/signals/dead-letters      operators: deliveries that went dead + devices that failed
//   GET    /api/signals/stats?event=      team-level counts per kind: signals, sent, opened
// The token is never returned by any route and never logged.
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { createHash } from "node:crypto";
import type { Db, Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { PUSH_KINDS, PushPrefs, PushTokenInput } from "@leadfair/domain";
import type { App, RouteHelpers } from "../http/index.ts";
import { fail, uuidParam } from "../http/index.ts";
import type { Principal } from "../auth/principal.ts";
import { emitSignal } from "../signals/dispatcher.ts";
import { serverNow } from "../sync/clock.ts";
import { firstName } from "../accounts/jobs.ts";

const userIdOf = (ref: string) => (/^user:[0-9a-f-]{36}$/.test(ref) ? ref.slice(5) : null);
/** a kind's opened count is shown only from this many signals on (no reading of one person's reaction) */
export const STATS_MIN_SIGNALS = 5;

/**
 * who may register a push token for a device. Outside dev only a device session for exactly that device (a
 * console session or a bare IdP token has no device whose sign-out would remove the token); in dev the e2e harness
 * signs in without a device session.
 */
export function pushRegistration(
  p: Pick<Principal, "session">,
  deviceId: string,
  dev: boolean,
): "ok" | "no_device_session" | "other_device" {
  if (p.session?.kind === "console") return "no_device_session";
  if (p.session?.deviceId && p.session.deviceId !== deviceId) return "other_device";
  if (!dev && (p.session?.kind !== "device" || !p.session.deviceId)) return "no_device_session";
  return "ok";
}

/** the note id of an owner's "I'm coming" (one per key-account signal, so a repeated tap writes nothing new) */
export const comingNoteId = (signalId: string) => {
  const h = createHash("sha256").update(`coming:${signalId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** The e-mail link reference of a signal: `<signal id>.<mac>` (keyed per tenant, no expiry; it only counts an open). */
export function signalLinkRef(hashSecret: string, tenantId: string, signalId: string): string {
  const mac = createHmac("sha256", hashSecret)
    .update(`signal-open:${tenantId}:${signalId}`)
    .digest("base64url")
    .slice(0, 22);
  return `${tenantId}.${signalId}.${mac}`;
}
function checkLinkRef(hashSecret: string, ref: string): { tenantId: string; signalId: string } | null {
  const m = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{22})$/.exec(ref);
  if (!m) return null;
  const want = Buffer.from(signalLinkRef(hashSecret, m[1]!, m[2]!).slice(-22));
  const got = Buffer.from(m[3]!);
  return want.length === got.length && timingSafeEqual(want, got) ? { tenantId: m[1]!, signalId: m[2]! } : null;
}

/** +1 on the opened count of the signal's event, kind and day */
async function countOpen(tx: Tx, tenantId: string, s: { event_id: string; kind: string }) {
  await tx.q(
    `insert into booth_signal_open_count (tenant_id, event_id, kind, day, opened) values ($1, $2, $3, current_date, 1)
     on conflict (tenant_id, event_id, kind, day) do update set opened = booth_signal_open_count.opened + 1`,
    [tenantId, s.event_id, s.kind],
  );
}

export function registerPushRoutes(
  app: App,
  d: { db: Db; jobs: JobRunner; hashSecret: string; consoleUrl: string; dev: boolean },
  h: RouteHelpers,
) {
  const { db } = d;

  app.post("/api/push/token", async (c) => {
    const p = h.need(c, "push.register");
    const userId = userIdOf(p.ref);
    if (!userId) fail(403, "only a person's phone registers for push");
    const b = await h.body(c, PushTokenInput);
    const v = PushTokenInput.parse(b);
    const ok = pushRegistration(p, v.deviceId, d.dev);
    if (ok === "other_device") fail(403, "this session belongs to another device");
    if (ok === "no_device_session") fail(403, "only a phone's device session registers for push");
    const out = await db.command(h.ctxOf(c, p), async (tx) => {
      const t = p.tenantId;
      await tx.q(
        "insert into device (tenant_id, id, principal, app_version) values ($1, $2, $3, $4) on conflict do nothing",
        [t, v.deviceId, p.ref, v.appVersion ?? null],
      );
      const dev = (
        await tx.q("select principal, wipe_requested_at from device where tenant_id = $1 and id = $2 for update", [
          t,
          v.deviceId,
        ])
      ).rows[0];
      if (dev.principal !== p.ref) return "foreign" as const;
      if (dev.wipe_requested_at) return "wiped" as const;
      // a token moves with the app install: from another device row of the same person, or one whose session
      // is dead; a live colleague's token is never taken over
      const other = (
        await tx.q(
          "select device_id, user_id, session_id from push_token where tenant_id = $1 and token = $2 and device_id <> $3",
          [t, v.token, v.deviceId],
        )
      ).rows[0];
      if (other && other.user_id !== userId) {
        const dead = other.session_id
          ? (await tx.q("select 1 from push_dead_sessions($1::uuid[])", [[other.session_id]])).rowCount
          : 0;
        if (!dead) return "taken" as const;
      }
      if (other)
        await tx.q("delete from push_token where tenant_id = $1 and device_id = $2 and token = $3", [
          t,
          other.device_id,
          v.token,
        ]);
      const prev = (
        await tx.q("select token = $3 as same from push_token where tenant_id = $1 and device_id = $2", [
          t,
          v.deviceId,
          v.token,
        ])
      ).rows[0];
      await tx.q(
        `insert into push_token (tenant_id, device_id, user_id, session_id, platform, token, app_version, language)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (tenant_id, device_id) do update set user_id = excluded.user_id, session_id = excluded.session_id, platform = excluded.platform,
           token = excluded.token, app_version = excluded.app_version, language = excluded.language, updated_at = now()`,
        [t, v.deviceId, userId, p.session?.id ?? null, v.platform, v.token, v.appVersion ?? null, v.language],
      );
      if (!prev?.same) await tx.audit("push.token_registered", "device", v.deviceId, { platform: v.platform });
      return "ok" as const;
    });
    if (out === "foreign") fail(403, "device belongs to another login");
    if (out === "taken") fail(409, "this push token is registered to another person's phone");
    if (out === "wiped") fail(410, "wiped", { wipe: true });
    return c.json({ registered: true });
  });

  app.delete("/api/push/token/:deviceId", async (c) => {
    const p = h.need(c, "push.register");
    const id = c.req.param("deviceId");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) fail(404, "not found");
    const n = await db.command(h.ctxOf(c, p), async (tx) => {
      const r = await tx.q(
        "delete from push_token p using device d where p.tenant_id = $1 and p.device_id = $2 and d.tenant_id = p.tenant_id and d.id = p.device_id and d.principal = $3",
        [p.tenantId, id, p.ref],
      );
      if (r.rowCount) await tx.audit("push.token_deleted", "device", id, { via: "app" });
      return r.rowCount ?? 0;
    });
    return c.json({ deleted: n > 0 });
  });

  const prefsOf = (off: readonly string[]): PushPrefs =>
    Object.fromEntries(PUSH_KINDS.map((k) => [k, !off.includes(k)])) as PushPrefs;

  app.get("/api/push/prefs", async (c) => {
    const p = h.need(c, "push.register");
    const userId = userIdOf(p.ref);
    if (!userId) fail(403, "only people have notification switches");
    const r = await db.read(p.tenantId, (q) =>
      q.query("select kinds_off from push_pref where tenant_id = $1 and user_id = $2", [p.tenantId, userId]),
    );
    return c.json(prefsOf(r.rows[0]?.kinds_off ?? []));
  });

  app.put("/api/push/prefs", async (c) => {
    const p = h.need(c, "push.register");
    const userId = userIdOf(p.ref);
    if (!userId) fail(403, "only people have notification switches");
    const b = await h.body(c, PushPrefs);
    const off = PUSH_KINDS.filter((k) => b[k] === false);
    await db.command(h.ctxOf(c, p), async (tx) => {
      await tx.q(
        "insert into push_pref (tenant_id, user_id, kinds_off) values ($1, $2, $3) on conflict (tenant_id, user_id) do update set kinds_off = excluded.kinds_off, updated_at = now()",
        [p.tenantId, userId, off],
      );
    });
    return c.json(prefsOf(off));
  });

  app.post("/api/signals/:id/opened", async (c) => {
    const p = h.need(c, "push.register");
    const id = uuidParam(c, "id");
    const me = userIdOf(p.ref);
    const ok = await db.command(h.ctxOf(c, p), async (tx) => {
      const s = (
        await tx.q("select event_id, kind, recipients from booth_signal where tenant_id = $1 and id = $2", [
          p.tenantId,
          id,
        ])
      ).rows[0];
      if (!s) return "gone" as const;
      // only a recipient's tap counts (the phone counts each signal once)
      if (!me || !(s.recipients as string[]).includes(me)) return "not_yours" as const;
      await countOpen(tx, p.tenantId, s);
      return "ok" as const;
    });
    if (ok === "gone") fail(404, "not found");
    if (ok === "not_yours") fail(403, "only a recipient opens a signal");
    return c.json({ opened: true });
  });

  // the account owner's "I'm coming" (from the push action or the conversation screen)
  app.post("/api/signals/:id/coming", async (c) => {
    const p = h.need(c, "push.register");
    const id = uuidParam(c, "id");
    const me = userIdOf(p.ref);
    const out = await db.command(h.ctxOf(c, p), async (tx) => {
      const s = (
        await tx.q(
          `select b.id, b.event_id, b.kind, b.lead_id, b.recipients, b.actor_user_id, e.languages from booth_signal b join event e on e.tenant_id = b.tenant_id and e.id = b.event_id
           where b.tenant_id = $1 and b.id = $2`,
          [p.tenantId, id],
        )
      ).rows[0];
      if (!s || s.kind !== "key_account" || !s.lead_id) return { r: "gone" as const };
      if (!me || !(s.recipients as string[]).includes(me)) return { r: "not_yours" as const };
      const lead = (
        await tx.q("select 1 from lead where tenant_id = $1 and id = $2 and deleted_at is null and erased_at is null", [
          p.tenantId,
          s.lead_id,
        ])
      ).rowCount;
      if (!lead) return { r: "gone" as const };
      const owner = (await tx.q("select display_name, email from app_user where id = $1", [me])).rows[0];
      const name = firstName(owner?.display_name?.trim() || owner?.email || p.label);
      const en = Array.isArray(s.languages) && s.languages[0] === "en";
      const noteId = comingNoteId(id);
      const hlc = serverNow();
      const body = en ? "On my way to the booth." : "Ich komme zum Stand.";
      const ins = await tx.q(
        `insert into note_entry (tenant_id, id, lead_id, author_principal, author_user_id, author_label, body, created_at, hlc, field_hlc, version, visibility, mentions)
         values ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9, 1, 'team', _lc_team_mentions($1, $3, $10::uuid[])) on conflict (tenant_id, id) do nothing`,
        [
          p.tenantId,
          noteId,
          s.lead_id,
          p.ref,
          me,
          (p.label || "unknown").slice(0, 200),
          body,
          hlc,
          { leadId: hlc, createdAt: hlc, body: hlc },
          s.actor_user_id ? [s.actor_user_id] : [],
        ],
      );
      if (!ins.rowCount) return { r: "ok" as const, again: true };
      await tx.audit("signal.coming", "lead", s.lead_id, { signalId: id });
      // the capturer gets "Jonas is coming to the booth" (a mention signal; the push text knows the dedupe prefix)
      if (s.actor_user_id && s.actor_user_id !== me) {
        await emitSignal(tx, d.jobs, {
          kind: "mention",
          eventId: s.event_id,
          leadId: s.lead_id,
          sourceId: noteId,
          dedupeKey: `coming:${id}`,
          recipients: [s.actor_user_id],
          actorUserId: me,
          actorLabel: name,
        });
      }
      return { r: "ok" as const, again: false };
    });
    if (out.r === "gone") fail(404, "not found");
    if (out.r === "not_yours") fail(403, "only the account owner answers this alert");
    return c.json({ coming: true, again: out.again });
  });

  // a member's key-account e-mail link (public: the target page asks for the sign-in)
  app.get("/s/:ref", async (c) => {
    const ref = checkLinkRef(d.hashSecret, c.req.param("ref"));
    if (!ref) return c.text("This link is not valid.", 404);
    const lead = await db.command(
      { tenantId: ref.tenantId, actor: { type: "system", id: "signal-link" } },
      async (tx) => {
        const s = (
          await tx.q("select lead_id, event_id, kind from booth_signal where tenant_id = $1 and id = $2", [
            ref.tenantId,
            ref.signalId,
          ])
        ).rows[0];
        if (!s) return null;
        await countOpen(tx, ref.tenantId, s);
        return (s.lead_id as string | null) ?? "";
      },
    );
    if (lead === null) return c.text("This link is no longer valid.", 404);
    return c.redirect(lead ? `${d.consoleUrl}/leads/${lead}` : `${d.consoleUrl}/leads`, 302);
  });

  app.get("/api/signals/dead-letters", async (c) => {
    const p = h.need(c, "audit.read");
    const days = Math.min(30, Math.max(1, Number(c.req.query("days") ?? 7) || 7));
    const r = await db.read(p.tenantId, async (q) => ({
      deliveries: (
        await q.query(
          `select s.id as signal_id, s.kind, s.event_id, s.lead_id, s.created_at, d.channel, d.attempts, d.last_error, d.done_at
           from booth_signal_delivery d join booth_signal s on s.tenant_id = d.tenant_id and s.id = d.signal_id
           where d.tenant_id = $1 and d.status = 'dead' and s.created_at > now() - $2 * interval '1 day' order by s.created_at desc limit 500`,
          [p.tenantId, days],
        )
      ).rows,
      devices: (
        await q.query(
          `select x.signal_id, s.kind, x.device_id, x.status, x.attempts, x.provider, x.last_error, x.updated_at
           from push_send x join booth_signal s on s.tenant_id = x.tenant_id and s.id = x.signal_id
           where x.tenant_id = $1 and x.status in ('failed', 'invalid_token') and x.created_at > now() - $2 * interval '1 day' order by x.updated_at desc limit 500`,
          [p.tenantId, days],
        )
      ).rows,
    }));
    return c.json({
      deliveries: r.deliveries.map((x) => ({
        signalId: x.signal_id,
        kind: x.kind,
        eventId: x.event_id,
        leadId: x.lead_id,
        createdAt: x.created_at,
        channel: x.channel,
        attempts: x.attempts,
        error: x.last_error,
        deadAt: x.done_at,
      })),
      devices: r.devices.map((x) => ({
        signalId: x.signal_id,
        kind: x.kind,
        deviceId: x.device_id,
        status: x.status,
        attempts: x.attempts,
        provider: x.provider,
        error: x.last_error,
        at: x.updated_at,
      })),
    });
  });

  app.get("/api/signals/stats", async (c) => {
    const eventId = c.req.query("event") ?? "";
    if (!/^[0-9a-f-]{36}$/.test(eventId)) fail(400, "event required");
    const p = h.need(c, "keyaccount.manage", { eventId });
    const r = await db.read(p.tenantId, async (q) => {
      const sig = (
        await q.query(
          `select s.kind, count(*)::int as signals,
                  count(*) filter (where exists (select 1 from booth_signal_delivery d where d.tenant_id = s.tenant_id and d.signal_id = s.id and d.status = 'succeeded'))::int as sent
           from booth_signal s where s.tenant_id = $1 and s.event_id = $2 group by s.kind order by s.kind`,
          [p.tenantId, eventId],
        )
      ).rows;
      const opened = new Map(
        (
          await q.query(
            "select kind, sum(opened)::int as n from booth_signal_open_count where tenant_id = $1 and event_id = $2 group by kind",
            [p.tenantId, eventId],
          )
        ).rows.map((x) => [x.kind as string, x.n as number]),
      );
      // below STATS_MIN_SIGNALS a count could name one person's reaction: no opened count then
      return sig.map((x) => ({
        kind: x.kind,
        signals: x.signals,
        sent: x.sent,
        opened: x.signals >= STATS_MIN_SIGNALS ? Math.min(opened.get(x.kind) ?? 0, x.signals) : null,
      }));
    });
    return c.json(
      z
        .array(z.object({ kind: z.string(), signals: z.number(), sent: z.number(), opened: z.number().nullable() }))
        .parse(r),
    );
  });
}
