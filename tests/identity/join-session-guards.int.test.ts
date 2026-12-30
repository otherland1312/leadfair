// Join, session and invite guards of workspace identity: QR joins, phone sessions, TOTP lockout, invite limits.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { LeadRepo, openDevice, Uploader } from "@leadfair/capture-core";
import { SqliteLocalDb } from "../../packages/capture-core/src/testing/sqlite.ts";
import { harness, type Harness } from "../helpers/harness.ts";
import { httpSyncApi } from "../helpers/device.ts";
import { decodeClaims } from "../helpers/sync-rules.ts";
import { MemoryMailProvider } from "../../apps/api/src/followup/mail.ts";
import { readSession } from "../../apps/api/src/auth/session.ts";
import { fromBase32, totp } from "../../apps/api/src/auth/totp.ts";
import { addressKey } from "../../apps/api/src/auth/routes.ts";

process.env.AUTH_PUBLIC_RATE_PER_MIN = "100000";
const mail = new MemoryMailProvider();
let h: Harness;
before(async () => {
  h = await harness({ service: { mail, consoleUrl: "https://app.leadfair.test/console" } });
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const addr = (p = "r") => `${p}-${randomUUID().slice(0, 8)}@agency.example`;
const device = () => `d${randomBytes(7).toString("hex")}`;
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const lastMail = (to: string) => mail.sent.filter((m) => m.to === to).at(-1) ?? assert.fail(`no mail to ${to}`);
const tok = (to: string, prefix: string) =>
  new RegExp(`${prefix}_[0-9a-f]{32}_[A-Za-z0-9_-]{43}`).exec(lastMail(to).text)?.[0] ?? assert.fail("no token");
const invite = (ws: Ws, emails: string[], o: { role?: string; eventId?: string | null; token?: string } = {}) =>
  h.call("POST", "/api/auth/invites", {
    token: o.token ?? ws.ownerToken,
    body: {
      invitees: emails.map((email) => ({ email })),
      role: o.role ?? "booth_staff",
      eventId: o.eventId === undefined ? ws.eventId : o.eventId,
    },
  });
async function redeem(email: string, dev = device()) {
  const r = await h.call("POST", "/api/auth/invite/redeem", { body: { token: tok(email, "lfi"), device: dev } });
  assert.equal(r.status, 200, r.text);
  return { token: r.json.token as string, device: dev };
}
async function join(ws: Ws, name = "Lena") {
  const q = await h.call("POST", "/api/auth/join-codes", { token: ws.ownerToken, body: { eventId: ws.eventId } });
  assert.equal(q.status, 201, q.text);
  const j = await h.call("POST", "/api/auth/join/redeem", {
    body: { token: String(q.json.url).split("/j/")[1], device: device(), name },
  });
  assert.equal(j.status, 200, j.text);
  return { token: j.json.token as string, q: q.json };
}
const userId = async (ws: Ws, email: string) =>
  ((await h.call("GET", "/api/members", { token: ws.ownerToken })).json as any[]).find((m) => m.email === email)
    .userId as string;
async function uploadOne(ws: Ws, s: { token: string; device: string }, name: string) {
  const db = new SqliteLocalDb();
  await db.execute("INSERT INTO local_kv (id, value) VALUES ('device_id', ?)", [s.device]);
  const dev = await openDevice(db, { clock: { now: () => Date.now() }, random: (n) => new Uint8Array(randomBytes(n)) });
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

describe("join QR: pending until approved", () => {
  // @relation(US-121-AC2, scope=range_start)
  test("a QR join captures own leads but gets no team view, follow-up or extraction until approved; the QR is short-lived", async () => {
    const ws = await h.workspace("PendingJoin");
    const j = await join(ws);
    assert.ok(Date.parse(j.q.validUntil) <= Date.now() + 31 * 60_000, "the QR lives about 30 minutes");
    const st = (await h.call("GET", "/api/auth/session", { token: j.token })).json;
    assert.deepEqual([st.pending, st.role], [true, "booth_staff"]);
    assert.equal(
      (await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: j.token })).status,
      403,
      "no team view",
    );
    assert.equal(
      (await h.call("POST", "/api/extract", { token: j.token, body: { eventId: ws.eventId, text: "x" } })).status,
      403,
      "no extraction",
    );
    const st2 = await h.call("GET", `/api/sync/token?device=${(await readSession(h.db, j.token))!.deviceId}`, {
      token: j.token,
    });
    if (st2.status === 200)
      assert.deepEqual(
        (decodeClaims(st2.json.token) as { tevs?: string[] }).tevs ?? [],
        [],
        "no team buckets in the sync token",
      );
    const s = (await readSession(h.db, j.token))!;
    assert.equal(
      (await uploadOne(ws, { token: j.token, device: s.deviceId! }, "Pending"))?.applied,
      1,
      "own capture works",
    );
    // booth staff cannot approve; the owner can, with one call
    const other = addr("st");
    await invite(ws, [other]);
    const staff = await redeem(other);
    const uid = (
      (await h.call("GET", `/api/auth/readiness?event=${ws.eventId}`, { token: ws.ownerToken })).json as any[]
    ).find((x) => x.name === "Lena");
    assert.equal(uid.pendingApproval, true);
    assert.equal(
      (await h.call("POST", `/api/auth/members/${uid.userId}/approve`, { token: staff.token, body: {} })).status,
      403,
    );
    assert.equal(
      (await h.call("POST", `/api/auth/members/${uid.userId}/approve`, { token: ws.ownerToken, body: {} })).status,
      200,
    );
    assert.equal(
      (await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: j.token })).status,
      200,
      "approved: team view",
    );
  });
  // @relation(US-121-AC2, scope=range_end)

  test("stopping the QR ends the pending joins (approved members keep access)", async () => {
    const ws = await h.workspace("StopQr");
    const a = await join(ws, "Anton");
    const b = await join(ws, "Berta");
    const bId = ((await h.call("GET", "/api/auth/readiness", { token: ws.ownerToken })).json as any[]).find(
      (x) => x.name === "Berta",
    ).userId;
    await h.call("POST", `/api/auth/members/${bId}/approve`, { token: ws.ownerToken, body: {} });
    await h.call("POST", "/api/auth/join-codes/revoke", { token: ws.ownerToken, body: { eventId: ws.eventId } });
    assert.equal(
      (await h.call("GET", "/api/auth/session", { token: a.token })).json.ending,
      "removed",
      "pending join ended (drains, then signs out)",
    );
    assert.equal((await h.call("GET", "/api/auth/session", { token: b.token })).json.ending, null);
  });
});

describe("a phone session belongs to one workspace", () => {
  // @relation(US-122, scope=range_start)
  test("an invite from another workspace (or an ended membership) never breaks a working phone session", async () => {
    const ws = await h.workspace("Victim");
    const other = await h.workspace("Attacker");
    const v = addr("hostess");
    await invite(ws, [v]);
    const s = await redeem(v);
    assert.equal((await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: s.token })).status, 200);
    assert.equal((await invite(other, [v], { role: "viewer", eventId: null })).status, 201);
    assert.equal(
      (await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: s.token })).status,
      200,
      "still works",
    );
    assert.equal((await h.call("GET", "/api/auth/session", { token: s.token })).json.tenantId, ws.tenantId);
    // a foreign X-Tenant-Id on a bound session is refused
    assert.equal(
      (await h.call("GET", "/api/config", { token: s.token, headers: { "x-tenant-id": other.tenantId } })).status,
      403,
    );
    // the second workspace's invite gives its own session there
    const s2 = await redeem(v);
    assert.equal((await h.call("GET", "/api/auth/session", { token: s2.token })).json.tenantId, other.tenantId);
  });
  // @relation(US-122, scope=range_end)

  test("an app link with two workspaces asks once (link not used up); no membership leaves the link usable", async () => {
    const [w1, w2] = [await h.workspace("LinkA"), await h.workspace("LinkB")];
    const e = addr("two");
    await h.call("POST", "/api/auth/link", { body: { email: e, purpose: "app" } });
    const link = tok(e, "lfl");
    const none = await h.call("POST", "/api/auth/link/redeem", { body: { token: link, device: device() } });
    assert.deepEqual([none.status, none.json.error], [403, "no_membership"]);
    await invite(w1, [e]);
    await invite(w2, [e]);
    const ask = await h.call("POST", "/api/auth/link/redeem", { body: { token: link, device: device() } });
    assert.deepEqual(
      [ask.status, ask.json.error, ask.json.workspaces.length],
      [409, "choose_workspace", 2],
      "the link was not burnt",
    );
    const ok = await h.call("POST", "/api/auth/link/redeem", {
      body: { token: link, device: device(), tenantId: w2.tenantId },
    });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.tenantId, w2.tenantId);
  });

  test("a session whose workspace is gone answers ending: no_workspace", async () => {
    const ws = await h.workspace("Gone");
    const a = addr("gone");
    await invite(ws, [a]);
    const s = await redeem(a);
    const uid = await userId(ws, a);
    await h.call("DELETE", `/api/members/${uid}`, { token: ws.ownerToken });
    await h.db.command(sys(ws), (tx) =>
      tx.q("delete from member_offboarding where tenant_id = $1 and user_id = $2", [ws.tenantId, uid]),
    );
    assert.equal((await h.call("GET", "/api/auth/session", { token: s.token })).json.ending, "no_workspace");
  });
});

describe("TOTP lockout per identity, recovery codes, reset", () => {
  // @relation(US-412, scope=range_start)
  test("five wrong codes lock the account (any address), a recovery code works once, an owner resets the factor (audited)", async () => {
    const ws = await h.workspace("Lock");
    const admin = addr("admin");
    await invite(ws, [admin], { role: "admin", eventId: null });
    const link = async () => {
      await h.call("POST", "/api/auth/link", { body: { email: admin } });
      return (
        await h.call("POST", "/api/auth/link/redeem", {
          body: { token: /#signin=(lfl_\S+)/.exec(lastMail(admin).text)![1] },
        })
      ).json.token as string;
    };
    const t = await link();
    const e = (await h.call("POST", "/api/auth/mfa/enrol", { token: t })).json;
    assert.equal(e.recoveryCodes.length, 8);
    assert.equal(
      (
        await h.call("POST", "/api/auth/mfa/verify", {
          token: t,
          body: { code: totp(fromBase32(e.secret), Date.now()) },
        })
      ).status,
      200,
    );
    const t2 = await link();
    const good = totp(fromBase32(e.secret), Date.now() + 30_000);
    const wrong = good === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i++)
      assert.equal(
        (
          await h.call("POST", "/api/auth/mfa/verify", {
            token: t2,
            body: { code: wrong },
            headers: { "x-forwarded-for": `10.0.0.${i}` },
          })
        ).status,
        422,
      );
    assert.equal(
      (await h.call("POST", "/api/auth/mfa/verify", { token: t2, body: { code: wrong } })).json.error,
      "mfa_locked",
    );
    assert.equal(
      (await h.call("POST", "/api/auth/mfa/verify", { token: t2, body: { code: good } })).json.error,
      "mfa_locked",
      "locked even for the right code",
    );
    const row = (
      await h.owner.query("select failed_count, locked_until > now() as locked from user_mfa where subject = $1", [
        admin,
      ])
    ).rows[0];
    assert.deepEqual([row.failed_count, row.locked], [5, true], "the lock is in the database, not in process memory");
    // unlock (time passes), then a recovery code works exactly once
    await h.owner.query("update user_mfa set locked_until = now() - interval '1 second' where subject = $1", [admin]);
    assert.equal(
      (await h.call("POST", "/api/auth/mfa/verify", { token: t2, body: { code: e.recoveryCodes[0] } })).status,
      200,
    );
    const t3 = await link();
    assert.equal(
      (await h.call("POST", "/api/auth/mfa/verify", { token: t3, body: { code: e.recoveryCodes[0] } })).status,
      422,
      "used once",
    );
    const uid = await userId(ws, admin);
    assert.equal(
      (await h.call("POST", `/api/auth/members/${uid}/mfa-reset`, { token: ws.ownerToken, body: {} })).json.reset,
      true,
    );
    const audit = (await h.call("GET", "/api/audit?entity=membership", { token: ws.ownerToken })).json as any[];
    assert.ok(audit.some((a) => a.action === "member.mfa_reset" && a.entityId === uid));
    assert.equal(
      (await h.call("GET", "/api/auth/session", { token: await link() })).json.mfa.enrolled,
      false,
      "must enrol again",
    );
  });
  // @relation(US-412, scope=range_end)

  test("the public limit is per address (IPv6 per /64), never one platform bucket", () => {
    assert.equal(addressKey("2001:db8:1:2:aaaa::1"), addressKey("2001:db8:1:2:ffff:1:2:3"));
    assert.notEqual(addressKey("2001:db8:1:2::1"), addressKey("2001:db8:1:3::1"));
    assert.equal(addressKey("::ffff:10.1.2.3"), "10.1.2.3");
  });
});

describe("sessions are revoked or narrowed on sign-out anyway, removal and wipe", () => {
  // @relation(US-242, scope=range_start)
  test("'sign out anyway' leaves an upload-only session for at most 7 days", async () => {
    const ws = await h.workspace("Kept");
    const a = addr("kept");
    await invite(ws, [a]);
    const s = await redeem(a);
    await h.call("POST", "/api/auth/sign-out", { token: s.token, body: { keepForUpload: true } });
    assert.equal((await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: s.token })).status, 403);
    assert.equal((await uploadOne(ws, s, "KeptLead"))?.applied, 1, "the queue still uploads");
    const row = (await readSession(h.db, s.token))!;
    assert.ok(row.uploadOnly && row.expiresAt.getTime() <= Date.now() + 7 * 86_400_000 + 5000);
    assert.equal((await h.call("POST", "/api/auth/session/refresh", { token: s.token })).status, 403);
  });
  // @relation(US-242, scope=range_end)

  // @relation(US-413, scope=range_start)
  test("removal narrows the member's sessions for good (re-adding does not revive them); a wipe revokes the device's", async () => {
    const ws = await h.workspace("Revoke");
    const a = addr("rm");
    await invite(ws, [a]);
    const s = await redeem(a);
    await h.call("DELETE", `/api/members/${await userId(ws, a)}`, { token: ws.ownerToken });
    await invite(ws, [a]);
    assert.equal(
      (await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: s.token })).status,
      403,
      "old session stays upload-only after re-add",
    );
    const s2 = await redeem(a);
    await h.call("POST", `/api/devices/${s2.device}/status`, { token: s2.token, body: { pending: 0 } });
    assert.equal((await h.call("POST", `/api/devices/${s2.device}/wipe`, { token: ws.ownerToken })).status, 200);
    assert.equal((await readSession(h.db, s2.token))!.revokeReason, "wiped");
    assert.equal((await h.call("GET", "/api/auth/session", { token: s2.token })).json.ending, "wiped");
    assert.equal((await h.call("POST", "/api/auth/session/refresh", { token: s2.token })).status, 403);
    assert.equal((await h.call("POST", "/api/auth/mfa/enrol", { token: s2.token })).status, 403);
  });
  // @relation(US-413, scope=range_end)
});

describe("invite budget, fixed subject", () => {
  // @relation(US-121, scope=range_start)
  test("at most 50 addresses per request and a daily budget per workspace; a crafted workspace name is neither in the subject nor a link", async () => {
    const ws = await h.workspace("Evil");
    await h.db.command(sys(ws), (tx) =>
      tx.q("update tenant set name = 'Security notice: verify at evil.example' where id = $1", [ws.tenantId]),
    );
    assert.equal(
      (
        await invite(
          ws,
          Array.from({ length: 51 }, () => addr("x")),
        )
      ).status,
      400,
    );
    const prev = process.env.AUTH_INVITES_PER_DAY;
    process.env.AUTH_INVITES_PER_DAY = "3";
    try {
      const a = addr("ok");
      assert.equal((await invite(ws, [a, addr("ok")])).status, 201);
      assert.equal((await invite(ws, [addr("x"), addr("x")])).json.error, "invite_budget");
      const m = lastMail(a);
      assert.equal(m.subject, "Ihre Einladung ins Messeteam bei leadfair");
      assert.ok(!m.text.includes("evil.example") && !m.html!.includes("evil.example"));
    } finally {
      if (prev === undefined) delete process.env.AUTH_INVITES_PER_DAY;
      else process.env.AUTH_INVITES_PER_DAY = prev;
    }
  });
  // @relation(US-121, scope=range_end)
});

describe("previews and the use cap", () => {
  // @relation(US-122, scope=range_start)
  test("a preview names account, workspace and event and changes nothing", async () => {
    const ws = await h.workspace("Preview");
    const a = addr("pv");
    await invite(ws, [a]);
    const p = await h.call("POST", "/api/auth/preview", { body: { token: tok(a, "lfi") } });
    assert.deepEqual(
      [p.json.kind, p.json.account, p.json.workspace, p.json.event],
      ["invite", a, "Preview", "Preview Messe"],
    );
    const uses = (
      await h.db.read(ws.tenantId, (q) => q.query("select uses from invite where tenant_id = $1", [ws.tenantId]))
    ).rows[0].uses;
    assert.equal(uses, 0);
    const j = await h.call("POST", "/api/auth/join-codes", { token: ws.ownerToken, body: { eventId: ws.eventId } });
    assert.equal(
      (await h.call("POST", "/api/auth/preview", { body: { token: String(j.json.url).split("/j/")[1] } })).json.event,
      "Preview Messe",
    );
  });
  // @relation(US-122, scope=range_end)

  test("parallel redeems never pass the invite's use cap", async () => {
    const ws = await h.workspace("Race");
    const a = addr("race");
    await invite(ws, [a]);
    const t = tok(a, "lfi");
    const rs = await Promise.all(
      Array.from({ length: 14 }, () =>
        h.call("POST", "/api/auth/invite/redeem", { body: { token: t, device: device() } }),
      ),
    );
    assert.equal(rs.filter((r) => r.status === 200).length, 10);
    assert.equal(
      (await h.db.read(ws.tenantId, (q) => q.query("select uses from invite where tenant_id = $1", [ws.tenantId])))
        .rows[0].uses,
      10,
    );
  });
});

describe("removed phones and access dates", () => {
  // @relation(US-413-AC1, scope=range_start)
  test("a phone offline longer than the 24 h grace still uploads as the member, then its sign-out ends the session", async () => {
    const ws = await h.workspace("Offline");
    const a = addr("off");
    await invite(ws, [a]);
    const s = await redeem(a);
    const uid = await userId(ws, a);
    await h.call("DELETE", `/api/members/${uid}`, { token: ws.ownerToken });
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "update member_offboarding set grace_until = now() - interval '3 days' where tenant_id = $1 and user_id = $2",
        [ws.tenantId, uid],
      ),
    );
    assert.equal((await h.call("GET", "/api/auth/session", { token: s.token })).json.ending, "removed");
    assert.equal((await uploadOne(ws, s, "Weekend"))?.applied, 1);
    const lead = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select captured_by_principal from lead where contact ->> 'lastName' = 'Weekend' and tenant_id = $1", [
          ws.tenantId,
        ]),
      )
    ).rows[0];
    assert.equal(lead.captured_by_principal, `user:${uid}`);
    await h.call("POST", "/api/auth/sign-out", { token: s.token, body: {} });
    assert.equal((await h.call("GET", "/api/auth/session", { token: s.token })).status, 401);
  });
  // @relation(US-413-AC1, scope=range_end)

  test("invite and join give the same access end, in the event's time zone", async () => {
    const ws = await h.workspace("Tz");
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "update event set starts_on = '2030-05-01', ends_on = '2030-05-03', time_zone = 'America/New_York' where tenant_id = $1 and id = $2",
        [ws.tenantId, ws.eventId],
      ),
    );
    const a = addr("tz");
    const r = await invite(ws, [a]);
    await join(ws, "Tz Join");
    const ready = (await h.call("GET", `/api/auth/readiness?event=${ws.eventId}`, { token: ws.ownerToken }))
      .json as any[];
    const want = Date.parse("2030-05-04T04:00:00Z") + 2 * 86_400_000; // midnight after the last day in New York (EDT) + 2 days
    assert.equal(Date.parse(r.json.accessUntil), want);
    assert.equal(Date.parse(ready.find((x) => x.name === "Tz Join").accessUntil), want);
  });
});

describe("landing page language", () => {
  test("the invite link carries its language; the landing page follows it", async () => {
    const ws = await h.workspace("Lang");
    const a = addr("lang");
    await invite(ws, [a]);
    const url = /https:\/\/app\.leadfair\.test(\/i\/\S+)/.exec(lastMail(a).text)![1]!;
    assert.match(url, /\?l=de$/);
    const page = await h.call("GET", url, { headers: { "accept-language": "en" } });
    assert.match(page.text, /leadfair-App öffnen/);
  });
});
