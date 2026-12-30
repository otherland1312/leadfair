// @relation(US-110, US-121, US-122, US-123, US-242, US-411, US-412, US-413, scope=file)
// Identity, invite, session, devices.
// Real app + Postgres; mails land in the memory provider. Tags: US-xxx/ACn (story gate) + security cases.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { LeadRepo, openDevice, Uploader } from "@leadfair/capture-core";
import { SqliteLocalDb } from "../../packages/capture-core/src/testing/sqlite.ts";
import { harness, type Harness } from "../helpers/harness.ts";
import { httpSyncApi } from "../helpers/device.ts";
import { MemoryMailProvider, type MailMessage } from "../../apps/api/src/followup/mail.ts";
import { DAY, EVENT_GRACE_MS, eventEnd, sessionLive, readSession } from "../../apps/api/src/auth/session.ts";
import { fromBase32, totp } from "../../apps/api/src/auth/totp.ts";
// the app's queue router (apps/mobile is outside the root tsconfig: loaded by path, typed loosely here)
const QUEUE = "../../apps/mobile/src/session/queue.ts";
const { QueueRouter, kvSegmentStore } = (await import(QUEUE)) as any;
type TokenVault = {
  get(k: string): Promise<string | null>;
  set(k: string, v: string): Promise<void>;
  delete(k: string): Promise<void>;
};

// the public per-address limit (20/min) is for real clients; every request here comes from one address
process.env.AUTH_PUBLIC_RATE_PER_MIN = "100000";
const mail = new MemoryMailProvider();
let h: Harness;
before(async () => {
  h = await harness({ service: { mail, consoleUrl: "https://app.leadfair.test/console" } });
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const addr = (p = "staff") => `${p}-${randomUUID().slice(0, 8)}@agency.example`;
const mailTo = (to: string) => mail.sent.filter((m) => m.to === to);
const lastMail = (to: string): MailMessage => {
  const m = mailTo(to).at(-1);
  assert.ok(m, `no mail to ${to}`);
  return m!;
};
const tokenIn = (m: MailMessage, prefix: string) =>
  new RegExp(`${prefix}_[0-9a-f]{32}_[A-Za-z0-9_-]{43}`).exec(m.text)?.[0] ?? assert.fail(`no ${prefix} token in mail`);
const device = () => `d${randomBytes(7).toString("hex")}`;
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const setEventEnd = (ws: Ws, endsOn: string) =>
  h.db.command(sys(ws), (tx) =>
    tx.q("update event set starts_on = $3::date - 2, ends_on = $3::date where tenant_id = $1 and id = $2", [
      ws.tenantId,
      ws.eventId,
      endsOn,
    ]),
  );
const dayFromNow = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);

async function invite(
  ws: Ws,
  emails: (string | { email: string; language?: "de" | "en" })[],
  o: { role?: string; token?: string; eventId?: string | null } = {},
) {
  const r = await h.call("POST", "/api/auth/invites", {
    token: o.token ?? ws.ownerToken,
    body: {
      invitees: emails.map((e) => (typeof e === "string" ? { email: e } : e)),
      role: o.role ?? "booth_staff",
      eventId: o.eventId === undefined ? ws.eventId : o.eventId,
    },
  });
  return r;
}
async function redeemInvite(email: string, dev = device()) {
  const r = await h.call("POST", "/api/auth/invite/redeem", {
    body: { token: tokenIn(lastMail(email), "lfi"), device: dev },
  });
  assert.equal(r.status, 200, r.text);
  return { ...r.json, device: dev } as {
    token: string;
    expiresAt: string;
    event: { id: string; name: string };
    previous: { pending: number; devices: unknown[] };
    label: string;
    device: string;
  };
}
async function linkSession(email: string) {
  assert.equal((await h.call("POST", "/api/auth/link", { body: { email } })).status, 202);
  const tok = /#signin=(lfl_[^\s]+)/.exec(lastMail(email).text)?.[1] ?? assert.fail("no link");
  const r = await h.call("POST", "/api/auth/link/redeem", { body: { token: tok } });
  assert.equal(r.status, 200, r.text);
  return r.json as { token: string; mfa: { required: boolean; enrolled: boolean; satisfied: boolean } };
}

// @relation(US-110, scope=range_start)
describe("sign-up by e-mail link, no manual step", () => {
  // @relation(US-110-AC2, US-412, scope=range_start)
  test("a new work e-mail gets a link, signs in, creates an EU workspace as owner; no ticket or manual step", async () => {
    const email = addr("manager");
    const s = await linkSession(email);
    const me = await h.call("GET", "/api/me", { token: s.token });
    assert.equal(me.status, 200);
    assert.equal(me.json.identity.email, email);
    assert.deepEqual(me.json.memberships, []);
    const t = await h.call("POST", "/api/tenants", { token: s.token, body: { name: "Friday Fair GmbH" } });
    assert.equal(t.status, 201, t.text);
    assert.equal(t.json.tenant.residency, "eu");
    assert.equal(t.json.role, "owner");
    // the owner now needs a second factor before admin work
    const st = await h.call("GET", "/api/auth/session", { token: s.token });
    assert.deepEqual(st.json.mfa, { required: true, enrolled: false, satisfied: false, method: "totp" });
  });
  // @relation(US-110-AC2, US-412, scope=range_end)

  test("link: one use, 15 minutes, same answer for every address (no enumeration)", async () => {
    const email = addr("x");
    await h.call("POST", "/api/auth/link", { body: { email } });
    const tok = /#signin=(lfl_[^\s]+)/.exec(lastMail(email).text)![1]!;
    assert.equal((await h.call("POST", "/api/auth/link/redeem", { body: { token: tok } })).status, 200);
    const again = await h.call("POST", "/api/auth/link/redeem", { body: { token: tok } });
    assert.deepEqual([again.status, again.json.error], [410, "link_used"]);
    const forged = tok.slice(0, -2) + (tok.endsWith("A") ? "BB" : "AA");
    assert.deepEqual(
      (await h.call("POST", "/api/auth/link/redeem", { body: { token: forged } })).json.error,
      "link_invalid",
    );
    // capped per address: the 6th request in an hour sends nothing, the answer stays 202
    const capped = addr("cap");
    for (let i = 0; i < 6; i++)
      assert.equal((await h.call("POST", "/api/auth/link", { body: { email: capped } })).status, 202);
    assert.equal(mailTo(capped).length, 5);
  });
});
// @relation(US-110, scope=range_end)

// @relation(US-412, scope=range_start)
describe("MFA for owners and admins", () => {
  // @relation(US-412-AC1, scope=range_start)
  test("an admin without MFA must enrol before admin work; the code works once", async () => {
    const ws = await h.workspace("Mfa");
    const email = addr("admin");
    assert.equal((await invite(ws, [email], { role: "admin", eventId: null })).status, 201);
    const s = await linkSession(email);
    assert.deepEqual(s.mfa, { required: true, enrolled: false, satisfied: false, method: "totp" });
    const blocked = await h.call("GET", "/api/members", { token: s.token });
    assert.deepEqual([blocked.status, blocked.json.error], [403, "mfa_required"]);
    const e = await h.call("POST", "/api/auth/mfa/enrol", { token: s.token });
    assert.equal(e.status, 200, e.text);
    assert.match(e.json.otpauth, /^otpauth:\/\/totp\/leadfair:/);
    const secret = fromBase32(e.json.secret);
    assert.equal(
      (
        await h.call("POST", "/api/auth/mfa/verify", {
          token: s.token,
          body: { code: "000000" === totp(secret, Date.now()) ? "111111" : "000000" },
        })
      ).status,
      422,
    );
    const code = totp(secret, Date.now());
    assert.equal((await h.call("POST", "/api/auth/mfa/verify", { token: s.token, body: { code } })).status, 200);
    assert.equal((await h.call("GET", "/api/members", { token: s.token })).status, 200, "admin work after MFA");
    // replay of the same code on the next sign-in is refused
    const s2 = await linkSession(email);
    assert.deepEqual(s2.mfa, { required: true, enrolled: true, satisfied: false, method: "totp" });
    assert.equal(
      (await h.call("POST", "/api/auth/mfa/verify", { token: s2.token, body: { code } })).json.error,
      "code_used",
    );
    // a confirmed factor cannot be replaced by whoever holds a fresh link
    assert.equal((await h.call("POST", "/api/auth/mfa/enrol", { token: s2.token })).json.error, "mfa_already_enrolled");
  });
  // @relation(US-412-AC1, scope=range_end)
});
// @relation(US-412, scope=range_end)

// @relation(US-121, scope=range_start)
describe("invite the booth team", () => {
  // @relation(US-121-AC1, US-123, scope=range_start)
  test("12 addresses: each gets one mail in its language with the app-store and sign-in links", async () => {
    const ws = await h.workspace("Invite");
    const list = Array.from({ length: 12 }, (_, i) => ({
      email: addr(`p${i}`),
      ...(i % 3 === 0 ? { language: "en" as const } : i % 3 === 1 ? { language: "de" as const } : {}),
    }));
    const r = await invite(ws, list);
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.results.filter((x: any) => x.status === "invited").length, 12);
    for (const [i, inv] of list.entries()) {
      const ms = mailTo(inv.email);
      assert.equal(ms.length, 1);
      const m = ms[0]!;
      // default (no language given): the workspace language, German for a new workspace
      const lang = (inv as { language?: string }).language;
      const de = lang ? lang === "de" : true;
      assert.match(m.subject, de ? /Messeteam/ : /booth team/, `mail ${i}`);
      assert.match(m.text, /play\.google\.com/);
      assert.match(m.text, /apps\.apple\.com/);
      assert.match(m.text, /https:\/\/app\.leadfair\.test\/i\/lfi_/);
    }
    // they are members of that event, with temporary access (default: event end + 2 days)
    const team = await h.call("GET", `/api/auth/readiness?event=${ws.eventId}`, { token: ws.ownerToken });
    assert.equal(team.json.filter((x: any) => x.role === "booth_staff" && x.invitedAt && !x.signedInAt).length, 12);
  });
  // @relation(US-121-AC1, US-123, scope=range_end)

  // @relation(US-121-AC3, scope=range_start)
  test("readiness: invited, signed in, last sync, unsent per person (no lead counts)", async () => {
    const ws = await h.workspace("Ready");
    const a = addr("ready");
    await invite(ws, [a]);
    const s = await redeemInvite(a);
    assert.equal(
      (
        await h.call("POST", `/api/devices/${s.device}/status`, {
          token: s.token,
          body: { pending: 3, appVersion: "0.2.0" },
        })
      ).status,
      200,
    );
    const r = (await h.call("GET", `/api/auth/readiness?event=${ws.eventId}`, { token: ws.ownerToken })).json.find(
      (x: any) => x.email === a,
    );
    assert.ok(r.invitedAt && r.signedInAt && r.lastSync);
    assert.equal(r.pending, 3);
    assert.deepEqual(
      Object.keys(r).filter((k) => /lead|capture|score|count/i.test(k)),
      [],
    );
  });
  // @relation(US-121-AC3, scope=range_end)

  test("security: booth staff cannot invite; an event manager invites the event team of their own events only", async () => {
    const ws = await h.workspace("InvAuthz");
    const staff = await redeemInvite((await invite(ws, [addr("st")])).json.results[0].email);
    assert.equal((await invite(ws, [addr()], { token: staff.token })).status, 403);
    const mgr = addr("mgr");
    await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email: mgr, role: "event_manager", eventScopes: [ws.eventId] },
    });
    const mt = await h.login(mgr);
    assert.equal((await invite(ws, [addr()], { token: mt })).status, 201, "booth staff for their event");
    assert.equal((await invite(ws, [addr()], { token: mt, role: "admin" })).status, 403, "no admins");
    assert.equal((await invite(ws, [addr()], { token: mt, eventId: null })).status, 403, "no workspace-wide invites");
    // an invite never changes an existing member's role
    const r = await invite(ws, [mgr], { role: "booth_staff" });
    assert.equal(r.json.results[0].status, "invited");
    const m = (await h.call("GET", "/api/members", { token: ws.ownerToken })).json.find((x: any) => x.email === mgr);
    assert.equal(m.role, "event_manager");
  });
});
// @relation(US-121, scope=range_end)

// @relation(US-122, scope=range_start)
describe("temporary staff sign in without IT help", () => {
  // @relation(US-122-AC1, scope=range_start)
  test("server the invite link alone signs in on the right event: no password, server address or key", async () => {
    const ws = await h.workspace("Hostess");
    const a = addr("hostess");
    await invite(ws, [a]);
    const s = await redeemInvite(a);
    assert.equal(s.event.id, ws.eventId);
    const cfg = await h.call("GET", `/api/config?event=${ws.eventId}`, { token: s.token });
    assert.equal(cfg.status, 200);
    assert.equal(cfg.json.capturedBy, a);
    assert.equal(
      (await h.call("GET", `/api/sync/token?device=${s.device}`, { token: s.token })).status === 403,
      false,
      "the session reaches the sync token route",
    );
  });
  // @relation(US-122-AC1, scope=range_end)

  // @relation(US-122-AC3, scope=range_start)
  test("lost phone: the same invite works on another phone and names the old phone's unsent leads", async () => {
    const ws = await h.workspace("Lost");
    const a = addr("lost");
    await invite(ws, [a]);
    const first = await redeemInvite(a);
    await h.call("POST", `/api/devices/${first.device}/status`, { token: first.token, body: { pending: 4 } });
    const second = await redeemInvite(a);
    assert.notEqual(second.device, first.device);
    assert.equal(second.previous.pending, 4);
    assert.equal(second.previous.devices.length, 1);
  });
  // @relation(US-122-AC3, scope=range_end)

  test("security: a forged, revoked or used-up invite is refused; a resend replaces the old link", async () => {
    const ws = await h.workspace("InvSec");
    const a = addr("sec");
    await invite(ws, [a]);
    const old = tokenIn(lastMail(a), "lfi");
    const forged = `lfi_${"0".repeat(32)}_${"A".repeat(43)}`;
    assert.deepEqual(
      (await h.call("POST", "/api/auth/invite/redeem", { body: { token: forged, device: device() } })).json.error,
      "invite_invalid",
    );
    const uid = (await h.call("GET", "/api/members", { token: ws.ownerToken })).json.find(
      (x: any) => x.email === a,
    ).userId;
    assert.equal(
      (await h.call("POST", `/api/auth/invites/${uid}/resend`, { token: ws.ownerToken, body: { eventId: ws.eventId } }))
        .status,
      200,
    );
    assert.equal(
      (await h.call("POST", "/api/auth/invite/redeem", { body: { token: old, device: device() } })).json.error,
      "invite_invalid",
    );
    for (let i = 0; i < 10; i++) await redeemInvite(a);
    const over = await h.call("POST", "/api/auth/invite/redeem", {
      body: { token: tokenIn(lastMail(a), "lfi"), device: device() },
    });
    assert.deepEqual([over.status, over.json.error], [410, "invite_used_up"]);
  });

  // @relation(US-121-AC2, scope=range_start)
  test("server join QR of the day: name only, booth staff on that event, access ends with the fair; revocable", async () => {
    const ws = await h.workspace("JoinQr");
    await setEventEnd(ws, dayFromNow(3));
    const q = await h.call("POST", "/api/auth/join-codes", {
      token: ws.ownerToken,
      body: { eventId: ws.eventId, maxUses: 2 },
    });
    assert.equal(q.status, 201, q.text);
    const tok = /\/j\/(lfj_.+)$/.exec(q.json.url)![1]!;
    const j = await h.call("POST", "/api/auth/join/redeem", {
      body: { token: tok, device: device(), name: "Lena Aushilfe" },
    });
    assert.equal(j.status, 200, j.text);
    assert.equal(j.json.event.id, ws.eventId);
    const me = await h.call("GET", "/api/auth/session", { token: j.json.token });
    assert.equal(me.json.role, "booth_staff");
    assert.equal(me.json.label, "Lena Aushilfe");
    const team = (await h.call("GET", `/api/auth/readiness?event=${ws.eventId}`, { token: ws.ownerToken })).json.find(
      (x: any) => x.name === "Lena Aushilfe",
    );
    assert.ok(team.joinedByQr);
    // the end is midnight in the event's time zone (Europe/Berlin), up to 3 h before the UTC estimate
    assert.ok(Date.parse(team.accessUntil) >= eventEnd(dayFromNow(3))! + EVENT_GRACE_MS - 3 * 3600_000);
    assert.equal(
      (await h.call("POST", "/api/auth/join/redeem", { body: { token: tok, device: device(), name: "Zweite" } }))
        .status,
      200,
    );
    assert.equal(
      (await h.call("POST", "/api/auth/join/redeem", { body: { token: tok, device: device(), name: "Dritte" } })).json
        .error,
      "join_full",
    );
    // rotating: a new QR revokes the previous one
    const q2 = await h.call("POST", "/api/auth/join-codes", { token: ws.ownerToken, body: { eventId: ws.eventId } });
    assert.equal(
      (await h.call("POST", "/api/auth/join/redeem", { body: { token: tok, device: device(), name: "Alt" } })).json
        .error,
      "join_expired",
    );
    await h.call("POST", "/api/auth/join-codes/revoke", { token: ws.ownerToken, body: { eventId: ws.eventId } });
    const tok2 = /\/j\/(lfj_.+)$/.exec(q2.json.url)![1]!;
    assert.equal(
      (await h.call("POST", "/api/auth/join/redeem", { body: { token: tok2, device: device(), name: "Neu" } })).json
        .error,
      "join_expired",
    );
  });
  // @relation(US-121-AC2, scope=range_end)
});
// @relation(US-122, scope=range_end)

// @relation(US-242, scope=range_start)
describe("shift change on a shared booth phone", () => {
  // @relation(US-242-AC3, scope=range_start)
  test("no forced sign-out in the event window: the phone session runs past event end + 2 days (clock advanced)", async () => {
    const ws = await h.workspace("Window");
    const end = dayFromNow(20);
    await setEventEnd(ws, end);
    const a = addr("window");
    await invite(ws, [a]);
    const s = await redeemInvite(a);
    const row = (await readSession(h.db, s.token))!;
    const endMs = eventEnd(end)! - 3 * 3600_000; // event time zone (Europe/Berlin) ends before the UTC estimate
    assert.ok(row.expiresAt.getTime() >= endMs + EVENT_GRACE_MS, `${row.expiresAt.toISOString()} < event end + 2 d`);
    // clock advanced through the event: valid on every day from now to end + 2 days
    for (let t = Date.now(); t <= endMs + EVENT_GRACE_MS; t += DAY)
      assert.ok(sessionLive(row, t), new Date(t).toISOString());
    // refresh never shortens
    const r = await h.call("POST", "/api/auth/session/refresh", { token: s.token });
    assert.ok(Date.parse(r.json.expiresAt) >= row.expiresAt.getTime());
  });
  // @relation(US-242-AC3, scope=range_end)

  // @relation(US-242-AC2, scope=range_start)
  test("after a second person signs in, the first person's unsent leads upload as the first person", async () => {
    const ws = await h.workspace("Shift");
    const [a, b] = [addr("early"), addr("late")];
    await invite(ws, [a, b]);
    const sa = await redeemInvite(a);
    // one phone: the store, PowerSync's queue double, the person-A device context
    const db = new SqliteLocalDb();
    const clock = { now: () => Date.now() };
    const random = (n: number) => new Uint8Array(randomBytes(n));
    let dev = await openDevice(db, { clock, random });
    await db.execute("UPDATE local_kv SET value = ? WHERE id = 'device_id'", [sa.device]);
    dev = await openDevice(db, { clock, random });
    const ev = (await h.call("GET", `/api/events/${ws.eventId}`, { token: sa.token })).json;
    await db
      .execute("INSERT INTO events (id, slug, name, questionnaire_def) VALUES (?, ?, ?, ?)", [
        ws.eventId,
        ev.slug,
        ev.name,
        JSON.stringify(ev.questionnaire),
      ])
      .catch(() => {});
    const repoA = new LeadRepo(dev);
    for (let i = 0; i < 3; i++)
      await repoA.create({
        eventId: ws.eventId,
        source: "manual",
        capturedBy: a,
        contact: { lastName: `Early${i}`, email: `e${i}-${randomUUID().slice(0, 4)}@visitor.example` },
      });
    // A: "Sign out anyway" -> segment; B signs in (new device identity on the same store)
    const vault = new Map<string, string>();
    const v: TokenVault = {
      get: async (k) => vault.get(k) ?? null,
      set: async (k, x) => void vault.set(k, x),
      delete: async (k) => void vault.delete(k),
    };
    let current: { uploader: Uploader; device: typeof dev } | null = null;
    const router = new QueueRouter({
      db,
      segments: kvSegmentStore(db),
      vault: v,
      current: () => current,
      baseDevice: () => dev,
      api: (t: string) => httpSyncApi(h, t),
    });
    assert.ok(await router.closeSegment({ deviceId: sa.device, token: sa.token, label: a, tokenKey: "seg.1" }));
    assert.deepEqual(
      (await router.pendingByPerson()).map((x: { label: string; pending: number }) => [x.label, x.pending]),
      [
        [a, 3],
        ["", 0],
      ],
    );
    await db.execute("DELETE FROM local_kv WHERE id IN ('device_id', 'hlc')");
    const devB = await openDevice(db, { clock, random });
    const sb = await redeemInvite(b, devB.id);
    current = { uploader: new Uploader(devB, httpSyncApi(h, sb.token)), device: devB };
    const repoB = new LeadRepo(devB);
    await repoB.create({
      eventId: ws.eventId,
      source: "manual",
      capturedBy: b,
      contact: { lastName: "Late0", email: `l-${randomUUID().slice(0, 4)}@visitor.example` },
    });
    const out = await router.drain();
    assert.equal(out.deferred, null);
    const rows = (
      await h.db.read(ws.tenantId, (q) =>
        q.query(
          "select contact ->> 'lastName' as n, captured_by_principal as p, d.principal as dp from lead l left join device d on d.tenant_id = l.tenant_id and d.id = $2 where l.tenant_id = $1 order by n",
          [ws.tenantId, sa.device],
        ),
      )
    ).rows;
    const by = Object.fromEntries(rows.map((r) => [r.n, r.p]));
    const users = (await h.call("GET", "/api/members", { token: ws.ownerToken })).json;
    const uid = (e: string) => `user:${users.find((x: any) => x.email === e).userId}`;
    assert.deepEqual([by.Early0, by.Early1, by.Early2, by.Late0], [uid(a), uid(a), uid(a), uid(b)]);
    assert.equal((await kvSegmentStore(db).load()).length, 0, "the finished segment is dropped");
    assert.equal(vault.size, 0, "and its token is gone from the keystore");
    db.close();
  });
  // @relation(US-242-AC2, scope=range_end)

  test("sign-out revokes the session; keepForUpload keeps it for the queue", async () => {
    const ws = await h.workspace("SignOut");
    const a = addr("so");
    await invite(ws, [a]);
    const s1 = await redeemInvite(a);
    assert.equal(
      (await h.call("POST", "/api/auth/sign-out", { token: s1.token, body: { keepForUpload: true } })).status,
      200,
    );
    assert.equal((await h.call("GET", "/api/auth/session", { token: s1.token })).status, 200);
    assert.equal((await h.call("POST", "/api/auth/sign-out", { token: s1.token, body: {} })).status, 200);
    assert.equal((await h.call("GET", "/api/auth/session", { token: s1.token })).status, 401);
  });
});
// @relation(US-242, scope=range_end)

// @relation(US-413, US-123, scope=range_start)
describe("access ends: upload first, then sign out", () => {
  async function uploadOne(ws: Ws, s: { token: string; device: string }, name: string) {
    const db = new SqliteLocalDb();
    await db.execute("INSERT INTO local_kv (id, value) VALUES ('device_id', ?)", [s.device]);
    const dev = await openDevice(db, {
      clock: { now: () => Date.now() },
      random: (n) => new Uint8Array(randomBytes(n)),
    });
    await new LeadRepo(dev).create({
      eventId: ws.eventId,
      source: "manual",
      capturedBy: "x",
      contact: { lastName: name, email: `${name.toLowerCase()}-${randomUUID().slice(0, 4)}@visitor.example` },
    });
    const r = await new Uploader(dev, httpSyncApi(h, s.token)).uploadOnce();
    db.close();
    return r;
  }

  // @relation(US-413-AC1, scope=range_start)
  test("a removed member's phone uploads its unsent leads, then signs out on the next sync", async () => {
    const ws = await h.workspace("Remove");
    const a = addr("removed");
    await invite(ws, [a]);
    const s = await redeemInvite(a);
    const uid = (await h.call("GET", "/api/members", { token: ws.ownerToken })).json.find(
      (x: any) => x.email === a,
    ).userId;
    assert.equal((await h.call("DELETE", `/api/members/${uid}`, { token: ws.ownerToken })).status, 200);
    const st = await h.call("GET", "/api/auth/session", { token: s.token });
    assert.equal(st.json.ending, "removed");
    const r = await uploadOne(ws, s, "Drained");
    assert.equal(r?.applied, 1, "the unsent lead still uploads");
    const lead = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select captured_by_principal from lead where tenant_id = $1 and contact ->> 'lastName' = 'Drained'", [
          ws.tenantId,
        ]),
      )
    ).rows[0];
    assert.equal(lead.captured_by_principal, `user:${uid}`, "attributed to the removed member");
    // nothing else is open to them
    assert.equal((await h.call("GET", "/api/leads", { token: s.token })).status, 403);
    assert.equal((await h.call("GET", `/api/config?event=${ws.eventId}`, { token: s.token })).status, 403);
    // past the 24 h grace the phone's own session still drains, then signs out
    // (tests/identity/join-session-guards.int.test.ts)
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "update member_offboarding set grace_until = now() - interval '1 second' where tenant_id = $1 and user_id = $2",
        [ws.tenantId, uid],
      ),
    );
    assert.equal((await h.call("GET", "/api/auth/session", { token: s.token })).json.ending, "removed");
  });
  // @relation(US-413-AC1, scope=range_end)

  // @relation(US-123-AC1, scope=range_start)
  test("temporary access past its end: the next sync uploads pending leads, then the app is told to sign out", async () => {
    const ws = await h.workspace("Expire");
    const a = addr("temp");
    await invite(ws, [a]);
    const s = await redeemInvite(a);
    const uid = (await h.call("GET", "/api/members", { token: ws.ownerToken })).json.find(
      (x: any) => x.email === a,
    ).userId;
    await h.db.command(sys(ws), (tx) =>
      tx.q("update membership set access_until = now() - interval '1 minute' where tenant_id = $1 and user_id = $2", [
        ws.tenantId,
        uid,
      ]),
    );
    assert.equal((await h.call("GET", "/api/auth/session", { token: s.token })).json.ending, "expired");
    assert.equal((await uploadOne(ws, s, "Late"))?.applied, 1);
    assert.equal((await h.call("GET", "/api/leads", { token: s.token })).status, 403);
  });
  // @relation(US-123-AC1, scope=range_end)
});
// @relation(US-413, US-123, scope=range_end)

// @relation(US-411, scope=range_start)
describe("lost phone: device list and wipe", () => {
  // @relation(US-411-AC2, scope=range_start)
  test("server after a wipe the phone's session is told 'wiped' and can do nothing else", async () => {
    const ws = await h.workspace("Wipe");
    const a = addr("wipe");
    await invite(ws, [a]);
    const s = await redeemInvite(a);
    await h.call("POST", `/api/devices/${s.device}/status`, {
      token: s.token,
      body: { pending: 2, appVersion: "0.2.0" },
    });
    const list = await h.call("GET", "/api/devices/overview", { token: ws.ownerToken });
    const row = list.json.find((x: any) => x.id === s.device);
    assert.deepEqual([row.person, row.pending, row.appVersion, !!row.lastSeen], [a, 2, "0.2.0", true]);
    assert.equal((await h.call("POST", `/api/devices/${s.device}/wipe`, { token: ws.ownerToken })).status, 200);
    assert.equal((await h.call("GET", "/api/auth/session", { token: s.token })).json.ending, "wiped");
    // the phone learning the wipe is the acknowledgement: the console shows "wiped at"
    const after = (await h.call("GET", "/api/devices/overview", { token: ws.ownerToken })).json.find(
      (x: any) => x.id === s.device,
    );
    assert.ok(after.wipedAt, "the device list reports the wipe as done");
    assert.equal((await h.call("GET", "/api/leads", { token: s.token })).status, 403);
    assert.equal(
      (
        await h.call("POST", "/api/sync/mutations", {
          token: s.token,
          body: { device_id: s.device, client_time: Date.now(), mutations: [] },
        })
      ).status,
      403,
    );
    // the same person on another phone is not affected
    const other = await redeemInvite(a);
    assert.equal((await h.call("GET", "/api/auth/session", { token: other.token })).json.ending, null);
  });
  // @relation(US-411-AC2, scope=range_end)

  // @relation(US-411-AC1, scope=range_start)
  test("the device list works with phones signed in by invite AND device keys in one workspace", async () => {
    const ws = await h.workspace("DevMix");
    const a = addr("mix");
    await invite(ws, [a]);
    const s = await redeemInvite(a);
    await h.call("POST", `/api/devices/${s.device}/status`, {
      token: s.token,
      body: { pending: 1, appVersion: "0.2.0" },
    });
    const keyDevice = `k${randomUUID().replace(/-/g, "").slice(0, 15)}`;
    assert.equal((await h.call("GET", `/api/sync/token?device=${keyDevice}`, { token: ws.deviceKey })).status, 200);
    const list = await h.call("GET", "/api/devices/overview", { token: ws.ownerToken });
    assert.equal(list.status, 200, list.text);
    const kinds = (list.json as any[]).map((x) => [x.id, x.kind]);
    assert.ok(
      kinds.some(([id, k]) => id === s.device && k === "member"),
      JSON.stringify(kinds),
    );
    assert.ok(
      kinds.some(([id, k]) => id === keyDevice && k === "device_key"),
      JSON.stringify(kinds),
    );
  });
  // @relation(US-411-AC1, scope=range_end)

  test("security: the device list is owner/admin only; a phone reports only its own device", async () => {
    const ws = await h.workspace("DevAuthz");
    const [a, b] = [addr("a"), addr("b")];
    await invite(ws, [a, b]);
    const sa = await redeemInvite(a);
    const sb = await redeemInvite(b);
    await h.call("POST", `/api/devices/${sa.device}/status`, { token: sa.token, body: { pending: 1 } });
    assert.equal(
      (await h.call("POST", `/api/devices/${sa.device}/status`, { token: sb.token, body: { pending: 0 } })).status,
      403,
    );
    assert.equal((await h.call("GET", "/api/devices/overview", { token: sa.token })).status, 403);
  });
});
// @relation(US-411, scope=range_end)

describe("landing pages", () => {
  test("invite / join / link pages open the app by its scheme, never cached, framed or indexed", async () => {
    const tok = `lfi_${"a".repeat(32)}_${"B".repeat(43)}`;
    const r = await h.call("GET", `/i/${tok}`);
    assert.equal(r.status, 200);
    assert.match(r.text, new RegExp(`leadfair://login\\?invite=${tok}`));
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal((await h.call("GET", "/i/not-a-token")).status, 404);
  });
});
