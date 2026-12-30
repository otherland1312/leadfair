// Teams channel edge cases (delivery state machine, channel settings, Teams addresses) through
// the real app, Postgres (RLS forced), graphile-worker, the signal dispatcher and the mock Workflows server.
// No Microsoft call. Same wiring as teams.int.test.ts; services with a fixed clock or a failing mail
// provider are built per test.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { SignalInput } from "@leadfair/domain";
import { harness, type Harness } from "../helpers/harness.ts";
import { registerTeamsJobs, TeamsService, TeamsSignalChannel } from "../../apps/api/src/teams/delivery.ts";
import { cardOf, cardText, MockWorkflows } from "./mock-workflows.ts";

const EGRESS = { allowHttp: true, allowPrivate: true, extraHosts: ["127.0.0.1"], timeoutMs: 3_000 };
const POLICY = {
  baseMs: 100,
  factor: 2,
  capMs: 400,
  jitter: 0,
  windowPosts: 25,
  windowMs: 2_500,
  retryAfterMs: 300,
  testCooldownMs: 1_500,
};
const CONSOLE = "http://localhost:8787/console";

let h: Harness;
let svc: TeamsService;
let wf: MockWorkflows;
const channel = new TeamsSignalChannel();
type Ws = Awaited<ReturnType<Harness["workspace"]>>;

before(async () => {
  wf = await new MockWorkflows().start();
  h = await harness({
    worker: false,
    signals: { channels: [channel] },
    app: { teams: { egress: EGRESS, policy: POLICY } },
  });
  svc = registerTeamsJobs({
    db: h.db,
    jobs: h.jobs,
    keyring: h.keyring,
    mail: h.mail,
    mailFrom: "teams@leadfair.test",
    consoleUrl: CONSOLE,
    egress: EGRESS,
    policy: POLICY,
    cron: false,
    channel,
  });
  await h.jobs.start();
});
after(async () => {
  await h?.stop();
  await wf?.stop();
});

const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const emit = (ws: Ws, i: SignalInput) => h.db.command(sys(ws), (tx) => h.signals.emit(tx, i));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function conversation(ws: Ws, company: string) {
  const l = h.lead(ws.eventId, { contact: { firstName: "Max", lastName: "Muster", company } });
  const r = await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
  assert.equal(r.status, 200, r.text);
  return l.id as string;
}
async function addChannel(
  ws: Ws,
  o: {
    cardTypes?: string[];
    language?: "de" | "en";
    digestTime?: string;
    flowOwner?: string;
    hideCapturedBy?: boolean;
    token?: string;
  } = {},
) {
  const f = wf.flow();
  const r = await h.call("POST", "/api/teams/channels", {
    token: o.token ?? ws.ownerToken,
    body: {
      name: `Kanal ${randomUUID().slice(0, 4)}`,
      eventId: ws.eventId,
      url: f.url,
      cardTypes: o.cardTypes ?? ["handover"],
      language: o.language ?? "en",
      ...(o.digestTime ? { digestTime: o.digestTime } : {}),
      ...(o.flowOwner !== undefined ? { flowOwner: o.flowOwner } : {}),
      ...(o.hideCapturedBy !== undefined ? { hideCapturedBy: o.hideCapturedBy } : {}),
    },
  });
  assert.equal(r.status, 201, r.text);
  return { ...f, channelId: r.json.id as string, json: r.json };
}
async function member(ws: Ws, email: string, role = "booth_staff", name?: string) {
  const r = await h.call("POST", "/api/members", {
    token: ws.ownerToken,
    body: { email, role, eventScopes: role === "admin" ? null : [ws.eventId] },
  });
  assert.equal(r.status, 201, r.text);
  if (name) await h.owner.query("update app_user set display_name = $2 where id = $1", [r.json.userId, name]);
  return r.json.userId as string;
}
const posts = (ws: Ws, channelId: string) =>
  h.db.read(
    ws.tenantId,
    async (q) =>
      (
        await q.query(
          "select kind, status, attempts, http_status, last_error, created_at from teams_post where channel_id = $1 order by seq",
          [channelId],
        )
      ).rows,
  );
const chan = async (ws: Ws, channelId: string) =>
  (await h.call("GET", "/api/teams/channels", { token: ws.ownerToken })).json.channels.find(
    (c: any) => c.id === channelId,
  );
const pause = (ws: Ws, channelId: string) =>
  h.db.command(sys(ws), (tx) =>
    tx.q("update teams_channel set status = 'broken', broken_code = 'test' where tenant_id = $1 and id = $2", [
      ws.tenantId,
      channelId,
    ]),
  );
const handover = async (ws: Ws, company = "Hand AG") =>
  emit(ws, {
    kind: "handover",
    eventId: ws.eventId,
    leadId: await conversation(ws, company),
    sourceId: `ho-${randomUUID()}`,
    actorLabel: "Lisa",
  });

// @relation(US-261, scope=range_start)
describe("delivery state machine", () => {
  // @relation(US-261-AC6, scope=range_start)
  test("the evening summary fires for a summary time at or after 18:00 (the default) and still finds its day after midnight", async () => {
    const ws = await h.workspace("TmsEve");
    assert.equal(
      (
        await h.call("PATCH", `/api/events/${ws.eventId}`, {
          token: ws.ownerToken,
          body: { startsOn: "2026-12-01", endsOn: "2026-12-01", timeZone: "Europe/Berlin" },
        })
      ).status,
      200,
    );
    const at1800 = await addChannel(ws, { cardTypes: ["digest"] }); // default 18:00
    const at1900 = await addChannel(ws, { cardTypes: ["digest"], digestTime: "19:00" });
    const at2000 = await addChannel(ws, { cardTypes: ["digest"], digestTime: "20:00" });
    const at2330 = await addChannel(ws, { cardTypes: ["digest"], digestTime: "23:30" });
    assert.equal(at1800.json.digestTime, "18:00");
    const digests = async () =>
      Object.fromEntries(
        (
          await h.db.read(ws.tenantId, (q) =>
            q.query(
              "select channel_id, to_char(day, 'YYYY-MM-DD') as day from teams_post where tenant_id = $1 and kind = 'digest'",
              [ws.tenantId],
            ),
          )
        ).rows.map((r) => [r.channel_id, r.day]),
      );
    const tickAt = (iso: string) =>
      new TeamsService({
        db: h.db,
        jobs: h.jobs,
        keyring: h.keyring,
        egress: EGRESS,
        policy: POLICY,
        clock: { now: () => Date.parse(iso) },
      }).tenantTick(ws.tenantId);
    // 19:45 Berlin on the event day
    const r1 = await tickAt("2026-12-01T18:45:00Z");
    assert.equal(r1.digests, 2);
    let d = await digests();
    assert.equal(d[at1800.channelId], "2026-12-01", "default 18:00 fires");
    assert.equal(d[at1900.channelId], "2026-12-01");
    assert.equal(d[at2000.channelId], undefined, "20:00 not yet");
    // 00:20 Berlin the next day (not an event day any more): the 23:30 window still belongs to Dec 1
    const r2 = await tickAt("2026-12-01T23:20:00Z");
    d = await digests();
    assert.equal(d[at2330.channelId], "2026-12-01", "after midnight: the summary of the day that ended");
    assert.equal(d[at2000.channelId], "2026-12-01");
    assert.equal(r2.digests, 2);
    // once per channel, event and day
    assert.equal((await tickAt("2026-12-01T23:25:00Z")).digests, 0);
  });
  // @relation(US-261-AC6, scope=range_end)

  // @relation(US-261-AC7, scope=range_start)
  test("a dead letter does not stall the cards queued behind it", async () => {
    const ws = await h.workspace("TmsDl");
    const f = await addChannel(ws);
    await pause(ws, f.channelId);
    for (let i = 0; i < 3; i++) await handover(ws, `Dead ${i} AG`);
    await h.until(async () => (await posts(ws, f.channelId)).length === 3);
    wf.script(f.id, { status: 400 });
    const t0 = Date.now();
    await h.db.command(sys(ws), (tx) => svc.markWorking(tx, f.channelId));
    await h.until(() => wf.cards(f.id).length === 2, 5_000);
    assert.ok(Date.now() - t0 < 5_000, "the other cards arrive within seconds");
    // the worker marks a post sent after Teams answered: the mock has the card a moment before that commit (CI nightly
    // 20261205-060254 read 'sending' for the last one), so wait for the posts to leave 'sending'
    await h.until(async () => (await posts(ws, f.channelId)).every((p) => p.status !== "sending"), 5_000);
    assert.deepEqual(
      (await posts(ws, f.channelId)).map((p) => p.status),
      ["dead", "sent", "sent"],
    );
  });
  // @relation(US-261-AC7, scope=range_end)

  // @relation(US-261-AC7, scope=range_start)
  test("a 429 holds the whole channel for Retry-After (new signals and the test card wait); failed test cards have a cooldown", async () => {
    const ws = await h.workspace("TmsThr");
    const f = await addChannel(ws);
    wf.script(f.id, { status: 429, headers: { "retry-after": "2" } });
    await handover(ws, "Eins AG");
    await h.until(() => wf.posts.some((p) => p.flow === f.id && p.status === 429));
    const t429 = wf.posts.find((p) => p.flow === f.id && p.status === 429)!.at;
    // a new signal during the Retry-After period must not POST at once
    await handover(ws, "Zwei AG");
    const test = await h.call("POST", `/api/teams/channels/${f.channelId}/test`, { token: ws.ownerToken });
    assert.equal(test.json.reason, "rate_limited", "the test card respects the pending 429");
    await h.until(() => wf.cards(f.id).length === 2, 10_000);
    const after = wf.posts.filter((p) => p.flow === f.id && p.at > t429);
    assert.ok(
      after.every((p) => p.at - t429 >= 1_900),
      `nothing posted during Retry-After: ${after.map((p) => p.at - t429)}`,
    );
    // cooldown after a failed test card: no second outbound POST
    const g = await addChannel(ws);
    wf.setFallback(g.id, { status: 500 });
    const n0 = wf.posts.filter((p) => p.flow === g.id).length;
    const t1 = await h.call("POST", `/api/teams/channels/${g.channelId}/test`, { token: ws.ownerToken });
    assert.equal(t1.json.ok, false);
    const t2 = await h.call("POST", `/api/teams/channels/${g.channelId}/test`, { token: ws.ownerToken });
    assert.equal(t2.json.reason, "cooldown");
    assert.equal(wf.posts.filter((p) => p.flow === g.id).length, n0 + 1, "one POST only");
    await sleep(1_600);
    assert.equal(
      (await h.call("POST", `/api/teams/channels/${g.channelId}/test`, { token: ws.ownerToken })).json.reason,
      "http_500",
      "after the cooldown",
    );
  });
  // @relation(US-261-AC7, scope=range_end)

  // @relation(US-261-AC8, scope=range_start)
  test("a signal on a paused channel reports 'teams_paused', not 'sent'; the card still waits", async () => {
    const ws = await h.workspace("TmsPsd");
    const f = await addChannel(ws);
    await pause(ws, f.channelId);
    const lead = await conversation(ws, "Paused AG");
    const sig = (id: string) =>
      ({
        signal: {
          id,
          tenantId: ws.tenantId,
          eventId: ws.eventId,
          kind: "handover",
          leadId: lead,
          sourceId: "ho-x",
          dedupeKey: `handover:${id}`,
          recipients: [],
          actorUserId: null,
          actorLabel: "Lisa",
          createdAt: new Date().toISOString(),
          expiresAt: null,
        },
      }) as any;
    assert.deepEqual(await svc.queueSignal(sig(randomUUID())), { status: "skipped", reason: "teams_paused" });
    assert.equal((await posts(ws, f.channelId)).length, 1, "the card waits for the repair");
    // one working channel next to it: sent
    await addChannel(ws);
    const r2 = await svc.queueSignal(sig(randomUUID()));
    assert.equal(r2.status, "sent");
  });
  // @relation(US-261-AC8, scope=range_end)

  // @relation(US-261-AC8, scope=range_start)
  test("a failed warning mail is retried for the missing recipients only; the mail leads with the channel language and names the flow owner, waiting cards and the expiry", async () => {
    const ws = await h.workspace("TmsWm");
    const admin = `admin-${randomUUID().slice(0, 4)}@tmswm.test`;
    await member(ws, admin, "admin");
    const f = await addChannel(ws, { language: "de", flowOwner: "vertrieb-messe@tmswm.test" });
    await pause(ws, f.channelId);
    await handover(ws);
    await handover(ws);
    await h.until(async () => (await posts(ws, f.channelId)).length === 2);
    const sent: { to: string; text: string; subject: string }[] = [];
    let failOnce = true;
    const mail = {
      send: async (m: any) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("smtp down");
        }
        sent.push({ to: m.to, text: m.text, subject: m.subject });
        return { id: "x" };
      },
    };
    const s2 = new TeamsService({
      db: h.db,
      jobs: h.jobs,
      keyring: h.keyring,
      egress: EGRESS,
      policy: POLICY,
      mail: mail as any,
      mailFrom: "t@leadfair.test",
      consoleUrl: CONSOLE,
    });
    await assert.rejects(s2.warnMail(ws.tenantId, f.channelId), /smtp down/);
    assert.equal(await s2.warnMail(ws.tenantId, f.channelId), 2, "the retry mails everybody not mailed yet");
    assert.equal(await s2.warnMail(ws.tenantId, f.channelId), 0, "then nothing until tomorrow");
    assert.deepEqual(sent.map((m) => m.to).sort(), [admin, ws.ownerEmail].sort());
    const text = sent[0]!.text;
    assert.ok(
      text.indexOf("leadfair hat den Teams-Kanal") < text.indexOf("leadfair paused the Teams channel"),
      "German (channel language) first",
    );
    assert.match(text, /vertrieb-messe@tmswm\.test/);
    assert.match(text, /2 Karten warten/);
    assert.match(text, /6 Stunden/);
    assert.match(sent[0]!.subject, /pausiert/);
  });
  // @relation(US-261-AC8, scope=range_end)

  // @relation(US-261-AC7, scope=range_start)
  test("cards waiting on a channel that stays paused expire and are counted; old finished posts are deleted", async () => {
    const ws = await h.workspace("TmsRet");
    const f = await addChannel(ws);
    await pause(ws, f.channelId);
    await h.db.command(sys(ws), async (tx) => {
      await tx.q(
        "insert into teams_post (tenant_id, channel_id, kind, dedupe_key, created_at) values ($1, $2, 'handover', 'sig:old', now() - interval '7 hours')",
        [ws.tenantId, f.channelId],
      );
      await tx.q(
        "insert into teams_post (tenant_id, channel_id, kind, dedupe_key, status, created_at) values ($1, $2, 'test', 'test:old', 'sent', now() - interval '40 days')",
        [ws.tenantId, f.channelId],
      );
    });
    await svc.tenantTick(ws.tenantId);
    const ps = await posts(ws, f.channelId);
    assert.deepEqual(
      ps.map((p) => [p.kind, p.status, p.last_error]),
      [["handover", "skipped", "expired"]],
      "expired while paused; the 40-day-old test post is gone",
    );
    assert.equal((await chan(ws, f.channelId)).dropped, 1, "the console says how many were dropped");
  });
  // @relation(US-261-AC7, scope=range_end)

  // @relation(US-261-AC5, scope=range_start)
  test("members whose access ended are not named or @mentioned", async () => {
    const ws = await h.workspace("TmsExm");
    const f = await addChannel(ws, { cardTypes: ["key_account", "handover"] });
    const owner = await member(ws, `jw-${randomUUID().slice(0, 4)}@tmsexm.test`, "event_manager", "Jonas Weber");
    await h.db.command(sys(ws), (tx) =>
      tx.q("update membership set access_until = now() - interval '1 hour' where tenant_id = $1 and user_id = $2", [
        ws.tenantId,
        owner,
      ]),
    );
    const lead = await conversation(ws, "Key AG");
    await emit(ws, {
      kind: "key_account",
      eventId: ws.eventId,
      leadId: lead,
      sourceId: "acc-1",
      dedupeKey: `key_account:acc-1:${ws.eventId}:x`,
      recipients: [owner],
      actorLabel: "Lisa",
    });
    await emit(ws, {
      kind: "handover",
      eventId: ws.eventId,
      leadId: lead,
      sourceId: `ho-${randomUUID()}`,
      recipients: [owner],
      actorLabel: "Lisa",
    });
    await h.until(() => wf.cards(f.id).length === 2);
    for (const p of wf.cards(f.id)) {
      assert.ok(!cardText(p).includes("Jonas"), cardText(p));
      assert.equal(cardOf(p).msteams.entities, undefined);
    }
  });
  // @relation(US-261-AC5, scope=range_end)
});
// @relation(US-261, scope=range_end)

// @relation(US-261, scope=range_start)
describe("channel settings and console data", () => {
  // @relation(US-261-AC3, scope=range_start)
  test("'Hide who captured' (default off) leaves the capturer out of the cards", async () => {
    const ws = await h.workspace("TmsHid");
    const f = await addChannel(ws, { cardTypes: ["key_account"] });
    assert.equal(f.json.hideCapturedBy, false, "default off");
    const lead = await conversation(ws, "Hidden AG");
    await emit(ws, {
      kind: "key_account",
      eventId: ws.eventId,
      leadId: lead,
      sourceId: "acc-h1",
      dedupeKey: `key_account:acc-h1:${ws.eventId}:x`,
      actorLabel: "Lisa Schmidt",
    });
    await h.until(() => wf.cards(f.id).length === 1);
    assert.match(cardText(wf.cards(f.id)[0]!), /with Lisa/);
    const p = await h.call("PATCH", `/api/teams/channels/${f.channelId}`, {
      token: ws.ownerToken,
      body: { hideCapturedBy: true },
    });
    assert.equal(p.status, 200, p.text);
    assert.equal(p.json.hideCapturedBy, true);
    await emit(ws, {
      kind: "key_account",
      eventId: ws.eventId,
      leadId: lead,
      sourceId: "acc-h2",
      dedupeKey: `key_account:acc-h2:${ws.eventId}:x`,
      actorLabel: "Lisa Schmidt",
    });
    await h.until(() => wf.cards(f.id).length === 2);
    assert.ok(!cardText(wf.cards(f.id)[1]!).includes("Lisa"), cardText(wf.cards(f.id)[1]!));
    const audit = (
      await h.call("GET", `/api/audit?entity=teams_channel&entityId=${f.channelId}`, { token: ws.ownerToken })
    ).json;
    assert.ok(audit.some((a: any) => a.action === "teams.channel_updated"));
  });
  // @relation(US-261-AC3, scope=range_end)

  // @relation(US-261-AC9, scope=range_start)
  test("the flow owner is recorded and shown; the channel says when that person has left the workspace", async () => {
    const ws = await h.workspace("TmsOwn");
    const sara = `sara-${randomUUID().slice(0, 4)}@tmsown.test`;
    const uid = await member(ws, sara, "admin", "Sara Yilmaz");
    const f = await addChannel(ws, { flowOwner: sara.toUpperCase() });
    assert.equal(f.json.flowOwner, sara.toUpperCase());
    assert.equal(f.json.flowOwnerLeft, false);
    assert.equal(f.json.flowOwnerIsMember, true, "a person's account: the console suggests a co-owner");
    const svcAcc = await addChannel(ws, { flowOwner: "Service-Konto vertrieb-messe@tmsown.test" });
    assert.equal(svcAcc.json.flowOwnerLeft, false, "a service account that is no member is fine");
    assert.equal((await h.call("DELETE", `/api/members/${uid}`, { token: ws.ownerToken })).status, 200);
    assert.equal((await chan(ws, f.channelId)).flowOwnerLeft, true);
    assert.equal((await chan(ws, svcAcc.channelId)).flowOwnerLeft, false);
    const p = await h.call("PATCH", `/api/teams/channels/${f.channelId}`, {
      token: ws.ownerToken,
      body: { flowOwner: "vertrieb-messe@tmsown.test" },
    });
    assert.deepEqual([p.json.flowOwner, p.json.flowOwnerLeft], ["vertrieb-messe@tmsown.test", false]);
  });
  // @relation(US-261-AC9, scope=range_end)

  // @relation(US-261-AC9, scope=range_start)
  test("after a test card the admin confirms 'I see it in Teams': 'Delivered to Microsoft' vs 'Confirmed visible'; reset when the URL changes or the channel breaks; 'no highlight' switches mentions off", async () => {
    const ws = await h.workspace("TmsCnf");
    const f = await addChannel(ws, { cardTypes: ["key_account"] });
    assert.equal(f.json.confirmedAt, null);
    assert.equal(
      (
        await h.call("POST", `/api/teams/channels/${f.channelId}/confirm`, {
          token: ws.ownerToken,
          body: { visible: true },
        })
      ).status,
      409,
      "nothing delivered yet",
    );
    const t = await h.call("POST", `/api/teams/channels/${f.channelId}/test`, { token: ws.ownerToken });
    assert.equal(t.json.ok, true);
    assert.equal(t.json.mention, true, "the test card carried a sample @mention of the sender");
    const testCard = wf.cards(f.id).at(-1)!;
    assert.equal(cardOf(testCard).msteams.entities[0].mentioned.id, ws.ownerEmail.toLowerCase());
    const c = await h.call("POST", `/api/teams/channels/${f.channelId}/confirm`, {
      token: ws.ownerToken,
      body: { visible: true, mentionWorks: false },
    });
    assert.equal(c.status, 200, c.text);
    assert.ok(c.json.confirmedAt);
    assert.equal(c.json.mentions, false, "mention not highlighted: plain names from now on");
    const rot = await h.call("PUT", `/api/teams/channels/${f.channelId}/url`, {
      token: ws.ownerToken,
      body: { url: wf.flow().url },
    });
    assert.equal(rot.json.confirmedAt, null, "a new URL needs a new confirmation");
    await h.call("POST", `/api/teams/channels/${f.channelId}/test`, { token: ws.ownerToken });
    assert.equal(
      (
        await h.call("POST", `/api/teams/channels/${f.channelId}/confirm`, {
          token: ws.ownerToken,
          body: { visible: true },
        })
      ).status,
      200,
    );
    await h.db.command(sys(ws), (tx) => svc.markBroken(tx, f.channelId, "http_401", "http_401"));
    assert.equal((await chan(ws, f.channelId)).confirmedAt, null, "broken: not confirmed any more");
    const audit = (
      await h.call("GET", `/api/audit?entity=teams_channel&entityId=${f.channelId}`, { token: ws.ownerToken })
    ).json;
    assert.ok(audit.some((a: any) => a.action === "teams.channel_confirmed"));
  });
  // @relation(US-261-AC9, scope=range_end)

  // @relation(US-261-AC4, scope=range_start)
  test("help and key-account cards carry a 'Chat with …' button to the colleague's Teams address and the help time", async () => {
    const ws = await h.workspace("TmsBtn");
    assert.equal(
      (
        await h.call("PATCH", `/api/events/${ws.eventId}`, {
          token: ws.ownerToken,
          body: { booth: "7-410", timeZone: "Europe/Berlin" },
        })
      ).status,
      200,
    );
    const f = await addChannel(ws, { cardTypes: ["help"], language: "de" });
    const mia = await member(ws, `mia-${randomUUID().slice(0, 4)}@tmsbtn.test`, "booth_staff", "Mia Schulz");
    assert.equal(
      (
        await h.call("PUT", `/api/teams/addresses/${mia}`, {
          token: ws.ownerToken,
          body: { teamsAddress: "mia.schulz@tmsbtn.test" },
        })
      ).status,
      200,
    );
    const helpId = randomUUID();
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "insert into help_request (tenant_id, id, event_id, requester_principal, requester_user_id, requester_label, topic, created_at, expires_at) values ($1, $2, $3, $4, $5, 'Mia Schulz', 'Hydraulik', now(), now() + interval '15 minutes')",
        [ws.tenantId, helpId, ws.eventId, `user:${mia}`, mia],
      ),
    );
    await emit(ws, {
      kind: "help",
      eventId: ws.eventId,
      leadId: null,
      sourceId: helpId,
      actorLabel: "Mia Schulz",
      actorUserId: mia,
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    });
    await h.until(() => wf.cards(f.id).length === 1);
    const c = cardOf(wf.cards(f.id)[0]!);
    assert.deepEqual(c.actions, [
      {
        type: "Action.OpenUrl",
        title: "Chat mit Mia",
        url: "https://teams.microsoft.com/l/chat/0/0?users=mia.schulz%40tmsbtn.test",
      },
    ]);
    const fmt = (ms: number) =>
      new Intl.DateTimeFormat("de-DE", {
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZone: "Europe/Berlin",
      }).format(new Date(ms));
    const shown = /(\d\d:\d\d) · 15 Min\. offen/.exec(cardText(wf.cards(f.id)[0]!))?.[1];
    assert.ok(
      shown && [fmt(Date.now()), fmt(Date.now() - 60_000)].includes(shown),
      `the request time in the event's zone: ${shown}`,
    );
    assert.match(cardText(wf.cards(f.id)[0]!), /oder Mia anrufen\./);
  });
  // @relation(US-261-AC4, scope=range_end)
});
// @relation(US-261, scope=range_end)

// @relation(US-248, scope=range_start)
describe("Teams addresses", () => {
  // @relation(US-248-AC4, scope=range_start)
  test("a member sets their own address only to their sign-in e-mail or within a sign-in domain of the workspace, unique among members; admins set any; every change audited", async () => {
    const ws = await h.workspace("TmsSelf");
    const a = `anna-${randomUUID().slice(0, 4)}@tmsself.test`;
    const b = `ben-${randomUUID().slice(0, 4)}@tmsself.test`;
    const ua = await member(ws, a);
    const ub = await member(ws, b);
    const tok = await h.login(a);
    const put = (body: unknown, token = tok, path = "/api/teams/address/me") => h.call("PUT", path, { token, body });
    let r = await put({ teamsAddress: "anna.teams@tmsself.test" });
    assert.equal(r.status, 200, r.text);
    r = await put({ teamsAddress: "ceo@kessler.example" });
    assert.equal(r.status, 403, r.text);
    assert.equal(r.json.error, "teams_address_needs_admin");
    r = await put({ teamsAddress: b.toUpperCase() });
    assert.equal(r.status, 409, "a colleague's address");
    assert.equal(r.json.error, "teams_address_taken");
    r = await put({ teamsAddress: "anna.teams@tmsself.test" }, ws.ownerToken, `/api/teams/addresses/${ub}`);
    assert.equal(r.status, 409, "admins too: unique");
    r = await put({ teamsAddress: "anna@kessler.onmicrosoft.com" }, ws.ownerToken, `/api/teams/addresses/${ua}`);
    assert.equal(r.status, 200, "an admin may set any address");
    assert.equal((await put({ teamsAddress: null })).status, 200, "back to the sign-in e-mail");
    assert.equal((await put({ teamsAddress: false })).status, 200);
    const audit = (
      await h.call("GET", `/api/audit?entity=membership&entityId=${ua}`, { token: ws.ownerToken })
    ).json.filter((x: any) => x.action === "member.teams_address_set");
    assert.equal(audit.length, 4, "every change audited (refusals change nothing)");
  });
  // @relation(US-248-AC4, scope=range_end)

  // @relation(US-248-AC4, scope=range_start)
  test("'Replace domain for all defaults': members on the sign-in default get the same name in the Teams domain; set addresses stay", async () => {
    const ws = await h.workspace("TmsDom");
    const a = `anna-${randomUUID().slice(0, 4)}@tmsdom.test`;
    const b = `ben-${randomUUID().slice(0, 4)}@tmsdom.test`;
    const ua = await member(ws, a);
    const ub = await member(ws, b);
    assert.equal(
      (
        await h.call("PUT", `/api/teams/addresses/${ub}`, {
          token: ws.ownerToken,
          body: { teamsAddress: "ben.custom@tmsdom.onmicrosoft.com" },
        })
      ).status,
      200,
    );
    const staff = await h.login(a);
    assert.equal(
      (
        await h.call("POST", "/api/teams/addresses/replace-domain", {
          token: staff,
          body: { from: "tmsdom.test", to: "tmsdom.onmicrosoft.com" },
        })
      ).status,
      403,
    );
    const r = await h.call("POST", "/api/teams/addresses/replace-domain", {
      token: ws.ownerToken,
      body: { from: "tmsdom.test", to: "TmsDom.onmicrosoft.com" },
    });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.changed >= 2, "anna and the owner");
    const list = Object.fromEntries(
      (await h.call("GET", "/api/teams/addresses", { token: ws.ownerToken })).json.map((x: any) => [x.userId, x]),
    );
    assert.deepEqual(
      [list[ua].mode, list[ua].teamsAddress],
      ["custom", a.replace("@tmsdom.test", "@tmsdom.onmicrosoft.com")],
    );
    assert.equal(list[ub].teamsAddress, "ben.custom@tmsdom.onmicrosoft.com", "a set address stays");
    const audit = (await h.call("GET", `/api/audit?entity=membership&entityId=${ua}`, { token: ws.ownerToken })).json;
    assert.ok(audit.some((x: any) => x.action === "member.teams_address_set"));
  });
  // @relation(US-248-AC4, scope=range_end)
});
// @relation(US-248, scope=range_end)
