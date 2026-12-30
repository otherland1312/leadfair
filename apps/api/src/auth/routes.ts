// @relation(US-110, US-121, US-122, US-123, US-242, US-412, US-413, scope=file)
// Identity routes. Registered from app.ts with the
// shared helpers. Public routes take an opaque token and answer the same way for unknown and wrong tokens.
//   POST /api/auth/link                 e-mail sign-in link (console sign-up / sign-in, or the app) -> 202 always
//   POST /api/auth/link/redeem          link -> session (console 12 h; app: device session)
//   POST /api/auth/invite/redeem        personal invite -> device session on the invite's event (+ lost-phone notice)
//   POST /api/auth/join/redeem          join QR of the day + name -> temporary booth member + device session
//   GET  /api/auth/session              who am I, MFA state, ending state (the app polls it on connect)
//   POST /api/auth/session/refresh      extend a device session to the current event window
//   POST /api/auth/sign-out             revoke this session (or keep it to upload the queue: keepForUpload)
//   POST /api/auth/mfa/enrol | verify   TOTP for owners / admins signing in by e-mail link
//   POST /api/auth/invites              invite members by e-mail (per-address language), creates the membership
//   POST /api/auth/invites/:userId/resend
//   GET  /api/auth/readiness?event=     who is ready: invited / signed in / last sync / unsent (no lead counts)
//   POST /api/auth/join-codes           show the join QR of today for an event (revokes the previous one)
//   GET  /i/:token  /j/:token  /l/:token   landing pages: open the app with the token
import { photoRefs } from "../photos/routes.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import QRCode from "qrcode";
import { z } from "zod";
import { EmailAddress } from "../email-address.ts";
import type { Db } from "@leadfair/db";
import { MFA_REQUIRED, can, type Role } from "@leadfair/policy";
import type { App, RouteHelpers, Ctx } from "../http/index.ts";
import { fail } from "../http/index.ts";
import type { MailProvider } from "../mail/provider.ts";
import { clientIp } from "../mail/tokens.ts";
import { log } from "../obs/log.ts";
import { RateLimiter } from "../http/ratelimit.ts";
import type { Membership, Principal } from "./principal.ts";
import { DEV_ISSUER, type Identity } from "./providers.ts";
import {
  CONSOLE_TTL_MS,
  deviceSessionExpiry,
  EVENT_GRACE_MS,
  keepForUpload,
  openSession,
  readSession,
  updateSession,
} from "./session.ts";
import { inviteMail, landingPage, linkMail, pickLang, type Lang } from "./texts.ts";
import { newToken, parseToken } from "./tokens.ts";
import { base32, newTotpSecret, otpauthUri, seal, unseal, verifyTotp } from "./totp.ts";

/** E-mail-link identities: Core proves the address; subject = the lowercased address. */
export const EMAIL_ISSUER = "urn:leadfair:email";
/** People who joined by the event's join QR (no address): subject = random uuid, display name given. */
export const JOIN_ISSUER = "urn:leadfair:join";
export const LINK_TTL_MS = 15 * 60_000;
export const INVITE_MIN_MS = 14 * 86_400_000;
export const INVITE_MAX_USES = 10;
const DeviceId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const INVITE_ROLES = ["admin", "event_manager", "booth_staff", "expert", "reviewer", "viewer"] as const;
/** roles an event manager may invite to an event in their scope */
const EVENT_TEAM_ROLES: ReadonlySet<string> = new Set(["booth_staff", "expert"]);

export interface IdentityDeps {
  db: Db;
  mail: MailProvider;
  mailFrom: string;
  /** public origin of the API (landing pages) and the console URL (sign-in links) */
  publicOrigin: string;
  consoleUrl: string;
  hashSecret: string;
  /** seals TOTP seeds (the `totp` subkey of keys.ts) */
  totpKey: Buffer;
  /** dev mode (AUTH_MODE=dev): e-mail identities share the dev issuer, so members added by e-mail sign in by link too */
  dev: boolean;
  stores?: { playStore: string; appStore: string };
  now?: () => number;
}

export type IdentityHelpers = RouteHelpers;

const lower = (s: string) => s.trim().toLowerCase();
const isoDay = (ms: number, l: Lang) =>
  new Intl.DateTimeFormat(l === "de" ? "de-DE" : "en-GB", { dateStyle: "long", timeZone: "Europe/Berlin" }).format(
    new Date(ms),
  );

export function registerIdentityRoutes(app: App, d: IdentityDeps, h: IdentityHelpers) {
  const { db } = d;
  const now = d.now ?? Date.now;
  const emailIssuer = d.dev ? DEV_ISSUER : EMAIL_ISSUER;
  const stores = d.stores ?? {
    playStore: process.env.APP_PLAY_STORE_URL ?? "https://play.google.com/store/apps/details?id=app.leadfair.capture",
    appStore: process.env.APP_APPLE_STORE_URL ?? "https://apps.apple.com/app/leadfair",
  };
  // per client address and kind; tokens are 256-bit, this only keeps floods (join spam, mail bombing) out
  const perMin = Number(process.env.AUTH_PUBLIC_RATE_PER_MIN ?? 20) || 20;
  // one bucket per kind and client address (IPv6 per /64), never a platform-wide bucket (no sign-in DoS)
  const publicLimiter = new RateLimiter({ perPrincipalPerMin: perMin, perTenantPerMin: perMin }, now);
  const throttle = (c: Ctx, kind: string) => {
    const sec = publicLimiter.take(`${kind}:${addressKey(clientIp(c))}`, "-");
    if (sec) {
      c.header("retry-after", String(sec));
      fail(429, "too many attempts, wait a minute", { retryAfterSec: sec });
    }
  };
  const identityOf = (c: Ctx): Identity => {
    const id = c.get("identity") as Identity | undefined;
    if (!id) fail(401, "authentication required");
    return id!;
  };
  const bearer = (c: Ctx) => /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1] ?? "";

  /** latest event end (ms) of the events the membership covers; null scopes = every event of the tenant */
  async function eventEnds(tenantId: string, scopes: readonly string[] | null): Promise<(number | null)[]> {
    const r = await db.read(tenantId, (q) =>
      q.query(
        `select ${END_MS} as end_ms from event where tenant_id = $1 and deleted_at is null and ($2::uuid[] is null or id = any($2))`,
        [tenantId, scopes],
      ),
    );
    return r.rows.map((x) => (x.end_ms === null ? null : Number(x.end_ms)));
  }

  async function memberships(id: Identity): Promise<Membership[]> {
    const r = await db.unscoped(
      "select * from auth_memberships_v2($1, $2)",
      [id.issuer, id.subject],
      `idp:${id.issuer}:${id.subject}`,
    );
    return r.rows.map((x) => ({
      tenantId: x.tenant_id,
      userId: x.user_id,
      role: x.role,
      eventScopes: x.event_scopes,
      accessUntil: x.access_until ? new Date(x.access_until).toISOString() : null,
      ending: x.ending ?? null,
      pending: x.pending === true,
    }));
  }

  async function mfaState(
    id: Identity,
    ms: Membership[],
    bearerIsSession = true,
  ): Promise<{ required: boolean; enrolled: boolean; satisfied: boolean; method: "totp" | "idp" }> {
    const required = ms.some((m) => !m.ending && MFA_REQUIRED.has(m.role));
    // company logins (Zitadel) and dev tokens carry their own second factor in amr
    if (id.issuer !== emailIssuer || !bearerIsSession)
      return { required, enrolled: id.mfa, satisfied: !required || id.mfa, method: "idp" };
    const r = (
      await db.unscoped("select * from auth_mfa_get($1, $2)", [id.issuer, id.subject], `mfa:${id.issuer}:${id.subject}`)
    ).rows[0];
    return { required, enrolled: !!r?.confirmed_at, satisfied: !required || id.mfa, method: "totp" };
  }

  // @relation(US-242-AC3, scope=range_start)
  /** a device session for this identity, long enough for every event in its memberships */
  async function deviceSession(
    id: Identity,
    ms: Membership[],
    deviceId: string,
    via: "link" | "invite" | "join",
    tenantId: string,
  ) {
    const ends: (number | null)[] = [];
    let access: number | null = null;
    for (const m of ms.filter((x) => !x.ending)) {
      ends.push(...(await eventEnds(m.tenantId, m.eventScopes)));
      if (m.accessUntil) access = Math.max(access ?? 0, Date.parse(m.accessUntil));
    }
    return openSession(db, {
      identity: id,
      kind: "device",
      deviceId,
      via,
      tenantId,
      expiresAt: deviceSessionExpiry(now(), ends, access),
    });
  }
  // @relation(US-242-AC3, scope=range_end)

  // @relation(US-122-AC3, scope=range_start)
  /** other devices of this member in the tenant that still hold unsent leads (lost phone) */
  async function otherDevicesPending(tenantId: string, userId: string, deviceId: string) {
    const r = await db.read(tenantId, (q) =>
      q.query(
        "select id, pending_count, last_seen from device where tenant_id = $1 and principal = $2 and id <> $3 and wipe_requested_at is null and coalesce(pending_count, 0) > 0 order by last_seen desc",
        [tenantId, `user:${userId}`, deviceId],
      ),
    );
    return {
      devices: r.rows.map((x) => ({
        id: x.id,
        pending: Number(x.pending_count),
        lastSeen: new Date(x.last_seen).toISOString(),
      })),
      pending: r.rows.reduce((n, x) => n + Number(x.pending_count), 0),
    };
  }
  // @relation(US-122-AC3, scope=range_end)

  async function eventInfo(tenantId: string, eventId: string | null) {
    if (!eventId) return null;
    const r = await db.read(tenantId, (q) =>
      q.query(
        `select id, name, ends_on::text as ends_on, time_zone, ${END_MS} as end_ms from event where tenant_id = $1 and id = $2 and deleted_at is null`,
        [tenantId, eventId],
      ),
    );
    const x = r.rows[0];
    return x
      ? {
          id: x.id as string,
          name: x.name as string,
          endsOn: x.ends_on as string | null,
          timeZone: x.time_zone as string,
          endMs: x.end_ms === null ? null : Number(x.end_ms),
        }
      : null;
  }

  async function sendMail(
    to: string,
    m: { subject: string; text: string; html: string },
    kind: string,
    tenantId = "platform",
  ) {
    const messageId = randomUUID();
    await d.mail.send({
      from: { name: "leadfair", address: d.mailFrom },
      to,
      subject: m.subject,
      text: m.text,
      html: m.html,
      attachments: [],
      messageId,
      tags: { tenant: tenantId, message: messageId, kind },
    });
    return messageId;
  }

  // ---------------------------------------------------------------- public: e-mail link
  app.post("/api/auth/link", async (c) => {
    throttle(c, "link");
    const b = await h.body(c, SignInLinkBody);
    const email = lower(b.email);
    const t = newToken("lfl");
    const before = (
      await db.unscoped(
        "select * from auth_link_create($1, $2, $3, $4, $5) as r(n)",
        [t.id, t.secretHash, email, b.purpose, new Date(now() + LINK_TTL_MS)],
        `link:${email}`,
      )
    ).rows[0].n as number;
    // same answer whether or not the address is known or capped (no account enumeration)
    if (before < 5) {
      const lang = b.language ?? pickLang(c.req.header("accept-language"));
      const link = b.purpose === "console" ? `${d.consoleUrl}/#signin=${t.token}` : `${d.publicOrigin}/l/${t.token}`;
      try {
        await sendMail(email, linkMail(link, LINK_TTL_MS / 60_000, lang), "sign_in_link");
        if (d.dev) devLinks.set(email, link);
      } catch (e) {
        log("warn", "sign-in link mail failed", { err: (e as Error).message });
      }
    }
    return c.json({ sent: true, validMinutes: LINK_TTL_MS / 60_000 }, 202);
  });

  app.post("/api/auth/link/redeem", async (c) => {
    throttle(c, "redeem");
    const b = await h.body(
      c,
      z.object({ token: z.string().max(200), device: DeviceId.optional(), tenantId: z.uuid().optional() }).strict(),
    );
    const k = parseToken("lfl", b.token);
    if (!k) fail(410, "link_invalid");
    // look first; an app link is used only once a workspace is known (no burnt link on "no membership")
    const peek = (await db.unscoped("select * from auth_link_peek($1, $2)", [k!.id, k!.secretHash], `link:${k!.id}`))
      .rows[0];
    const bad = (o: string | undefined) =>
      fail(410, o === "used" ? "link_used" : o === "expired" ? "link_expired" : "link_invalid");
    if (!peek || peek.outcome !== "ok") bad(peek?.outcome);
    const email = peek.email as string;
    const id: Identity = { issuer: emailIssuer, subject: email, email, mfa: false };
    let ms = await memberships(id);
    let appTenant: string | null = null;
    if (peek.purpose === "app") {
      if (!b.device) fail(400, "device id required");
      const active = ms.filter((m) => !m.ending);
      if (!active.length) fail(403, "no_membership");
      // a phone session works in one workspace; with several, the person chooses once
      const pick = b.tenantId
        ? active.find((m) => m.tenantId === b.tenantId)
        : active.length === 1
          ? active[0]
          : undefined;
      if (!pick) fail(409, "choose_workspace", { workspaces: await workspaceNames(active) });
      appTenant = pick!.tenantId;
    }
    const r = (await db.unscoped("select * from auth_link_consume($1, $2)", [k!.id, k!.secretHash], `link:${k!.id}`))
      .rows[0];
    if (!r || r.outcome !== "ok") bad(r?.outcome);
    await db.unscoped(
      "select * from ensure_user($1, $2, $3)",
      [id.issuer, id.subject, email],
      `idp:${id.issuer}:${id.subject}`,
    );
    ms = await memberships(id);
    if (appTenant) {
      const s = await deviceSession(
        id,
        ms.filter((m) => m.tenantId === appTenant),
        b.device!,
        "link",
        appTenant,
      );
      return c.json({ token: s.token, expiresAt: s.expiresAt, kind: "device", tenantId: appTenant, label: email });
    }
    const s = await openSession(db, { identity: id, kind: "console", via: "link", expiresAt: now() + CONSOLE_TTL_MS });
    return c.json({ token: s.token, expiresAt: s.expiresAt, kind: "console", mfa: await mfaState(id, ms) });
  });

  // ---------------------------------------------------------------- public: invite and join QR
  app.post("/api/auth/invite/redeem", async (c) => {
    throttle(c, "redeem");
    const b = await h.body(c, z.object({ token: z.string().max(200), device: DeviceId }).strict());
    const k = parseToken("lfi", b.token);
    const tenantId = k
      ? ((await db.unscoped("select * from auth_invite_tenant($1, $2) as r(t)", [k.id, k.secretHash], `invite:${k.id}`))
          .rows[0]?.t as string | null)
      : null;
    if (!k || !tenantId) fail(410, "invite_invalid");
    const inv = (
      await db.read(tenantId!, (q) =>
        q.query(
          "select i.*, u.issuer, u.subject from invite i join app_user u on u.id = i.user_id where i.tenant_id = $1 and i.id = $2",
          [tenantId, k!.id],
        ),
      )
    ).rows[0];
    if (!inv || inv.revoked_at) fail(410, "invite_invalid");
    const inviter = (inv.created_by as string) ?? "";
    if (Date.parse(inv.expires_at) <= now()) fail(410, "invite_expired", { inviter });
    const id: Identity = { issuer: inv.issuer, subject: inv.subject, email: inv.email, mfa: false };
    const ms = await memberships(id);
    const m = ms.find((x) => x.tenantId === tenantId && !x.ending);
    if (!m) fail(410, "invite_revoked", { inviter });
    // The use cap is taken atomically (parallel redeems cannot pass it)
    const took = await db.command({ tenantId: tenantId!, actor: { type: "user", id: m!.userId } }, async (tx) => {
      const u = await tx.q(
        "update invite set uses = uses + 1, last_used_at = now() where tenant_id = $1 and id = $2 and uses < $3 and revoked_at is null returning uses",
        [tenantId, k!.id, INVITE_MAX_USES],
      );
      if (!u.rowCount) return false;
      await tx.audit("member.invite_redeemed", "membership", m!.userId, {
        invite: k!.id,
        device: b.device,
        use: u.rows[0].uses,
      });
      return true;
    });
    if (!took) fail(410, "invite_used_up", { inviter });
    const s = await deviceSession(id, [m!], b.device, "invite", tenantId!);
    const ev = await eventInfo(tenantId!, inv.event_id);
    return c.json({
      token: s.token,
      expiresAt: s.expiresAt,
      kind: "device",
      tenantId,
      event: ev ? { id: ev.id, name: ev.name } : null,
      label: inv.email,
      previous: await otherDevicesPending(tenantId!, m!.userId, b.device),
    });
  });

  app.post("/api/auth/join/redeem", async (c) => {
    throttle(c, "join");
    const b = await h.body(
      c,
      z.object({ token: z.string().max(200), device: DeviceId, name: z.string().trim().min(2).max(80) }).strict(),
    );
    const k = parseToken("lfj", b.token);
    const tenantId = k
      ? ((await db.unscoped("select * from auth_join_tenant($1, $2) as r(t)", [k.id, k.secretHash], `join:${k.id}`))
          .rows[0]?.t as string | null)
      : null;
    if (!k || !tenantId) fail(410, "join_invalid");
    const subject = randomUUID();
    const out = await db.command({ tenantId: tenantId!, actor: { type: "system", id: "join-qr" } }, async (tx) => {
      const j = (await tx.q("select * from join_code where tenant_id = $1 and id = $2 for update", [tenantId, k!.id]))
        .rows[0];
      if (!j || j.revoked_at || Date.parse(j.valid_until) <= now()) return { error: "join_expired" as const };
      if (j.uses >= j.max_uses) return { error: "join_full" as const };
      const ev = (
        await tx.q(
          `select id, name, ${END_MS} as end_ms from event where tenant_id = $1 and id = $2 and deleted_at is null`,
          [tenantId, j.event_id],
        )
      ).rows[0];
      if (!ev) return { error: "join_expired" as const };
      const userId = (await tx.q("select ensure_user_named($1, $2, null, $3) as id", [JOIN_ISSUER, subject, b.name]))
        .rows[0].id as string;
      // @relation(US-123, scope=range_start)
      // Temporary access ends with the fair (event end + 2 days); an event without an end date: 14 + 2 days (as invites)
      const accessUntil = accessEnd(ev.end_ms === null ? null : Number(ev.end_ms));
      // @relation(US-123, scope=range_end)
      // pending until an event manager approves: own captures only, no team view, no other event data
      await tx.q(
        "insert into membership (tenant_id, user_id, role, event_scopes, access_until, pending_since, join_code_id) values ($1, $2, 'booth_staff', $3, $4, now(), $5)",
        [tenantId, userId, [ev.id], accessUntil, k!.id],
      );
      await tx.q("update join_code set uses = uses + 1 where tenant_id = $1 and id = $2", [tenantId, k!.id]);
      await tx.audit("member.joined", "membership", userId, {
        joinCode: k!.id,
        event: ev.id,
        role: "booth_staff",
        pending: true,
        accessUntil: accessUntil.toISOString(),
      });
      return { userId, event: { id: ev.id as string, name: ev.name as string }, accessUntil };
    });
    if ("error" in out) fail(410, out.error!);
    const ok = out as { userId: string; event: { id: string; name: string }; accessUntil: Date };
    const id: Identity = { issuer: JOIN_ISSUER, subject, mfa: false };
    const s = await openSession(db, {
      identity: id,
      kind: "device",
      deviceId: b.device,
      via: "join",
      tenantId,
      expiresAt: deviceSessionExpiry(now(), [ok.accessUntil.getTime() - EVENT_GRACE_MS], ok.accessUntil.getTime()),
    });
    return c.json({
      token: s.token,
      expiresAt: s.expiresAt,
      kind: "device",
      tenantId,
      event: ok.event,
      label: b.name,
      pending: true,
      previous: { devices: [], pending: 0 },
    });
  });

  // ---------------------------------------------------------------- session
  app.get("/api/auth/session", async (c) => {
    const id = identityOf(c);
    const p = c.get("principal") as Principal | undefined;
    const ms = ((c.get("memberships") as Membership[] | undefined) ?? []).slice(0, 50);
    const s = p?.session ?? (bearer(c).startsWith("lfs_") ? await sessionInfo(bearer(c)) : undefined);
    // @relation(US-411-AC2, scope=range_start)
    // The phone of this session learns its wipe here: that is the acknowledgement
    if (p?.ending === "wiped" && s?.deviceId && p.tenantId) {
      await db
        .command({ tenantId: p.tenantId, actor: { type: "system", id: "device-wipe" } }, async (tx) => {
          const r = await tx.q(
            "update device set wiped_at = now() where tenant_id = $1 and id = $2 and wipe_requested_at is not null and wiped_at is null returning id",
            [p.tenantId, s.deviceId],
          );
          if (r.rowCount) await tx.audit("device.wiped", "device", s.deviceId!, {});
        })
        .catch((err) =>
          log("warn", "device wipe acknowledgement not stored", { deviceId: s.deviceId, error: String(err) }),
        );
    }
    // @relation(US-411-AC2, scope=range_end)
    return c.json({
      identity: { issuer: id.issuer, email: id.email ?? null, mfa: id.mfa },
      label: p?.label ?? id.email ?? null,
      tenantId: p?.tenantId ?? null,
      role: p?.ending ? null : (p?.role ?? null),
      // a phone session whose workspace has no membership (and nothing to drain) any more
      ending: p?.ending ?? (!p && s?.tenantId ? "no_workspace" : null),
      pending: p?.pending === true,
      session: s ?? null,
      refreshAfter: s ? new Date(Math.max(now(), Date.parse(s.expiresAt) - 7 * 86_400_000)).toISOString() : null,
      mfa: await mfaState(id, ms, bearer(c).startsWith("lfs_")),
      serverTime: now(),
    });
  });
  async function sessionInfo(token: string) {
    const r = await readSession(db, token);
    return r
      ? {
          id: r.id,
          kind: r.kind,
          deviceId: r.deviceId,
          expiresAt: r.expiresAt.toISOString(),
          tenantId: r.tenantId,
          uploadOnly: r.uploadOnly,
        }
      : undefined;
  }

  app.post("/api/auth/session/refresh", async (c) => {
    const id = identityOf(c);
    const tok = bearer(c);
    const s = await readSession(db, tok);
    if (!s || s.kind !== "device") fail(400, "only phone sessions are refreshed");
    const p = c.get("principal") as Principal | undefined;
    if (!p || p.ending || s!.uploadOnly) fail(403, "session_ending");
    const ms = (await memberships(id)).filter((m) => !m.ending && m.tenantId === p!.tenantId);
    if (!ms.length) fail(403, "no_membership");
    const ends: (number | null)[] = [];
    let access: number | null = null;
    for (const m of ms) {
      ends.push(...(await eventEnds(m.tenantId, m.eventScopes)));
      if (m.accessUntil) access = Math.max(access ?? 0, Date.parse(m.accessUntil));
    }
    // never shorter than it already is
    const exp = Math.max(s!.expiresAt.getTime(), deviceSessionExpiry(now(), ends, access));
    await updateSession(db, tok, { expiresAt: exp });
    return c.json({ expiresAt: new Date(exp).toISOString() });
  });

  app.post("/api/auth/sign-out", async (c) => {
    identityOf(c);
    const b = await h.body(c, SignOutBody).catch(() => ({ keepForUpload: false }));
    const tok = bearer(c);
    // @relation(US-242, scope=range_start)
    // "sign out anyway" keeps the session so the phone can still send this person's leads
    // kept means upload-only (lead.capture), at most 7 more days
    if (tok.startsWith("lfs_"))
      await (b.keepForUpload ? keepForUpload(db, tok) : updateSession(db, tok, { revoke: "signed_out" }));
    // @relation(US-242, scope=range_end)
    return c.json({ signedOut: true, kept: b.keepForUpload });
  });

  // @relation(US-412, scope=range_start)
  // ---------------------------------------------------------------- MFA
  app.post("/api/auth/mfa/enrol", async (c) => {
    const id = identityOf(c);
    if (id.issuer !== emailIssuer) fail(409, "this login brings its own second factor (company login)");
    if ((c.get("principal") as Principal | undefined)?.ending) fail(403, "session_ending");
    const secret = newTotpSecret();
    const sealed = seal(d.totpKey, `${id.issuer}|${id.subject}`, secret);
    const ok = (
      await db.unscoped(
        "select * from auth_mfa_enrol($1, $2, $3) as r(ok)",
        [id.issuer, id.subject, sealed],
        `mfa:${id.issuer}:${id.subject}`,
      )
    ).rows[0].ok;
    if (!ok) fail(409, "mfa_already_enrolled");
    // 8 one-time recovery codes, shown once, stored as hashes
    const codes = recoveryCodes();
    await db.unscoped(
      "select * from auth_mfa_set_recovery($1, $2, $3) as r(ok)",
      [id.issuer, id.subject, codes.map(hashRecovery)],
      `mfa:${id.issuer}:${id.subject}`,
    );
    const uri = otpauthUri(secret, id.email ?? id.subject);
    return c.json({
      otpauth: uri,
      secret: base32(secret),
      recoveryCodes: codes,
      svg: await QRCode.toString(uri, { type: "svg", errorCorrectionLevel: "M", margin: 2 }),
    });
  });
  // @relation(US-412, scope=range_end)

  app.post("/api/auth/mfa/verify", async (c) => {
    const id = identityOf(c);
    const tok = bearer(c);
    if (!tok.startsWith("lfs_")) fail(409, "only sessions from an e-mail link verify a code here");
    const b = await h.body(
      c,
      z
        .object({
          code: z
            .string()
            .trim()
            .regex(/^(\d{6}|[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})$/i),
        })
        .strict(),
    );
    const gate = `mfa:${id.issuer}:${id.subject}`;
    const r = (await db.unscoped("select * from auth_mfa_get($1, $2)", [id.issuer, id.subject], gate)).rows[0];
    if (!r) fail(409, "mfa_not_enrolled");
    // lockout per identity in the database (5 wrong codes -> 15 min, doubling), whatever the address
    const locked = (until: unknown) => {
      const ms = until ? Date.parse(String(until)) : 0;
      if (ms > now()) {
        c.header("retry-after", String(Math.ceil((ms - now()) / 1000)));
        fail(429, "mfa_locked", { until: new Date(ms).toISOString() });
      }
    };
    locked(r.locked_until);
    throttle(c, "mfa");
    const wrong = async (code: string) => {
      const until = (await db.unscoped("select * from auth_mfa_fail($1, $2) as r(t)", [id.issuer, id.subject], gate))
        .rows[0]?.t;
      if (until) log("warn", "mfa locked after wrong codes", { issuer: id.issuer });
      locked(until);
      fail(422, code);
    };
    if (b.code.includes("-")) {
      const ok =
        r.confirmed_at &&
        (
          await db.unscoped(
            "select * from auth_mfa_use_recovery($1, $2, $3) as r(ok)",
            [id.issuer, id.subject, hashRecovery(b.code)],
            gate,
          )
        ).rows[0].ok;
      if (!ok) await wrong("code_wrong");
    } else {
      const step = verifyTotp(unseal(d.totpKey, `${id.issuer}|${id.subject}`, r.totp_sealed), b.code, now());
      if (step === null) await wrong("code_wrong");
      const accepted = (
        await db.unscoped("select * from auth_mfa_accept($1, $2, $3) as r(ok)", [id.issuer, id.subject, step], gate)
      ).rows[0].ok;
      if (!accepted) await wrong("code_used");
    }
    await updateSession(db, tok, { mfa: true });
    return c.json({ mfa: true });
  });

  // @relation(US-121, scope=range_start)
  // ---------------------------------------------------------------- invites
  /** may p invite `role` to `eventId`? owners/admins: anyone (owner only by owners); event managers: the event team of their events */
  function mayInvite(p: Principal, role: string, eventId: string | null) {
    if (can(p, "member.manage").allow) return role !== "owner" || can(p, "member.manage_owner").allow;
    return eventId !== null && EVENT_TEAM_ROLES.has(role) && can(p, "event.update", { eventId }).allow;
  }
  // @relation(US-121, scope=range_end)

  async function issueInvite(
    p: Principal,
    o: {
      userId: string;
      email: string;
      eventId: string | null;
      language: Lang;
      accessUntil: Date | null;
      inviter: string;
      workspace: string;
      eventName: string | null;
    },
  ) {
    const t = newToken("lfi");
    const expiresAt = new Date(Math.max(now() + INVITE_MIN_MS, o.accessUntil?.getTime() ?? 0));
    await db.command({ tenantId: p.tenantId, actor: p.actor }, async (tx) => {
      // one live invite per member and event: a resend replaces the old link
      await tx.q(
        "update invite set revoked_at = now() where tenant_id = $1 and user_id = $2 and event_id is not distinct from $3 and revoked_at is null",
        [p.tenantId, o.userId, o.eventId],
      );
      await tx.q(
        "insert into invite (tenant_id, id, secret_hash, user_id, email, event_id, role, language, created_by, expires_at) select $1, $2, $3, $4, $5, $6, role, $7, $8, $9 from membership where tenant_id = $1 and user_id = $4",
        [p.tenantId, t.id, t.secretHash, o.userId, o.email, o.eventId, o.language, o.inviter, expiresAt],
      );
      await tx.audit("member.invited", "membership", o.userId, {
        invite: t.id,
        event: o.eventId,
        language: o.language,
      });
    });
    const link = `${d.publicOrigin}/i/${t.token}?l=${o.language}`;
    const msg = inviteMail(
      {
        inviter: o.inviter,
        workspace: o.workspace,
        event: o.eventName,
        link,
        ...stores,
        validUntil: isoDay(expiresAt.getTime(), o.language),
      },
      o.language,
    );
    const messageId = await sendMail(o.email, msg, "invite", p.tenantId);
    await db.command({ tenantId: p.tenantId, actor: p.actor }, (tx) =>
      tx.q("update invite set message_id = $3 where tenant_id = $1 and id = $2", [p.tenantId, t.id, messageId]),
    );
    if (d.dev) devLinks.set(o.email, link);
    return { inviteId: t.id, expiresAt: expiresAt.toISOString() };
  }

  app.post("/api/auth/invites", async (c) => {
    const p = h.need(c, "tenant.read");
    const b = await h.body(c, InviteBody);
    if (!mayInvite(p, b.role, b.eventId)) fail(403, "forbidden", { action: "member.manage" });
    const ev = await eventInfo(p.tenantId, b.eventId);
    if (b.eventId && !ev) fail(400, "unknown event");
    const tenant = (
      await db.read(p.tenantId, (q) =>
        q.query("select name, settings ->> 'language' as language from tenant where id = $1", [p.tenantId]),
      )
    ).rows[0];
    const used = await invitesToday(p.tenantId);
    const fresh = new Set(b.invitees.map((x) => lower(x.email))).size;
    if (used + fresh > invitesPerDay()) fail(429, "invite_budget", { usedToday: used, perDay: invitesPerDay() });
    const temporary = b.temporary ?? (EVENT_TEAM_ROLES.has(b.role) && !!ev);
    const accessUntil = temporary && ev ? accessEnd(ev.endMs) : null;
    const results: {
      email: string;
      userId?: string;
      status: "invited" | "failed" | "skipped";
      reason?: string;
      language: Lang;
    }[] = [];
    const seen = new Set<string>();
    for (const inv of b.invitees) {
      const email = lower(inv.email);
      if (seen.has(email)) continue;
      seen.add(email);
      const language: Lang = inv.language ?? pickLang(tenant?.language ?? "de");
      try {
        const r = await db.command(
          { tenantId: p.tenantId, actor: p.actor, requestId: c.get("requestId") },
          async (tx) => {
            const uid = (await tx.q("select * from ensure_user($1, $2, $3) as r(id)", [emailIssuer, email, email]))
              .rows[0].id as string;
            const prev = (
              await tx.q("select role, event_scopes from membership where tenant_id = $1 and user_id = $2 for update", [
                p.tenantId,
                uid,
              ])
            ).rows[0];
            // an invite never changes the role of an existing member (POST /api/members does) and never narrows scopes
            if (prev && !mayInvite(p, prev.role, b.eventId)) return { uid, skip: "member_role" };
            const scopes: string[] | null = prev
              ? prev.event_scopes === null || !b.eventId
                ? prev.event_scopes
                : [...new Set([...(prev.event_scopes as string[]), b.eventId])]
              : b.eventId
                ? [b.eventId]
                : null;
            await tx.q(
              `insert into membership (tenant_id, user_id, role, event_scopes, access_until) values ($1, $2, $3, $4, $5)
             on conflict (tenant_id, user_id) do update set event_scopes = excluded.event_scopes, updated_at = now(),
               access_until = case when membership.access_until is null then null when excluded.access_until is null then membership.access_until
                                   else greatest(membership.access_until, excluded.access_until) end`,
              [p.tenantId, uid, b.role, scopes, accessUntil],
            );
            await tx.audit("member.upserted", "membership", uid, {
              role: prev?.role ?? b.role,
              previousRole: prev?.role ?? null,
              eventScopes: scopes,
              accessUntil: accessUntil?.toISOString() ?? null,
              via: "invite",
            });
            return { uid, skip: null };
          },
        );
        if (r.skip) {
          results.push({ email, userId: r.uid, status: "skipped", reason: r.skip, language });
          continue;
        }
        const userId = r.uid;
        await issueInvite(p, {
          userId,
          email,
          eventId: b.eventId,
          language,
          accessUntil,
          inviter: p.label,
          workspace: tenant?.name ?? "",
          eventName: ev?.name ?? null,
        });
        results.push({ email, userId, status: "invited", language });
      } catch (e) {
        log("warn", "invite failed", { err: (e as Error).message });
        results.push({ email, status: "failed", reason: "mail_failed", language });
      }
    }
    return c.json({ results, accessUntil: accessUntil?.toISOString() ?? null }, 201);
  });

  app.post("/api/auth/invites/:userId/resend", async (c) => {
    const p = h.need(c, "tenant.read");
    const userId = c.req.param("userId");
    if (!/^[0-9a-f-]{36}$/i.test(userId)) fail(404, "not found");
    const b = await h.body(c, InviteResendBody);
    const m = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select m.role, m.access_until, u.email, u.issuer from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and m.user_id = $2",
          [p.tenantId, userId],
        ),
      )
    ).rows[0];
    if (!m || !m.email) fail(404, "not found");
    if (!mayInvite(p, m.role, b.eventId)) fail(403, "forbidden", { action: "member.manage" });
    if (m.issuer !== emailIssuer) fail(409, "this member signs in with the company login");
    // a few resends per member and day, and the workspace budget
    const sentToday = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select count(*)::int as n from invite where tenant_id = $1 and user_id = $2 and created_at > now() - interval '1 day'",
          [p.tenantId, userId],
        ),
      )
    ).rows[0].n as number;
    if (sentToday >= RESENDS_PER_DAY) fail(429, "resend_limit", { perDay: RESENDS_PER_DAY });
    if ((await invitesToday(p.tenantId)) >= invitesPerDay()) fail(429, "invite_budget", { perDay: invitesPerDay() });
    const last = (
      await db.read(p.tenantId, (q) =>
        q.query("select language from invite where tenant_id = $1 and user_id = $2 order by created_at desc limit 1", [
          p.tenantId,
          userId,
        ]),
      )
    ).rows[0];
    const ev = await eventInfo(p.tenantId, b.eventId);
    const tenant = (await db.read(p.tenantId, (q) => q.query("select name from tenant where id = $1", [p.tenantId])))
      .rows[0];
    const r = await issueInvite(p, {
      userId,
      email: m.email,
      eventId: b.eventId,
      language: b.language ?? pickLang(last?.language),
      accessUntil: m.access_until ? new Date(m.access_until) : null,
      inviter: p.label,
      workspace: tenant?.name ?? "",
      eventName: ev?.name ?? null,
    });
    return c.json({ resent: true, expiresAt: r.expiresAt });
  });

  // @relation(US-121-AC3, scope=range_start)
  // ---------------------------------------------------------------- readiness (no lead counts)
  app.get("/api/auth/readiness", async (c) => {
    const p = h.need(c, "member.read");
    const eventId = c.req.query("event") ?? null;
    if (eventId && !/^[0-9a-f-]{36}$/i.test(eventId)) fail(400, "event id");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        `select m.user_id, u.email, u.display_name, u.issuer, m.role, m.event_scopes, m.access_until, m.pending_since,
                (select max(d.pending_reported_at) from device d where d.tenant_id = m.tenant_id and d.principal = 'user:' || m.user_id and d.wipe_requested_at is null) as reported_at,
                (select max(i.created_at) from invite i where i.tenant_id = m.tenant_id and i.user_id = m.user_id) as invited_at,
                (select max(i.last_used_at) from invite i where i.tenant_id = m.tenant_id and i.user_id = m.user_id) as invite_used_at,
                (select max(d.first_seen) from device d where d.tenant_id = m.tenant_id and d.principal = 'user:' || m.user_id and d.wipe_requested_at is null) as signed_in_at,
                (select max(d.last_seen) from device d where d.tenant_id = m.tenant_id and d.principal = 'user:' || m.user_id and d.wipe_requested_at is null) as last_sync,
                (select coalesce(sum(d.pending_count), 0) from device d where d.tenant_id = m.tenant_id and d.principal = 'user:' || m.user_id and d.wipe_requested_at is null) as pending
         from membership m join app_user u on u.id = m.user_id
         where m.tenant_id = $1 and ($2::uuid is null or m.event_scopes is null or $2 = any(m.event_scopes) or m.role in ('owner', 'admin'))
         order by coalesce(u.display_name, u.email)`,
        [p.tenantId, eventId],
      ),
    );
    // @relation(US-125, scope=range_start)
    // The members' photos (signed short-lived URLs) for the console's member list
    const photos = await db.read(p.tenantId, (q) =>
      photoRefs(
        q,
        d.hashSecret,
        p.tenantId,
        r.rows.map((x) => x.user_id),
      ),
    );
    // @relation(US-125, scope=range_end)
    return c.json(
      r.rows.map((x) => ({
        userId: x.user_id,
        email: x.email,
        name: x.display_name,
        role: x.role,
        eventScopes: x.event_scopes,
        accessUntil: x.access_until,
        joinedByQr: x.issuer === JOIN_ISSUER,
        invitedAt: x.invited_at,
        signedInAt: x.signed_in_at ?? x.invite_used_at,
        lastSync: x.last_sync,
        pending: Number(x.pending),
        pendingReportedAt: x.reported_at,
        pendingApproval: x.pending_since !== null,
        photo: photos.get(x.user_id) ?? null,
      })),
    );
  });
  // @relation(US-121-AC3, scope=range_end)

  // @relation(US-121-AC2, scope=range_start)
  // ---------------------------------------------------------------- join QR
  app.post("/api/auth/join-codes", async (c) => {
    const p = h.need(c, "tenant.read");
    const b = await h.body(c, JoinCodeBody);
    if (!mayInvite(p, "booth_staff", b.eventId)) fail(403, "forbidden", { action: "member.manage" });
    const ev = await eventInfo(p.tenantId, b.eventId);
    if (!ev) fail(404, "not found");
    const t = newToken("lfj");
    const out = await db.command(
      { tenantId: p.tenantId, actor: p.actor, requestId: c.get("requestId") },
      async (tx) => {
        // short-lived (default 30 min, the briefing), never past the end of today in the event's time zone
        const until = (
          await tx.q(
            "select least(now() + make_interval(mins => $2), (date_trunc('day', now() at time zone $1) + interval '1 day') at time zone $1) as t",
            [ev!.timeZone, b.minutes ?? JOIN_MINUTES],
          )
        ).rows[0].t as Date;
        await tx.q(
          "update join_code set revoked_at = now() where tenant_id = $1 and event_id = $2 and revoked_at is null",
          [p.tenantId, b.eventId],
        );
        await tx.q(
          "insert into join_code (tenant_id, id, secret_hash, event_id, valid_until, created_by, max_uses) values ($1, $2, $3, $4, $5, $6, $7)",
          [p.tenantId, t.id, t.secretHash, b.eventId, until, p.ref, b.maxUses ?? JOIN_MAX_USES],
        );
        await tx.audit("join_code.created", "event", b.eventId, {
          joinCode: t.id,
          validUntil: new Date(until).toISOString(),
        });
        return { validUntil: new Date(until).toISOString() };
      },
    );
    const url = `${d.publicOrigin}/j/${t.token}`;
    // The briefing projector shows it full screen: error correction M, quiet zone 2
    const svg = await QRCode.toString(url, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
    return c.json({ id: t.id, url, svg, validUntil: out.validUntil, event: { id: ev!.id, name: ev!.name } }, 201);
  });
  // @relation(US-121-AC2, scope=range_end)

  app.post("/api/auth/join-codes/revoke", async (c) => {
    const p = h.need(c, "tenant.read");
    const b = await h.body(c, JoinCodeRevokeBody);
    if (!mayInvite(p, "booth_staff", b.eventId)) fail(403, "forbidden", { action: "member.manage" });
    const n = await db.command({ tenantId: p.tenantId, actor: p.actor }, async (tx) => {
      const r = await tx.q(
        "update join_code set revoked_at = now() where tenant_id = $1 and event_id = $2 and revoked_at is null",
        [p.tenantId, b.eventId],
      );
      // stopping the QR ends the joins nobody approved yet (their phones send what they captured, then sign out)
      const gone = await tx.q(
        "delete from membership m using join_code j where m.tenant_id = $1 and m.pending_since is not null and j.tenant_id = m.tenant_id and j.id = m.join_code_id and j.event_id = $2 returning m.user_id",
        [p.tenantId, b.eventId],
      );
      await tx.audit("join_code.revoked", "event", b.eventId, { n: r.rowCount, pendingEnded: gone.rowCount });
      return r.rowCount ?? 0;
    });
    return c.json({ revoked: n });
  });

  // ---------------------------------------------------------------- approve a pending join (one tap, console or phone)
  app.post("/api/auth/members/:userId/approve", async (c) => {
    const p = h.need(c, "tenant.read");
    const userId = c.req.param("userId");
    if (!/^[0-9a-f-]{36}$/i.test(userId)) fail(404, "not found");
    const out = await db.command(h.ctxOf(c, p), async (tx) => {
      const m = (
        await tx.q(
          "select event_scopes, pending_since from membership where tenant_id = $1 and user_id = $2 for update",
          [p.tenantId, userId],
        )
      ).rows[0];
      if (!m) return "missing" as const;
      if (!mayInvite(p, "booth_staff", (m.event_scopes as string[] | null)?.[0] ?? null)) return "forbidden" as const;
      if (m.pending_since === null) return "ok" as const;
      await tx.q(
        "update membership set pending_since = null, updated_at = now() where tenant_id = $1 and user_id = $2",
        [p.tenantId, userId],
      );
      await tx.audit("member.approved", "membership", userId, { by: p.ref });
      return "ok" as const;
    });
    if (out === "missing") fail(404, "not found");
    if (out === "forbidden") fail(403, "forbidden", { action: "member.manage" });
    return c.json({ userId, approved: true });
  });

  // ---------------------------------------------------------------- an owner resets a member's second factor (audited)
  app.post("/api/auth/members/:userId/mfa-reset", async (c) => {
    const p = h.need(c, "member.manage_owner");
    const userId = c.req.param("userId");
    if (!/^[0-9a-f-]{36}$/i.test(userId)) fail(404, "not found");
    if (p.actor.id === userId) fail(409, "you cannot reset your own second factor");
    const u = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select u.issuer, u.subject from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and m.user_id = $2",
          [p.tenantId, userId],
        ),
      )
    ).rows[0];
    if (!u) fail(404, "not found");
    const done = (
      await db.unscoped(
        "select * from auth_mfa_reset($1, $2) as r(ok)",
        [u.issuer, u.subject],
        `mfa:${u.issuer}:${u.subject}`,
      )
    ).rows[0].ok;
    await db.command(h.ctxOf(c, p), (tx) =>
      tx.audit("member.mfa_reset", "membership", userId, { by: p.ref, hadFactor: done }),
    );
    return c.json({ userId, reset: done });
  });

  // ---------------------------------------------------------------- what a token would do, before anything happens
  app.post("/api/auth/preview", async (c) => {
    throttle(c, "preview");
    const b = await h.body(c, z.object({ token: z.string().max(200) }).strict());
    const kind = b.token.slice(0, 3);
    const none = () => fail(410, "token_invalid");
    if (kind === "lfi") {
      const k = parseToken("lfi", b.token);
      const tenantId = k
        ? ((
            await db.unscoped(
              "select * from auth_invite_tenant($1, $2) as r(t)",
              [k.id, k.secretHash],
              `invite:${k.id}`,
            )
          ).rows[0]?.t as string | null)
        : null;
      if (!k || !tenantId) return none();
      const inv = (
        await db.read(tenantId, (q) =>
          q.query(
            "select i.email, i.event_id, i.revoked_at, i.expires_at, t.name as workspace from invite i join tenant t on t.id = i.tenant_id where i.tenant_id = $1 and i.id = $2",
            [tenantId, k.id],
          ),
        )
      ).rows[0];
      if (!inv || inv.revoked_at) return none();
      const ev = await eventInfo(tenantId, inv.event_id);
      return c.json({
        kind: "invite",
        account: inv.email,
        workspace: inv.workspace,
        event: ev?.name ?? null,
        expired: Date.parse(inv.expires_at) <= now(),
      });
    }
    if (kind === "lfj") {
      const k = parseToken("lfj", b.token);
      const tenantId = k
        ? ((await db.unscoped("select * from auth_join_tenant($1, $2) as r(t)", [k.id, k.secretHash], `join:${k.id}`))
            .rows[0]?.t as string | null)
        : null;
      if (!k || !tenantId) return none();
      const j = (
        await db.read(tenantId, (q) =>
          q.query(
            "select j.event_id, j.revoked_at, j.valid_until, t.name as workspace from join_code j join tenant t on t.id = j.tenant_id where j.tenant_id = $1 and j.id = $2",
            [tenantId, k.id],
          ),
        )
      ).rows[0];
      if (!j) return none();
      const ev = await eventInfo(tenantId, j.event_id);
      return c.json({
        kind: "join",
        account: null,
        workspace: j.workspace,
        event: ev?.name ?? null,
        expired: !!j.revoked_at || Date.parse(j.valid_until) <= now(),
      });
    }
    if (kind === "lfl") {
      const k = parseToken("lfl", b.token);
      const r = k
        ? (await db.unscoped("select * from auth_link_peek($1, $2)", [k.id, k.secretHash], `link:${k.id}`)).rows[0]
        : null;
      if (!r) return none();
      return c.json({ kind: "link", account: r.email, workspace: null, event: null, expired: r.outcome !== "ok" });
    }
    return none();
  });

  async function workspaceNames(ms: Membership[]) {
    const out: { tenantId: string; name: string | null }[] = [];
    for (const m of ms.slice(0, 20))
      out.push({
        tenantId: m.tenantId,
        name:
          ((await db.read(m.tenantId, (q) => q.query("select name from tenant where id = $1", [m.tenantId]))).rows[0]
            ?.name as string) ?? null,
      });
    return out;
  }
  async function invitesToday(tenantId: string): Promise<number> {
    return (
      await db.read(tenantId, (q) =>
        q.query(
          "select count(*)::int as n from invite where tenant_id = $1 and created_at > now() - interval '1 day'",
          [tenantId],
        ),
      )
    ).rows[0].n as number;
  }
  /** access of temporary staff ends 2 days after the event's last day (event time zone); no end date: 14 + 2 days */
  function accessEnd(endMs: number | null): Date {
    return new Date((endMs ?? now() + INVITE_MIN_MS) + EVENT_GRACE_MS);
  }

  // ---------------------------------------------------------------- Android App Links (verified https sign-in links)
  app.get("/.well-known/assetlinks.json", (c) => {
    const fps = (process.env.ANDROID_CERT_SHA256 ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter((x) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/i.test(x));
    c.header("cache-control", "max-age=3600");
    return c.json(
      fps.length
        ? [
            {
              relation: ["delegate_permission/common.handle_all_urls"],
              target: {
                namespace: "android_app",
                package_name: process.env.ANDROID_PACKAGE ?? "app.leadfair.capture",
                sha256_cert_fingerprints: fps,
              },
            },
          ]
        : [],
    );
  });

  // ---------------------------------------------------------------- landing pages
  const page = (scheme: string) => (c: Ctx) => {
    const tok = c.req.param("token") ?? "";
    if (!/^lf[ijl]_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/.test(tok)) return c.text("not found", 404);
    c.header("referrer-policy", "no-referrer");
    c.header("cache-control", "no-store");
    c.header("x-frame-options", "DENY");
    c.header(
      "content-security-policy",
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    // The invite's language (?l=) before the browser's
    const l = c.req.query("l");
    return c.html(
      landingPage(
        `leadfair://login?${scheme}=${tok}`,
        stores,
        l === "de" || l === "en" ? l : pickLang(c.req.header("accept-language")),
      ),
    );
  };
  app.get("/i/:token", page("invite"));
  app.get("/j/:token", page("join"));
  app.get("/l/:token", page("link"));

  // ---------------------------------------------------------------- dev only: the last link mailed to an address (E2E)
  if (d.dev && process.env.NODE_ENV !== "production") {
    app.get("/api/dev/last-link", (c) => {
      const l = devLinks.get(lower(c.req.query("email") ?? ""));
      return l ? c.json({ link: l }) : c.json({ error: "none" }, 404);
    });
  }
}

/** the end of an event's last day as epoch ms, in the event's time zone (SQL expression on `event`) */
const END_MS =
  "case when ends_on is null then null else extract(epoch from ((ends_on + 1)::timestamp at time zone time_zone)) * 1000 end";
export const INVITE_PER_REQUEST = 50;
export const RESENDS_PER_DAY = 3;
const invitesPerDay = () => Number(process.env.AUTH_INVITES_PER_DAY ?? 100) || 100;
export const JOIN_MINUTES = 30;
export const JOIN_MAX_USES = 50;

/** rate-limit key of a client address: IPv4 as is, IPv6 per /64 */
export function addressKey(ip: string | null | undefined): string {
  if (!ip) return "unknown";
  const v = ip.replace(/^::ffff:/, "");
  if (!v.includes(":")) return v;
  const full = v.includes("::")
    ? (() => {
        const [a, b] = v.split("::");
        const l = a ? a.split(":") : [];
        const r = b ? b.split(":") : [];
        return [...l, ...Array(8 - l.length - r.length).fill("0"), ...r];
      })()
    : v.split(":");
  return (
    full
      .slice(0, 4)
      .map((x) => x.toLowerCase().replace(/^0+(?=.)/, ""))
      .join(":") + "::/64"
  );
}

/** recovery codes xxxx-xxxx-xxxx (base32-ish, no look-alikes) */
export function recoveryCodes(n = 8): string[] {
  const A = "abcdefghjkmnpqrstuvwxyz23456789";
  return Array.from({ length: n }, () =>
    Array.from({ length: 3 }, () => Array.from(randomBytes(4), (x) => A[x % A.length]).join("")).join("-"),
  );
}
export const hashRecovery = (code: string) => createHash("sha256").update(code.trim().toLowerCase()).digest("hex");

/** dev/E2E seam: last link per address (only read by /api/dev/last-link, which exists in dev mode only) */
const devLinks = new Map<string, string>();

/** roles that must hold MFA, re-exported for the console page */
export const mfaRoles = (r: Role) => MFA_REQUIRED.has(r);

// Request bodies, named so the public API (/v1) validates and documents the same schema
/** POST /api/auth/link */
export const SignInLinkBody = z
  .object({
    email: EmailAddress(),
    language: z.enum(["de", "en"]).optional(),
    purpose: z.enum(["console", "app"]).default("console"),
  })
  .strict();
/** POST /api/auth/sign-out */
export const SignOutBody = z.object({ keepForUpload: z.boolean().default(false) }).strict();
/** POST /api/auth/invites */
export const InviteBody = z
  .object({
    // at most INVITE_PER_REQUEST per request and INVITES_PER_DAY per workspace
    invitees: z
      .array(z.object({ email: EmailAddress(), language: z.enum(["de", "en"]).optional() }).strict())
      .min(1)
      .max(INVITE_PER_REQUEST),
    role: z.enum(INVITE_ROLES).default("booth_staff"),
    eventId: z.uuid().nullable().default(null),
    // @relation(US-123, scope=range_start)
    /** Temporary access; default for booth roles on an event: event end + 2 days */
    temporary: z.boolean().optional(),
    // @relation(US-123, scope=range_end)
  })
  .strict();
/** POST /api/auth/invites/:userId/resend */
export const InviteResendBody = z
  .object({ eventId: z.uuid().nullable().default(null), language: z.enum(["de", "en"]).optional() })
  .strict();
/** POST /api/auth/join-codes */
export const JoinCodeBody = z
  .object({
    eventId: z.uuid(),
    maxUses: z.number().int().min(1).max(500).optional(),
    minutes: z
      .number()
      .int()
      .min(5)
      .max(24 * 60)
      .optional(),
  })
  .strict();
/** POST /api/auth/join-codes/revoke */
export const JoinCodeRevokeBody = z.object({ eventId: z.uuid() }).strict();
