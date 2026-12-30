// @relation(US-249, US-241-AC4, US-246-AC3, US-247-AC3, scope=file)
// Remote push end to end through the sync write path, the booth signal outbox, the dispatcher, the push
// channel and the mock PushProvider (dev / CI default). Real Postgres (RLS forced) and graphile-worker.
// token lifecycle, delivery, payload, retry / invalid / dead letter, help closed, the push part of hand-over, mention and help.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { handoverMutation, helpRequestMutation, uuidv7 } from "@leadfair/sync-core";
import { harness, type Harness } from "../helpers/harness.ts";
import { member, NoteDevice } from "../sync/sync-helpers.ts";
import { MockPushProvider } from "../../apps/api/src/push/mock.ts";
import { PushChannel } from "../../apps/api/src/push/channel.ts";
import { MemoryMailProvider, type MailMessage } from "../../apps/api/src/followup/mail.ts";
import { registerBoothJobs } from "../../apps/api/src/signals/routes.ts";
import { signalsMaintenance } from "../../apps/api/src/signals/maintenance.ts";

process.env.AUTH_PUBLIC_RATE_PER_MIN = "100000";
const provider = new MockPushProvider();
const mail = new MemoryMailProvider();
let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Member = Awaited<ReturnType<typeof member>>;

before(async () => {
  h = await harness({
    worker: false,
    service: { mail, consoleUrl: "https://app.leadfair.test/console" },
    signals: {
      channels: [new PushChannel(() => ({ db: h.db, provider }))],
      retry: { baseMs: 100, factor: 2, capMs: 400, jitter: 0, maxAttempts: 4 },
    },
  });
  registerBoothJobs({ db: h.db, jobs: h.jobs, crm: h.crm, maintenanceCron: false });
  await h.jobs.start();
});
after(async () => h?.stop());

const uid = (m: Member) => m.ref.slice(5);
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const devId = () => `d${randomBytes(7).toString("hex")}`;
const fcmToken = () => `fcm-${randomBytes(24).toString("base64url")}`;
async function register(
  token: string,
  o: { deviceId?: string; platform?: "android" | "ios"; language?: "de" | "en"; push?: string } = {},
) {
  const deviceId = o.deviceId ?? devId();
  const push = o.push ?? fcmToken();
  const r = await h.call("POST", "/api/push/token", {
    token,
    body: {
      deviceId,
      platform: o.platform ?? "android",
      token: push,
      appVersion: "1.4.0",
      language: o.language ?? "de",
    },
  });
  assert.equal(r.status, 200, r.text);
  return { deviceId, push };
}
const tokens = (ws: Ws, where = "true", args: unknown[] = []) =>
  h.db.read(
    ws.tenantId,
    async (q) =>
      (
        await q.query(
          `select device_id, user_id, session_id, platform, token, language from push_token where ${where}`,
          args,
        )
      ).rows,
  );
const sentTo = (push: string) => provider.sent.filter((m) => m.token === push);
const waitSent = (push: string, n = 1, ms = 10_000) =>
  h.until(async () => (sentTo(push).length >= n ? sentTo(push) : null), ms) as Promise<typeof provider.sent>;
const signalOf = async (ws: Ws, kind: string, leadId: string | null) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select * from booth_signal where kind = $1 and ($2::uuid is null or lead_id = $2) order by created_at desc limit 1",
        [kind, leadId],
      ),
    )
  ).rows[0];
const settled = (ws: Ws, signalId: string) =>
  h.until(async () => {
    const r = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select channel, status, attempts, last_error from booth_signal_delivery where signal_id = $1", [
          signalId,
        ]),
      )
    ).rows;
    return r.length && r.every((x) => ["succeeded", "skipped", "dead"].includes(x.status)) ? r : null;
  }) as Promise<any[]>;

// device sessions through the real sign-in (invite link redeemed on a device)
const mailTo = (to: string): MailMessage =>
  mail.sent.filter((m) => m.to === to).at(-1) ?? assert.fail(`no mail to ${to}`);
async function deviceSession(ws: Ws, role = "booth_staff") {
  const email = `push-${randomUUID().slice(0, 8)}@agency.example`;
  const inv = await h.call("POST", "/api/auth/invites", {
    token: ws.ownerToken,
    body: { invitees: [{ email }], role, eventId: ws.eventId },
  });
  assert.equal(inv.status, 201, inv.text);
  const tok = /lfi_[0-9a-f]{32}_[A-Za-z0-9_-]{43}/.exec(mailTo(email).text)?.[0] ?? assert.fail("no invite token");
  const device = devId();
  const r = await h.call("POST", "/api/auth/invite/redeem", { body: { token: tok, device } });
  assert.equal(r.status, 200, r.text);
  const userId = (
    await h.db.read(ws.tenantId, (q) => q.query("select u.id from app_user u where lower(u.email) = $1", [email]))
  ).rows[0].id as string;
  return { token: r.json.token as string, device, email, userId };
}

// @relation(US-249, scope=range_start)
describe("remote push: token lifecycle", () => {
  // @relation(US-249-AC1, US-411, US-413, US-123, scope=range_start)
  test("the phone registers its token for its device session; sign-out, remote wipe, member removal and an ended temporary access delete it", async () => {
    const ws = await h.workspace("PushLife");
    // sign-out
    const a = await deviceSession(ws);
    const reg = await register(a.token, { deviceId: a.device, platform: "ios", push: randomBytes(32).toString("hex") });
    const row = (await tokens(ws, "device_id = $1", [a.device]))[0];
    assert.equal(row.user_id, a.userId);
    assert.ok(row.session_id, "bound to the device session");
    assert.equal(row.platform, "ios");
    assert.equal(
      (
        await h.call("POST", "/api/push/token", {
          token: a.token,
          body: { deviceId: devId(), platform: "android", token: fcmToken() },
        })
      ).status,
      403,
      "a session registers only its own device",
    );
    assert.equal((await h.call("POST", "/api/auth/sign-out", { token: a.token, body: {} })).status, 200);
    assert.equal((await tokens(ws, "device_id = $1", [a.device])).length, 0, "sign-out deletes the token");
    assert.ok(reg.push);
    // "sign out anyway" (session kept upload-only) also ends push
    const k = await deviceSession(ws);
    await register(k.token, { deviceId: k.device });
    assert.equal(
      (await h.call("POST", "/api/auth/sign-out", { token: k.token, body: { keepForUpload: true } })).status,
      200,
    );
    assert.equal(
      (await tokens(ws, "device_id = $1", [k.device])).length,
      0,
      "a kept upload-only session gets no pushes",
    );
    // remote wipe
    const b = await deviceSession(ws);
    await register(b.token, { deviceId: b.device });
    assert.equal((await h.call("POST", `/api/devices/${b.device}/wipe`, { token: ws.ownerToken })).status, 200);
    assert.equal((await tokens(ws, "device_id = $1", [b.device])).length, 0, "wipe deletes the token");
    // member removal
    const c = await deviceSession(ws);
    await register(c.token, { deviceId: c.device });
    assert.equal((await h.call("DELETE", `/api/members/${c.userId}`, { token: ws.ownerToken })).status, 200);
    assert.equal((await tokens(ws, "user_id = $1", [c.userId])).length, 0, "removal deletes the member's tokens");
    // temporary staff after the event: access ended -> no push, token deleted by the sweep and at send time
    const t = await deviceSession(ws);
    const tr = await register(t.token, { deviceId: t.device });
    await h.db.command(sys(ws), (tx) =>
      tx.q("update membership set access_until = now() - interval '1 minute' where tenant_id = $1 and user_id = $2", [
        ws.tenantId,
        t.userId,
      ]),
    );
    const st = await signalsMaintenance(h.db, { tenants: [ws.tenantId] });
    assert.ok(st.tokensDeleted >= 1);
    assert.equal((await tokens(ws, "user_id = $1", [t.userId])).length, 0, "an ended access loses its token");
    assert.equal(sentTo(tr.push).length, 0);
    // the token never comes back from any route
    const own = await deviceSession(ws);
    const o = await register(own.token, { deviceId: own.device });
    const dl = await h.call("GET", "/api/signals/dead-letters", { token: ws.ownerToken });
    assert.ok(!dl.text.includes(o.push));
    // the app's own delete
    assert.deepEqual((await h.call("DELETE", `/api/push/token/${own.device}`, { token: own.token })).json, {
      deleted: true,
    });
    assert.equal((await tokens(ws, "device_id = $1", [own.device])).length, 0);
  });
  // @relation(US-249-AC1, US-411, US-413, US-123, scope=range_end)
});
// @relation(US-249, scope=range_end)

// @relation(US-249, scope=range_start)
describe("remote push: delivery through the outbox", () => {
  let ws: Ws;
  let anna: Member;
  let jonas: Member;
  let mia: Member;
  let conv = "";
  const dA = new NoteDevice();
  let jonasPush = "";
  let jonasPush2 = "";
  let jonasDev = "";
  let jonasDev2 = "";
  let miaPush = "";
  before(async () => {
    ws = await h.workspace("PushFlow");
    await h.db.command(sys(ws), (tx) =>
      tx.q("update event set booth = 'B3' where tenant_id = $1 and id = $2", [ws.tenantId, ws.eventId]),
    );
    anna = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "anna");
    jonas = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "jonas");
    mia = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "mia");
    await h.owner.query("update app_user set display_name = 'Anna Berg' where id = $1", [uid(anna)]);
    ({ push: jonasPush, deviceId: jonasDev } = await register(jonas.token, { language: "en" }));
    ({ push: jonasPush2, deviceId: jonasDev2 } = await register(jonas.token, {
      platform: "ios",
      push: randomBytes(32).toString("hex"),
    }));
    miaPush = (await register(mia.token)).push;
    const c = dA.create(ws.eventId, {
      contact: {
        firstName: "Vera",
        lastName: "Geheim",
        email: "vera@visit-ag.example",
        phone: "+49 170 5550101",
        company: "Visit AG",
      },
      completed: true,
    });
    c.patches.push({ path: "rating", value: "hot", hlc: dA.hlc.now(), base: null });
    assert.equal((await dA.send(h, anna.token, [c])).json.applied.length, 1);
    conv = c.id;
  });

  // @relation(US-241-AC4, scope=range_start)
  test("a hand-over reaches the new owner's phones as a remote push within 10 s of sync, once per device", async () => {
    const t0 = Date.now();
    const r = await dA.send(h, anna.token, [
      handoverMutation(dA.hlc, { leadId: conv, toUserId: uid(jonas), note: "Ask about pumps" }),
    ]);
    assert.equal(r.json.applied.length, 1, r.text);
    const [m] = await waitSent(jonasPush);
    await waitSent(jonasPush2);
    assert.ok(Date.now() - t0 < 10_000, `within 10 s (${Date.now() - t0} ms)`);
    const s = await signalOf(ws, "handover", conv);
    const handedAt = (await h.db.read(ws.tenantId, (q) => q.query("select handed_at from lead where id = $1", [conv])))
      .rows[0].handed_at;
    assert.equal(
      m!.collapseKey,
      `handover:${conv}.${new Date(handedAt).getTime()}`,
      "the collapse key the phone's live-sync notification uses",
    );
    assert.equal(m!.data.url, `/conversation/${conv}?entry=handover`);
    assert.equal(m!.title, "Visit AG");
    assert.equal(
      m!.body,
      "Anna handed you the conversation",
      "the member's language (en), company first, the colleague's first name",
    );
    await settled(ws, s.id);
    assert.equal(sentTo(jonasPush).length, 1);
    assert.equal(sentTo(miaPush).length, 0, "only the new owner");
    // a repeated job run or fan-out never pushes a device twice (idempotent per signal x device)
    await h.signals.fanout(ws.tenantId, s.id);
    await h.db.command(sys(ws), (tx) =>
      tx.q("update booth_signal_delivery set status = 'retrying', next_attempt_at = now() where signal_id = $1", [
        s.id,
      ]),
    );
    await h.signals.deliver(ws.tenantId, s.id, "push");
    assert.equal(sentTo(jonasPush).length, 1);
    assert.equal(sentTo(jonasPush2).length, 1);
  });
  // @relation(US-241-AC4, scope=range_end)

  // @relation(US-246-AC3, scope=range_start)
  test("a mention arrives as a remote push, never twice for one mention (an edit does not notify again)", async () => {
    const id = uuidv7();
    const n = dA.note(conv, "@Mia can you come to booth 3?", { id });
    n.patches.push({ path: "mentions", value: [uid(mia)], hlc: dA.hlc.now(), base: null });
    assert.equal((await dA.send(h, anna.token, [n])).json.applied.length, 1);
    const [m] = await waitSent(miaPush);
    assert.equal(m!.collapseKey, `mention:${id}`);
    assert.equal(m!.data.url, `/conversation/${conv}?note=${id}`);
    assert.equal(m!.body, "Anna hat dich in einer Notiz erwähnt");
    assert.ok(!JSON.stringify(m).includes("booth 3?"), "the note text never travels");
    assert.equal(
      (await dA.send(h, anna.token, [dA.noteEdit(id, "@Mia can you come to booth 3? Now please")])).json.applied.length,
      1,
    );
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(sentTo(miaPush).length, 1, "the edit is no second mention");
  });
  // @relation(US-246-AC3, scope=range_end)

  // @relation(US-247-AC3, scope=range_start)
  test("a help request reaches colleagues whose app is not running as a push with 'On my way' within 5 s; everyone on duty when no one is chosen", async () => {
    const before = sentTo(jonasPush).length;
    const t0 = Date.now();
    const id = uuidv7();
    assert.equal(
      (
        await dA.send(h, anna.token, [
          helpRequestMutation(dA.hlc, { id, eventId: ws.eventId, leadId: conv, topic: "Hydraulics" }),
        ])
      ).json.applied.length,
      1,
    );
    const ms = await waitSent(jonasPush, before + 1, 5_000);
    await waitSent(miaPush, 2, 5_000);
    assert.ok(Date.now() - t0 < 5_000, `help within 5 s (${Date.now() - t0} ms)`);
    const m = ms.at(-1)!;
    assert.equal(m.category, "help", "the 'On my way' action set");
    assert.equal(m.data.url, `/conversation/${conv}?help=${id}`);
    assert.ok(m.ttlSeconds <= 900, "the push service drops it with the request");
    assert.ok(!JSON.stringify(m).includes("Hydraulics"), "no free text in the payload");
    assert.equal(provider.sent.filter((x) => x.data.signalId === m.data.signalId && x.token === jonasPush).length, 1);
  });
  // @relation(US-247-AC3, scope=range_end)

  // @relation(US-249-AC5, scope=range_start)
  test("a help request answered or expired before the send is not pushed", async () => {
    const mk = async (answered: boolean) => {
      const id = randomUUID();
      await h.db.command(sys(ws), async (tx) => {
        await tx.q(
          `insert into help_request (tenant_id, id, event_id, requester_principal, requester_user_id, requester_label, expires_at, answered_at, answered_by_user_id, answered_by_label)
           values ($1, $2, $3, $4, $5, 'Anna', now() + $6 * interval '1 second', $7, $8, $9)`,
          [
            ws.tenantId,
            id,
            ws.eventId,
            anna.ref,
            uid(anna),
            answered ? 900 : -1,
            answered ? new Date() : null,
            answered ? uid(mia) : null,
            answered ? "Mia" : null,
          ],
        );
        return h.signals.emit(tx, {
          kind: "help",
          eventId: ws.eventId,
          leadId: null,
          sourceId: id,
          recipients: [uid(jonas)],
          actorLabel: "Anna",
        });
      });
      return id;
    };
    const n0 = sentTo(jonasPush).length;
    const answered = await mk(true);
    const expired = await mk(false);
    const sa = await signalOf(ws, "help", null);
    void sa;
    for (const sid of [answered, expired]) {
      const s = (
        await h.db.read(ws.tenantId, (q) => q.query("select id from booth_signal where source_id = $1", [sid]))
      ).rows[0];
      const [d] = await settled(ws, s.id);
      assert.equal(d.status, "skipped");
      assert.match(d.last_error, /help_answered|help_expired/);
    }
    assert.equal(sentTo(jonasPush).length, n0);
  });
  // @relation(US-249-AC5, scope=range_end)

  // @relation(US-249-AC3, scope=range_start)
  test("the payload is minimal: kind, conversation, signal, company and first name; no visitor contact, notes, rating, score or consent", async () => {
    const all = provider.sent.filter((m) => m.data.leadId === conv);
    assert.ok(all.length >= 3);
    for (const m of all) {
      assert.deepEqual(Object.keys(m.data).sort(), ["collapseKey", "kind", "leadId", "signalId", "sourceId", "url"]);
      const text = JSON.stringify(m);
      for (const v of [
        "Vera",
        "Geheim",
        "vera@",
        "visit-ag.example",
        "+49 170",
        "5550101",
        "hot",
        "Ask about pumps",
        "consent",
        "score",
      ])
        assert.ok(!text.includes(v), `${v} must not travel to Google / Apple`);
    }
  });
  // @relation(US-249-AC3, scope=range_end)

  // @relation(US-249-AC2, scope=range_start)
  test("every booth kind goes through the PushProvider to each registered device of the member (key-account signal included)", async () => {
    const s = await h.db.command(sys(ws), (tx) =>
      h.signals.emit(tx, {
        kind: "key_account",
        eventId: ws.eventId,
        leadId: conv,
        sourceId: "acc-1",
        dedupeKey: `key_account:acc-1:${ws.eventId}:2099-01-01`,
        recipients: [uid(jonas)],
        actorLabel: "Anna",
      }),
    );
    const t0 = Date.now();
    await h.until(
      async () => (provider.sent.filter((m) => m.data.signalId === s.id).length === 2 ? true : null),
      10_000,
    );
    assert.ok(Date.now() - t0 < 10_000);
    const ms = provider.sent.filter((m) => m.data.signalId === s.id);
    assert.deepEqual(ms.map((m) => m.platform).sort(), ["android", "ios"]);
    assert.ok(ms.every((m) => m.category === "key_account"));
    const en = ms.find((m) => m.token === jonasPush)!;
    assert.equal(`${en.title} / ${en.body}`, "Visit AG · your customer / at booth B3 now, with Anna");
  });
  // @relation(US-249-AC2, scope=range_end)

  // @relation(US-249-AC4, scope=range_start)
  test("retry with backoff on 5xx / 429, an invalid token is deleted, a permanent failure is a dead letter visible to operators; idempotent per (signal, device)", async () => {
    // Mia: one device. 503, then 429 with Retry-After, then accepted: one signal, three attempts, one push accepted
    provider.script.push(
      { status: "retry", error: "fcm_http_503" },
      { status: "retry", error: "fcm_http_429", retryAfterMs: 150 },
    );
    const s1 = await h.db.command(sys(ws), (tx) =>
      h.signals.emit(tx, {
        kind: "mention",
        eventId: ws.eventId,
        leadId: conv,
        sourceId: randomUUID(),
        recipients: [uid(mia)],
        actorLabel: "Anna",
      }),
    );
    const [d1] = await settled(ws, s1.id);
    assert.deepEqual([d1.status, d1.attempts], ["succeeded", 3]);
    const sends = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select status, attempts from push_send where signal_id = $1", [s1.id]),
      )
    ).rows;
    assert.deepEqual(
      sends.map((x) => [x.status, x.attempts]),
      [["sent", 3]],
    );
    // Jonas: two devices; the iOS token is reported unregistered (410) -> deleted; the Android push is accepted once,
    // even though the delivery is retried for the other device
    // devices are pushed in device id order; attempt 1 both, attempt 2 only the iOS one
    const androidFirst = jonasDev < jonasDev2;
    const inv = { status: "invalid_token" as const, error: "Unregistered" };
    provider.script.push(
      ...(androidFirst
        ? [
            { status: "sent" as const, id: "a1" },
            { status: "retry" as const, error: "apns_http_503" },
          ]
        : [
            { status: "retry" as const, error: "apns_http_503" },
            { status: "sent" as const, id: "a1" },
          ]),
      inv,
    );
    const s2 = await h.db.command(sys(ws), (tx) =>
      h.signals.emit(tx, {
        kind: "mention",
        eventId: ws.eventId,
        leadId: conv,
        sourceId: randomUUID(),
        recipients: [uid(jonas)],
        actorLabel: "Anna",
      }),
    );
    const [d2] = await settled(ws, s2.id);
    assert.equal(d2.status, "succeeded");
    assert.equal(
      provider.sent.filter((m) => m.data.signalId === s2.id && m.token === jonasPush).length,
      1,
      "the accepted device is not pushed again on the retry",
    );
    assert.equal((await tokens(ws, "token = $1", [jonasPush2])).length, 0, "the unregistered token is deleted");
    // permanent failure of every device -> dead letter, visible to operators (not to booth staff)
    provider.script.push({ status: "failed", error: "INVALID_ARGUMENT" });
    const s3 = await h.db.command(sys(ws), (tx) =>
      h.signals.emit(tx, {
        kind: "mention",
        eventId: ws.eventId,
        leadId: conv,
        sourceId: randomUUID(),
        recipients: [uid(mia)],
        actorLabel: "Anna",
      }),
    );
    const [d3] = await settled(ws, s3.id);
    assert.equal(d3.status, "dead");
    const dl = await h.call("GET", "/api/signals/dead-letters", { token: ws.ownerToken });
    assert.equal(dl.status, 200);
    assert.ok(
      dl.json.deliveries.some(
        (x: any) => x.signalId === s3.id && x.channel === "push" && x.error === "no_device_accepted",
      ),
    );
    assert.ok(
      dl.json.devices.some((x: any) => x.signalId === s3.id && x.status === "failed" && x.error === "INVALID_ARGUMENT"),
    );
    assert.ok(dl.json.devices.some((x: any) => x.signalId === s2.id && x.status === "invalid_token"));
    assert.equal((await h.call("GET", "/api/signals/dead-letters", { token: anna.token })).status, 403);
  });
  // @relation(US-249-AC4, scope=range_end)

  // @relation(US-249, scope=range_start)
  test("notification switches: a kind switched off is not pushed; all on by default", async () => {
    assert.deepEqual((await h.call("GET", "/api/push/prefs", { token: mia.token })).json, {
      handover: true,
      mention: true,
      help: true,
      key_account: true,
    });
    const put = await h.call("PUT", "/api/push/prefs", {
      token: mia.token,
      body: { handover: true, mention: false, help: true, key_account: true },
    });
    assert.deepEqual(put.json, { handover: true, mention: false, help: true, key_account: true });
    const n0 = sentTo(miaPush).length;
    const s = await h.db.command(sys(ws), (tx) =>
      h.signals.emit(tx, {
        kind: "mention",
        eventId: ws.eventId,
        leadId: conv,
        sourceId: randomUUID(),
        recipients: [uid(mia)],
        actorLabel: "Anna",
      }),
    );
    const [d] = await settled(ws, s.id);
    assert.deepEqual([d.status, d.last_error], ["skipped", "switched_off"]);
    assert.equal(sentTo(miaPush).length, n0);
    await h.call("PUT", "/api/push/prefs", {
      token: mia.token,
      body: { handover: true, mention: true, help: true, key_account: true },
    });
  });
  // @relation(US-249, scope=range_end)

  // @relation(US-249, scope=range_start)
  test("tenant isolation: another workspace cannot see tokens, prefs or signals, nor open a foreign signal", async () => {
    const other = await h.workspace("PushIso");
    const s = await signalOf(ws, "handover", conv);
    const seen = await h.db.read(
      other.tenantId,
      async (q) =>
        (
          await q.query(
            "select (select count(*) from push_token)::int + (select count(*) from push_send)::int + (select count(*) from push_pref)::int as n",
          )
        ).rows[0].n,
    );
    assert.equal(seen, 0);
    assert.equal((await h.call("POST", `/api/signals/${s.id}/opened`, { token: other.ownerToken })).status, 404);
    assert.equal((await h.call("POST", `/api/signals/${s.id}/opened`, { token: jonas.token })).status, 200);
  });
  // @relation(US-249, scope=range_end)
});
// @relation(US-249, scope=range_end)
