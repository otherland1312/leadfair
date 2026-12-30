// @relation(US-261, US-248-AC4, US-248-AC5, scope=file)
// Teams channel cards and Teams addresses through the real app, Postgres (RLS
// forced), graphile-worker, the signal dispatcher and a mock Workflows server (tests/teams/mock-workflows.ts);
// no Microsoft call. The top-lead producer runs as the accounts sync hook calls it (emitTopLead).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { SignalInput } from "@leadfair/domain";
import { harness, type Harness } from "../helpers/harness.ts";
import { registerTeamsJobs, TeamsSignalChannel, type TeamsService } from "../../apps/api/src/teams/delivery.ts";
import { emitTopLead, topLeadSignal } from "../../apps/api/src/teams/top-lead.ts";
import { MAX_CARD_BYTES } from "../../apps/api/src/teams/cards.ts";
import { cardOf, cardText, MockWorkflows } from "./mock-workflows.ts";

const EGRESS = { allowHttp: true, allowPrivate: true, extraHosts: ["127.0.0.1"], timeoutMs: 3_000 };
const POLICY = { baseMs: 100, factor: 2, capMs: 400, jitter: 0, windowPosts: 3, windowMs: 2_500, retryAfterMs: 300 };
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

/** visitor values that must never leave in a card */
const VISITOR = {
  firstName: "Maximilian",
  lastName: "Geheimnisvoll",
  email: "max.geheim@visitor-mail.de",
  phone: "+49 170 9988776",
  note: "Budget 250k, wants discount",
};
async function conversation(ws: Ws, company: string, over: Record<string, unknown> = {}) {
  const l = h.lead(ws.eventId, {
    contact: {
      firstName: VISITOR.firstName,
      lastName: VISITOR.lastName,
      email: `${randomUUID().slice(0, 4)}.${VISITOR.email}`,
      phone: VISITOR.phone,
      company,
    },
    notes: VISITOR.note,
    ...over,
  });
  const r = await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
  assert.equal(r.status, 200, r.text);
  return l.id as string;
}
async function setRating(ws: Ws, leadId: string, rating: string | null) {
  await h.db.command(sys(ws), (tx) =>
    tx.q("update lead set rating = $3 where tenant_id = $1 and id = $2", [ws.tenantId, leadId, rating]),
  );
}
async function addChannel(
  ws: Ws,
  o: {
    cardTypes?: string[];
    eventId?: string | null;
    language?: "de" | "en";
    token?: string;
    digestTime?: string;
    mentions?: boolean;
  } = {},
) {
  const f = wf.flow();
  const r = await h.call("POST", "/api/teams/channels", {
    token: o.token ?? ws.ownerToken,
    body: {
      name: "Messe-Team",
      eventId: o.eventId === undefined ? ws.eventId : o.eventId,
      url: f.url,
      cardTypes: o.cardTypes ?? ["top_lead", "help", "handover", "key_account", "digest"],
      language: o.language ?? "en",
      ...(o.digestTime ? { digestTime: o.digestTime } : {}),
      ...(o.mentions !== undefined ? { mentions: o.mentions } : {}),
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
  if (name)
    await h.db
      .command(sys(ws), (tx) => tx.q("update app_user set display_name = $2 where id = $1", [r.json.userId, name]))
      .catch(async () => h.owner.query("update app_user set display_name = $2 where id = $1", [r.json.userId, name]));
  return r.json.userId as string;
}
const posts = (ws: Ws, channelId: string) =>
  h.db.read(
    ws.tenantId,
    async (q) =>
      (
        await q.query(
          "select kind, status, attempts, http_status, last_error, merged_into, bytes from teams_post where channel_id = $1 order by seq",
          [channelId],
        )
      ).rows,
  );
const chan = async (ws: Ws, channelId: string) =>
  (await h.call("GET", "/api/teams/channels", { token: ws.ownerToken })).json.channels.find(
    (c: any) => c.id === channelId,
  );
/** no visitor data anywhere in what the flow received */
function pointerOnly(raws: string[]) {
  const all = raws.join("\n");
  for (const v of [
    VISITOR.firstName,
    VISITOR.lastName,
    "visitor-mail.de",
    "170 9988776",
    "9988776",
    "Budget 250k",
    "discount",
    "marketingEmail",
    "noticeVersion",
    "consent",
    "score",
  ])
    assert.ok(!all.includes(v), `no visitor value or field in a card: ${v}`);
}

// @relation(US-261, scope=range_start)
describe("Teams channel cards (Workflows webhook, pointer only)", () => {
  // @relation(US-261-AC2, scope=range_start)
  test("the flow URL is stored sealed (keyring teams.webhook), shown as its last 6 characters, rotatable and deletable; only Workflows hosts; audited without the URL", async () => {
    const ws = await h.workspace("TmsUrl");
    const base = { name: "Sales", eventId: null, cardTypes: ["top_lead"], language: "de" };
    const refused = async (url: string, reason: string) => {
      const r = await h.call("POST", "/api/teams/channels", { token: ws.ownerToken, body: { ...base, url } });
      assert.equal(r.status, 422, `${url}: ${r.text}`);
      assert.equal(r.json.reason, reason, url);
    };
    await refused("https://evil.example.com/workflows/abc/triggers/manual/paths/invoke?sig=x", "host_not_allowed");
    await refused("https://kessler.webhook.office.com/webhookb2/abc", "office_connector");
    await refused(
      "https://prod-12.westeurope.logic.azure.com/workflows/abc/triggers/manual/paths/invoke",
      "not_a_workflow",
    );
    await refused("http://169.254.169.254/workflows/abc/triggers/manual/paths/invoke?sig=x", "host_not_allowed");
    const real =
      "https://prod-12.westeurope.logic.azure.com:443/workflows/0a1b2c3d4e5f/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=TopSecretSig_9xYz42";
    const pp =
      "https://org1a2b.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/9f8e7d/triggers/manual/paths/invoke?api-version=1&sig=Another_Secret_77";
    const c = await h.call("POST", "/api/teams/channels", { token: ws.ownerToken, body: { ...base, url: real } });
    assert.equal(c.status, 201, c.text);
    assert.equal(
      (await h.call("POST", "/api/teams/channels", { token: ws.ownerToken, body: { ...base, url: pp } })).status,
      201,
      "Power Platform environment host accepted",
    );
    assert.equal(c.json.urlTail, "9xYz42", "only the last 6 characters");
    const list = await h.call("GET", "/api/teams/channels", { token: ws.ownerToken });
    assert.ok(
      !list.text.includes("TopSecretSig") && !list.text.includes("logic.azure.com"),
      "the URL never comes back",
    );
    const row = (
      await h.db.read(ws.tenantId, (q) => q.query("select url_sealed from teams_channel where id = $1", [c.json.id]))
    ).rows[0];
    assert.ok(!Buffer.from(row.url_sealed).toString("latin1").includes("TopSecretSig"), "sealed at rest");
    assert.equal(
      await h.keyring.open(ws.tenantId, "teams.webhook", c.json.id, row.url_sealed),
      real,
      "opens with purpose teams.webhook bound to the row",
    );
    await assert.rejects(
      h.keyring.open(ws.tenantId, "teams.webhook", randomUUID(), row.url_sealed),
      "AAD binds the ciphertext to its row",
    );
    // rotate
    const rot = await h.call("PUT", `/api/teams/channels/${c.json.id}/url`, {
      token: ws.ownerToken,
      body: { url: real.replace("TopSecretSig_9xYz42", "NewSecret_rot8Ab") },
    });
    assert.equal(rot.status, 200, rot.text);
    assert.equal(rot.json.urlTail, "rot8Ab");
    assert.equal(
      (
        await h.call("PUT", `/api/teams/channels/${c.json.id}/url`, {
          token: ws.ownerToken,
          body: { url: "https://evil.example.com/x" },
        })
      ).status,
      422,
    );
    // delete
    assert.equal((await h.call("DELETE", `/api/teams/channels/${c.json.id}`, { token: ws.ownerToken })).status, 200);
    assert.equal((await h.call("GET", "/api/teams/channels", { token: ws.ownerToken })).json.channels.length, 1);
    // audited, never with the URL or its signature
    const audit = await h.call("GET", "/api/audit?entity=teams_channel", { token: ws.ownerToken });
    const actions = audit.json.map((a: any) => a.action);
    for (const a of ["teams.channel_created", "teams.channel_url_rotated", "teams.channel_deleted"])
      assert.ok(actions.includes(a), a);
    assert.ok(!audit.text.includes("Secret") && !audit.text.includes("logic.azure.com"), "no URL in the audit trail");
    // scope: a booth member cannot manage; an event manager cannot create a workspace channel
    const em = `em-${randomUUID().slice(0, 6)}@tmsurl.test`;
    await member(ws, em, "event_manager");
    const emTok = await h.login(em);
    assert.equal(
      (await h.call("POST", "/api/teams/channels", { token: emTok, body: { ...base, url: real } })).status,
      403,
      "workspace channel needs owner / admin",
    );
    assert.equal(
      (await h.call("POST", "/api/teams/channels", { token: emTok, body: { ...base, eventId: ws.eventId, url: real } }))
        .status,
      201,
      "event manager: a channel for their event",
    );
    const staff = `bs-${randomUUID().slice(0, 6)}@tmsurl.test`;
    await member(ws, staff);
    assert.equal((await h.call("GET", "/api/teams/channels", { token: await h.login(staff) })).status, 403);
  });
  // @relation(US-261-AC2, scope=range_end)

  // @relation(US-261-AC3, scope=range_start)
  test("a top-rated conversation becomes one card within 60 s: company, rating level, captured by (first name), event, Open in leadfair; no visitor name, e-mail, phone, note, score or consent in the payload", async () => {
    const ws = await h.workspace("TmsTop");
    const f = await addChannel(ws, { language: "en" });
    const capturer = `lisa.schmidt-${randomUUID().slice(0, 4)}@tmstop.test`;
    const lisa = await member(ws, capturer, "booth_staff", "Lisa Schmidt");
    const lead = await conversation(ws, "Müller *Hydraulik* GmbH");
    const warm = await conversation(ws, "Warm KG");
    await h.db.command(sys(ws), (tx) =>
      tx.q("update lead set captured_by_principal = $3 where tenant_id = $1 and id = any($2::uuid[])", [
        ws.tenantId,
        [lead, warm],
        `user:${lisa}`,
      ]),
    );
    await setRating(ws, lead, "hot");
    await setRating(ws, warm, "warm");
    const t0 = Date.now();
    // the accounts sync hook calls emitTopLead after the conversation is persisted; twice = once
    const e1 = await h.db.command(sys(ws), (tx) => emitTopLead(tx, h.jobs, lead));
    const e2 = await h.db.command(sys(ws), (tx) => emitTopLead(tx, h.jobs, lead));
    assert.equal(e1?.created, true);
    assert.equal(e2?.created, false, "one card per conversation");
    assert.equal(await h.db.command(sys(ws), (tx) => topLeadSignal(tx, warm)), null, "warm is not a top lead");
    const [p] = (await h.until(() => (wf.cards(f.id).length ? wf.cards(f.id) : null), 60_000))!;
    assert.ok(p!.at - t0 < 60_000, "within 60 s");
    const txt = cardText(p!);
    assert.match(txt, /Top lead: Müller \\\*Hydraulik\\\* GmbH/, "company (Markdown escaped)");
    assert.match(txt, /Rating: Hot/);
    assert.match(txt, /Captured by: Lisa\b/);
    assert.ok(!txt.includes("Schmidt"), "first name only");
    assert.match(txt, /Event: TmsTop Messe/);
    assert.ok(txt.includes(`[Open in leadfair](${CONSOLE}/leads/${lead})`));
    assert.match(txt, /Open in leadfair for the contact and call today\. Lisa spoke with them\./);
    pointerOnly(wf.posts.filter((x) => x.flow === f.id).map((x) => x.raw));
    // rating switched off: the server score decides (>= 70)
    await h.db.command(sys(ws), (tx) =>
      tx.q("update event set rating = jsonb_set(rating, '{enabled}', 'false') where tenant_id = $1 and id = $2", [
        ws.tenantId,
        ws.eventId,
      ]),
    );
    const scored = await conversation(ws, "Score AG");
    await h.db.command(sys(ws), (tx) =>
      tx.q("update lead set score = 82 where tenant_id = $1 and id = $2", [ws.tenantId, scored]),
    );
    assert.equal((await h.db.command(sys(ws), (tx) => topLeadSignal(tx, scored)))?.kind, "top_lead");
    await h.db.command(sys(ws), (tx) =>
      tx.q("update lead set score = 60 where tenant_id = $1 and id = $2", [ws.tenantId, scored]),
    );
    assert.equal(await h.db.command(sys(ws), (tx) => topLeadSignal(tx, scored)), null);
    // a competitor is never a top lead
    await h.db.command(sys(ws), (tx) =>
      tx.q("update lead set score = 90, contact_type = 'competitor' where tenant_id = $1 and id = $2", [
        ws.tenantId,
        scored,
      ]),
    );
    assert.equal(await h.db.command(sys(ws), (tx) => topLeadSignal(tx, scored)), null);
  });
  // @relation(US-261-AC3, scope=range_end)

  // @relation(US-261-AC4, scope=range_start)
  test("need help: card within 10 s with booth and topic; hand-over: card with company, from and to (first names)", async () => {
    const ws = await h.workspace("TmsHelp");
    assert.equal(
      (await h.call("PATCH", `/api/events/${ws.eventId}`, { token: ws.ownerToken, body: { booth: "B12" } })).status,
      200,
    );
    const f = await addChannel(ws, { language: "de", cardTypes: ["help", "handover"] });
    const helpId = randomUUID();
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "insert into help_request (tenant_id, id, event_id, requester_principal, requester_label, topic, expires_at) values ($1, $2, $3, 'user:x', 'Anna Berger', 'Hydraulik-Frage zu <at>Pumpe</at>', now() + interval '15 minutes')",
        [ws.tenantId, helpId, ws.eventId],
      ),
    );
    const t0 = Date.now();
    await emit(ws, {
      kind: "help",
      eventId: ws.eventId,
      leadId: null,
      sourceId: helpId,
      actorLabel: "Anna Berger",
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    });
    const [help] = (await h.until(() => (wf.cards(f.id).length ? wf.cards(f.id) : null), 10_000))!;
    assert.ok(help!.at - t0 < 10_000, "within 10 s");
    const ht = cardText(help!);
    assert.match(ht, /Hilfe am Stand B12 gebraucht/);
    assert.match(ht, /Anna braucht Hilfe: Hydraulik-Frage zu ‹at›Pumpe‹\/at›/, "topic, no mention tag injection");
    assert.ok(!JSON.stringify(cardOf(help!).msteams).includes("entities"), "no mention entity on a help card");
    // hand-over to Jonas
    const jonas = await member(ws, `jonas-${randomUUID().slice(0, 4)}@tmshelp.test`, "booth_staff", "Jonas Weber");
    const lead = await conversation(ws, "Übergabe AG");
    await emit(ws, {
      kind: "handover",
      eventId: ws.eventId,
      leadId: lead,
      sourceId: `ho-${randomUUID()}`,
      recipients: [jonas],
      actorLabel: "Lisa Schmidt",
    });
    await h.until(() => wf.cards(f.id).length === 2);
    const ho = cardText(wf.cards(f.id)[1]!);
    assert.match(ho, /Übergabe: Übergabe AG/);
    assert.match(ho, /Von Lisa an Jonas\./);
    assert.match(ho, /Jonas übernimmt das Gespräch\./);
    // a top lead is not posted where the channel's card types exclude it
    const tl = await conversation(ws, "Nicht hier GmbH");
    await setRating(ws, tl, "hot");
    await h.db.command(sys(ws), (tx) => emitTopLead(tx, h.jobs, tl));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(wf.cards(f.id).length, 2);
    pointerOnly(wf.posts.filter((x) => x.flow === f.id).map((x) => x.raw));
  });
  // @relation(US-261-AC4, scope=range_end)

  // @relation(US-261-AC5, scope=range_start)
  test("key-account arrival @mentions the owner by Teams address (mention entity); without a Teams address the name is plain text", async () => {
    const ws = await h.workspace("TmsKey");
    const f = await addChannel(ws, { cardTypes: ["key_account"] });
    const owner = await member(ws, `jw-${randomUUID().slice(0, 4)}@tmskey.test`, "event_manager", "Jonas Weber");
    assert.equal(
      (
        await h.call("PUT", `/api/teams/addresses/${owner}`, {
          token: ws.ownerToken,
          body: { teamsAddress: "Jonas.Weber@Kessler.onmicrosoft.com" },
        })
      ).status,
      200,
    );
    const lead = await conversation(ws, "Key Account GmbH");
    await emit(ws, {
      kind: "key_account",
      eventId: ws.eventId,
      leadId: lead,
      sourceId: "acc-1",
      dedupeKey: `key_account:acc-1:${ws.eventId}:2026-12-01`,
      recipients: [owner],
      actorLabel: "Lisa",
    });
    const [p] = (await h.until(() => (wf.cards(f.id).length ? wf.cards(f.id) : null)))!;
    const card = cardOf(p!);
    assert.deepEqual(card.msteams.entities, [
      {
        type: "mention",
        text: "<at>Jonas Weber</at>",
        mentioned: { id: "jonas.weber@kessler.onmicrosoft.com", name: "Jonas Weber" },
      },
    ]);
    assert.match(cardText(p!), /<at>Jonas Weber<\/at>, your account is at the booth now, with Lisa\./);
    // owner without a Teams address: plain name, no entity
    assert.equal(
      (await h.call("PUT", `/api/teams/addresses/${owner}`, { token: ws.ownerToken, body: { teamsAddress: false } }))
        .status,
      200,
    );
    await emit(ws, {
      kind: "key_account",
      eventId: ws.eventId,
      leadId: lead,
      sourceId: "acc-2",
      dedupeKey: `key_account:acc-2:${ws.eventId}:2026-12-01`,
      recipients: [owner],
      actorLabel: "Lisa",
    });
    await h.until(() => wf.cards(f.id).length === 2);
    const plain = wf.cards(f.id)[1]!;
    assert.equal(cardOf(plain).msteams.entities, undefined);
    assert.match(cardText(plain), /^Jonas Weber, your account is at the booth now/m);
    pointerOnly(wf.posts.filter((x) => x.flow === f.id).map((x) => x.raw));
  });
  // @relation(US-261-AC5, scope=range_end)

  // @relation(US-261-AC6, US-356, scope=range_start)
  test("evening summary at the event day's end time: team totals only; per-person counts only with the switch on", async () => {
    const ws = await h.workspace("TmsDay");
    const tz = "Europe/Berlin";
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(new Date())
        .map((p) => [p.type, p.value]),
    );
    const today = `${parts.year}-${parts.month}-${parts.day}`;
    const mins = Math.max(0, Number(parts.hour) * 60 + Number(parts.minute) - 1);
    const at = `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
    assert.equal(
      (
        await h.call("PATCH", `/api/events/${ws.eventId}`, {
          token: ws.ownerToken,
          body: { startsOn: today, endsOn: today, timeZone: tz },
        })
      ).status,
      200,
    );
    const later = await addChannel(ws, { cardTypes: ["digest"], digestTime: "23:59" });
    const f = await addChannel(ws, { cardTypes: ["digest"], digestTime: at, language: "en" });
    const a = await conversation(ws, "Eins AG");
    const b = await conversation(ws, "Zwei AG");
    await conversation(ws, "Drei AG");
    await setRating(ws, a, "hot");
    await setRating(ws, b, "warm");
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "insert into help_request (tenant_id, id, event_id, requester_principal, requester_label, expires_at) values ($1, $2, $3, 'user:x', 'Anna', now() + interval '15 minutes')",
        [ws.tenantId, randomUUID(), ws.eventId],
      ),
    );
    const r1 = await svc.tenantTick(ws.tenantId);
    const r2 = await svc.tenantTick(ws.tenantId);
    assert.equal(r1.digests, at <= "23:58" ? 1 : r1.digests, "one summary due (the 23:59 channel is not)");
    assert.equal(r2.digests, 0, "once per channel, event and day");
    const [p] = (await h.until(() => (wf.cards(f.id).length ? wf.cards(f.id) : null)))!;
    const txt = cardText(p!);
    assert.match(
      txt,
      new RegExp(
        `Booth summary: TmsDay Messe, ${new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${today}T12:00:00Z`)).replace(",", "")}`,
      ),
    );
    assert.match(txt, /Conversations: 3/);
    assert.match(txt, /· Hot: 1/);
    assert.match(txt, /· Warm: 1/);
    assert.match(txt, /Help requests: 1/);
    assert.match(txt, /Hand-overs: 0/);
    assert.match(txt, /Key-account arrivals: 0/);
    assert.ok(!/Per person/.test(txt), "no per-person counts unless switched on");
    assert.equal(wf.cards(later.id).length, 0);
    pointerOnly([p!.raw]);
    // Switched on (owner, with a note): per-person counts appear in the next summary
    assert.equal(
      (
        await h.call("PUT", "/api/privacy/analytics-setting", {
          token: ws.ownerToken,
          body: { perPerson: true, note: "Betriebsvereinbarung 2026-11-01" },
        })
      ).status,
      200,
    );
    const card = await svc.digestCard(ws.tenantId, ws.eventId, today, "en");
    assert.ok(card && card.kind === "digest" && card.perPerson && card.perPerson.length >= 1);
  });
  // @relation(US-261-AC6, US-356, scope=range_end)

  // @relation(US-261-AC7, scope=range_start)
  test("delivery: retry with backoff after 5xx, Retry-After on 429, dead letter after the last attempt; cards <= 28 KB; at most N posts per window (excess queued); queued top leads merge into one 'N more top leads' card", async () => {
    const ws = await h.workspace("TmsDel");
    const f = await addChannel(ws, { cardTypes: ["top_lead", "help", "handover"] });
    // 503 then 429 (Retry-After 1 s) then accepted
    wf.script(f.id, { status: 503 }, { status: 429, headers: { "retry-after": "1" } });
    const lead = await conversation(ws, "Retry GmbH");
    await setRating(ws, lead, "hot");
    await h.db.command(sys(ws), (tx) => emitTopLead(tx, h.jobs, lead));
    await h.until(() => wf.cards(f.id).length === 1, 15_000);
    const tries = wf.posts.filter((x) => x.flow === f.id);
    assert.deepEqual(
      tries.map((x) => x.status),
      [503, 429, 202],
    );
    assert.ok(tries[2]!.at - tries[1]!.at >= 900, "waited for Retry-After");
    const ps = (await h.until(async () => {
      const r = await posts(ws, f.channelId);
      return r[0]?.status === "sent" ? r : null;
    }))!;
    assert.deepEqual(
      ps.map((x) => [x.status, x.attempts]),
      [["sent", 2]],
      "429 is not counted as an attempt",
    );
    assert.ok(ps[0].bytes > 0 && ps[0].bytes <= MAX_CARD_BYTES);
    assert.equal((await chan(ws, f.channelId)).consecutiveFailures, 0);

    // rate window (test policy: 3 posts / 2.5 s): pause, queue 4 hand-overs, resume -> 3 at once, the 4th after the window
    const g = await addChannel(ws, { cardTypes: ["handover", "top_lead"] });
    await h.db.command(sys(ws), (tx) =>
      tx.q("update teams_channel set status = 'broken', broken_code = 'test' where tenant_id = $1 and id = $2", [
        ws.tenantId,
        g.channelId,
      ]),
    );
    for (let i = 0; i < 4; i++) {
      const l = await conversation(ws, `Hand ${i} AG`);
      await emit(ws, {
        kind: "handover",
        eventId: ws.eventId,
        leadId: l,
        sourceId: `ho-${randomUUID()}`,
        actorLabel: "Lisa",
      });
    }
    await h.until(async () => (await posts(ws, g.channelId)).length === 4);
    await h.db.command(sys(ws), (tx) => svc.markWorking(tx, g.channelId));
    await h.until(() => wf.cards(g.id).length === 4, 15_000);
    const sent = wf.cards(g.id);
    assert.ok(sent[2]!.at - sent[0]!.at < 2_000, "three at once");
    assert.ok(sent[3]!.at - sent[0]!.at >= 2_400, "the fourth waits for the window");

    // merge: 5 top leads queued while more wait than the window allows -> one card "5 more top leads"
    await h.db.command(sys(ws), (tx) =>
      tx.q("update teams_channel set status = 'broken', broken_code = 'test' where tenant_id = $1 and id = $2", [
        ws.tenantId,
        g.channelId,
      ]),
    );
    const tops: string[] = [];
    for (let i = 0; i < 5; i++) {
      const l = await conversation(ws, `Top ${i} GmbH`);
      await setRating(ws, l, "hot");
      await h.db.command(sys(ws), (tx) => emitTopLead(tx, h.jobs, l));
      tops.push(l);
    }
    await h.until(async () => (await posts(ws, g.channelId)).filter((x) => x.kind === "top_lead").length === 5);
    await new Promise((r) => setTimeout(r, 2_600)); // the window is free again
    await h.db.command(sys(ws), (tx) => svc.markWorking(tx, g.channelId));
    await h.until(() => wf.cards(g.id).length === 5, 15_000);
    const merged = cardText(wf.cards(g.id)[4]!);
    assert.match(merged, /^5 more top leads$/m);
    for (let i = 0; i < 5; i++) assert.ok(merged.includes(`Top ${i} GmbH`), `lists Top ${i}`);
    const tp = (await h.until(async () => {
      const r = (await posts(ws, g.channelId)).filter((x) => x.kind === "top_lead");
      return r.every((x) => x.status === "sent" || x.status === "merged") ? r : null;
    }))!;
    assert.deepEqual(tp.map((x) => x.status).sort(), ["merged", "merged", "merged", "merged", "sent"]);

    // dead letter: 400 (flow refused the card) is not retried
    const d = await addChannel(ws, { cardTypes: ["handover"] });
    wf.script(d.id, { status: 400 });
    const l = await conversation(ws, "Dead AG");
    await emit(ws, {
      kind: "handover",
      eventId: ws.eventId,
      leadId: l,
      sourceId: `ho-${randomUUID()}`,
      actorLabel: "Lisa",
    });
    await h.until(async () => (await posts(ws, d.channelId))[0]?.status === "dead");
    assert.deepEqual(
      (await posts(ws, d.channelId)).map((x) => [x.status, x.http_status, x.last_error]),
      [["dead", 400, "http_400"]],
    );
    pointerOnly(wf.posts.map((x) => x.raw));
  });
  // @relation(US-261-AC7, scope=range_end)

  // @relation(US-261-AC8, scope=range_start)
  test("401/403/404 or 5 failures in a row: channel broken and paused, one warning mail per day to owners/admins, banner count; a successful test card sets it working and sends what waited", async () => {
    const ws = await h.workspace("TmsBrk");
    const admin = `admin-${randomUUID().slice(0, 4)}@tmsbrk.test`;
    await member(ws, admin, "admin");
    const f = await addChannel(ws, { cardTypes: ["handover"] });
    wf.setFallback(f.id, { status: 404 });
    const l1 = await conversation(ws, "Wartet GmbH");
    await emit(ws, {
      kind: "handover",
      eventId: ws.eventId,
      leadId: l1,
      sourceId: `ho-${randomUUID()}`,
      actorLabel: "Lisa",
    });
    await h.until(async () => (await chan(ws, f.channelId)).status === "broken");
    const c = await chan(ws, f.channelId);
    assert.equal(c.brokenCode, "http_404");
    assert.equal((await h.call("GET", "/api/teams/channels", { token: ws.ownerToken })).json.broken, 1, "banner count");
    // the mail: owners and admins, once per day while broken
    await h.until(
      () => h.mail.sent.filter((m) => m.tags?.kind === "teams_broken" && m.tags?.tenant === ws.tenantId).length === 2,
    );
    await svc.tenantTick(ws.tenantId);
    await svc.tenantTick(ws.tenantId);
    const mails = h.mail.sent.filter((m) => m.tags?.kind === "teams_broken" && m.tags?.tenant === ws.tenantId);
    assert.deepEqual(mails.map((m) => m.to).sort(), [admin, ws.ownerEmail].sort());
    assert.match(mails[0]!.text, /flow no longer exists/);
    assert.ok(!mails[0]!.text.includes(f.sig), "no URL in the mail");
    // paused: a new card waits, nothing is posted
    const before = wf.posts.filter((x) => x.flow === f.id).length;
    await emit(ws, {
      kind: "handover",
      eventId: ws.eventId,
      leadId: await conversation(ws, "Wartet auch AG"),
      sourceId: `ho-${randomUUID()}`,
      actorLabel: "Lisa",
    });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(wf.posts.filter((x) => x.flow === f.id).length, before, "paused");
    // the flow is fixed; a test card sets it working and the waiting cards go out
    wf.setFallback(f.id, { status: 202 });
    const t = await h.call("POST", `/api/teams/channels/${f.channelId}/test`, { token: ws.ownerToken });
    assert.equal(t.status, 200, t.text);
    assert.equal(t.json.ok, true);
    assert.equal(t.json.channel.status, "working");
    await h.until(() => wf.cards(f.id).length === 3);
    assert.match(cardText(wf.cards(f.id)[0]!), /leadfair is connected to this channel/);
    assert.ok(cardText(wf.cards(f.id)[0]!).includes("hand-overs"));
    assert.equal((await chan(ws, f.channelId)).status, "working");

    // 5 failures in a row (5xx) -> broken "failures"
    const g = await addChannel(ws, { cardTypes: ["handover"] });
    wf.setFallback(g.id, { status: 500 });
    await emit(ws, {
      kind: "handover",
      eventId: ws.eventId,
      leadId: l1,
      sourceId: `ho-${randomUUID()}`,
      actorLabel: "Lisa",
    });
    await h.until(async () => (await chan(ws, g.channelId)).status === "broken", 20_000);
    const gc = await chan(ws, g.channelId);
    assert.equal(gc.brokenCode, "failures");
    assert.equal(wf.posts.filter((x) => x.flow === g.id).length, 5);
    // a failing test card reports the reason and keeps it broken
    wf.setFallback(g.id, { status: 403 });
    const t2 = await h.call("POST", `/api/teams/channels/${g.channelId}/test`, { token: ws.ownerToken });
    assert.deepEqual(
      [t2.json.ok, t2.json.status, t2.json.reason, t2.json.channel.status],
      [false, 403, "http_403", "broken"],
    );
  });
  // @relation(US-261-AC8, scope=range_end)
});
// @relation(US-261, scope=range_end)

// @relation(US-248, scope=range_start)
describe("Teams addresses", () => {
  // @relation(US-248-AC5, scope=range_start)
  test("GET /api/sync/team-members returns teamsAddress: the sign-in e-mail by default, the set address, or null (no Teams button)", async () => {
    const ws = await h.workspace("TmsAdr");
    const a = `anna-${randomUUID().slice(0, 4)}@tmsadr.test`;
    const b = `ben-${randomUUID().slice(0, 4)}@tmsadr.test`;
    const c = `cleo-${randomUUID().slice(0, 4)}@tmsadr.test`;
    const ua = await member(ws, a);
    const ub = await member(ws, b);
    const uc = await member(ws, c);
    assert.equal(
      (
        await h.call("PUT", `/api/teams/addresses/${ub}`, {
          token: ws.ownerToken,
          body: { teamsAddress: "Ben.Teams@Kessler.onmicrosoft.com" },
        })
      ).status,
      200,
    );
    assert.equal(
      (await h.call("PUT", `/api/teams/addresses/${uc}`, { token: ws.ownerToken, body: { teamsAddress: false } }))
        .status,
      200,
    );
    const r = await h.call("GET", `/api/sync/team-members?event=${ws.eventId}`, { token: await h.login(a) });
    assert.equal(r.status, 200, r.text);
    const by = Object.fromEntries(r.json.members.map((m: any) => [m.userId, m.teamsAddress]));
    assert.deepEqual([by[ua], by[ub], by[uc]], [a, "ben.teams@kessler.onmicrosoft.com", null]);
  });
  // @relation(US-248-AC5, scope=range_end)

  // @relation(US-248-AC4, scope=range_start)
  test("a member's Teams address: default sign-in e-mail; admins set or correct it, the member on the profile; validated as e-mail/UPN; audited", async () => {
    const ws = await h.workspace("TmsAdr2");
    const a = `anna-${randomUUID().slice(0, 4)}@tmsadr2.test`;
    const ua = await member(ws, a);
    const tok = await h.login(a);
    const me = await h.call("GET", "/api/teams/address/me", { token: tok });
    assert.deepEqual([me.json.mode, me.json.teamsAddress], ["default", a]);
    assert.equal(
      (await h.call("PUT", "/api/teams/address/me", { token: tok, body: { teamsAddress: "not an address" } })).status,
      400,
    );
    assert.equal(
      (await h.call("PUT", "/api/teams/address/me", { token: tok, body: { teamsAddress: "anna.teams@tmsadr2.test" } }))
        .json.mode,
      "custom",
      "own address in a sign-in domain of the workspace",
    );
    assert.equal(
      (await h.call("PUT", `/api/teams/addresses/${ua}`, { token: tok, body: { teamsAddress: null } })).status,
      403,
      "colleagues' addresses: admins only",
    );
    const reset = await h.call("PUT", `/api/teams/addresses/${ua}`, {
      token: ws.ownerToken,
      body: { teamsAddress: null },
    });
    assert.deepEqual([reset.json.mode, reset.json.teamsAddress], ["default", a]);
    const list = await h.call("GET", "/api/teams/addresses", { token: ws.ownerToken });
    assert.ok(list.json.find((x: any) => x.userId === ua));
    const audit = (
      await h.call("GET", `/api/audit?entity=membership&entityId=${ua}`, { token: ws.ownerToken })
    ).json.filter((x: any) => x.action === "member.teams_address_set");
    assert.deepEqual(audit.map((x: any) => [x.diff?.mode ?? x.after?.mode ?? null]).length, 2);
  });
  // @relation(US-248-AC4, scope=range_end)
});
// @relation(US-248, scope=range_end)
