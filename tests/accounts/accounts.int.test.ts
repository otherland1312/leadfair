// @relation(US-210, US-229, scope=file)
// Recognise an existing customer and the key-account arrival alert, end to end: the
// sync write path enqueues account.match, the job matches the company against the demo CRM's accounts (same
// semantics as the HubSpot / Salesforce connectors, which have their own unit tests), resolves the owner (24 h cache),
// applies the key-account rule and emits one key_account signal per account, event and day; the push channel (mock
// provider) and the owner e-mail channel (memory mail) deliver it. Real Postgres (RLS forced) and graphile-worker.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { harness, type Harness, TEST_HASH_SECRET } from "../helpers/harness.ts";
import { member, NoteDevice } from "../sync/sync-helpers.ts";
import { MockPushProvider } from "../../apps/api/src/push/mock.ts";
import { PushChannel } from "../../apps/api/src/push/channel.ts";
import { OwnerMailChannel } from "../../apps/api/src/accounts/mail-channel.ts";
import { MemoryMailProvider } from "../../apps/api/src/followup/mail.ts";
import { registerBoothJobs } from "../../apps/api/src/signals/routes.ts";
import { signalsMaintenance } from "../../apps/api/src/signals/maintenance.ts";
import { keyAccountOwnerResolver } from "../../apps/api/src/accounts/owner-resolver.ts";
import { registerTopLeadEmitter } from "../../apps/api/src/signals/hooks.ts";

const provider = new MockPushProvider();
const mail = new MemoryMailProvider();
const CONSOLE = "https://app.leadfair.test/console";
let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Member = Awaited<ReturnType<typeof member>>;

before(async () => {
  h = await harness({
    worker: false,
    service: { mail, consoleUrl: CONSOLE },
    signals: {
      channels: [
        new PushChannel(() => ({ db: h.db, provider })),
        new OwnerMailChannel(() => ({
          db: h.db,
          mail,
          mailFrom: "alerts@leadfair.test",
          publicUrl: "https://app.leadfair.test",
          hashSecret: TEST_HASH_SECRET,
        })),
      ],
      retry: { baseMs: 100, factor: 2, capMs: 400, jitter: 0, maxAttempts: 4 },
    },
  });
  registerBoothJobs({ db: h.db, jobs: h.jobs, crm: h.crm, maintenanceCron: false });
  await h.jobs.start();
});
after(async () => h?.stop());

const uid = (m: Member) => m.ref.slice(5);
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const q1 = async (ws: Ws, sql: string, args: unknown[] = []) =>
  (await h.db.read(ws.tenantId, (q) => q.query(sql, args))).rows;
const accountRow = (ws: Ws, leadId: string) =>
  h.until(
    async () => (await q1(ws, "select * from lead_account where lead_id = $1", [leadId]))[0] ?? null,
    10_000,
  ) as Promise<any>;
const keySignals = (ws: Ws) => q1(ws, "select * from booth_signal where kind = 'key_account' order by created_at");
async function seed(ws: Ws, body: unknown) {
  const r = await h.call("POST", "/api/dev/fake-crm/accounts", { token: ws.ownerToken, body });
  assert.equal(r.status, 200, r.text);
}
const match = (ws: Ws, token: string, q: Record<string, string>) =>
  h.call("GET", `/api/accounts/match?${new URLSearchParams({ event: ws.eventId, ...q })}`, { token });

// @relation(US-210, scope=range_start)
describe("recognise an existing customer", () => {
  let ws: Ws;
  let anna: Member;
  let jonas: Member;
  const dA = new NoteDevice();
  before(async () => {
    ws = await h.workspace("Acct");
    anna = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "anna");
    jonas = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "jonas");
    await h.owner.query("update app_user set display_name = 'Jonas Weber' where id = $1", [uid(jonas)]);
    const many = Array.from({ length: 260 }, (_, i) => ({
      id: `bulk${i}`,
      name: `Bulk ${i} GmbH`,
      domain: `bulk${i}.example`,
      ownerId: i % 2 ? "o-jonas" : "o-petra",
      lastActivityAt: new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString(),
      fields: { type: i < 30 ? "KEY" : "OTHER" },
    }));
    await seed(ws, {
      reset: true,
      accounts: [
        {
          id: "a-mueller",
          name: "Müller Hydraulik GmbH",
          domain: "mueller-hydraulik.de",
          ownerId: "o-jonas",
          lastActivityAt: "2026-11-30T10:00:00Z",
          fields: { type: "KEY" },
        },
        {
          id: "a-schmidt",
          name: "Schmidt Antriebe AG",
          domain: "schmidt-antriebe.de",
          ownerId: "o-petra",
          lastActivityAt: "2026-11-29T10:00:00Z",
          fields: { type: "OTHER" },
        },
        { id: "a-mail", name: "Gmail Pseudo Corp", domain: "gmail.com", ownerId: "o-petra" },
        { id: "a-noown", name: "Ohne Besitzer KG", domain: "ohne-besitzer.de", ownerId: null },
        ...many,
      ],
      owners: [
        { id: "o-jonas", name: "Jonas Weber", email: jonas.email },
        { id: "o-petra", name: "Petra Schulz", email: "petra.schulz@crm-owner.example" },
      ],
    });
  });

  // @relation(US-210-AC1, scope=range_start)
  test("online, a CRM account match shows the label (account + owner) within 3 s", async () => {
    const t0 = Date.now();
    const r = await match(ws, anna.token, { company: "Müller Hydraulik GmbH", email: "k.kunde@mueller-hydraulik.de" });
    assert.equal(r.status, 200, r.text);
    assert.ok(Date.now() - t0 < 3_000, `${Date.now() - t0} ms`);
    assert.deepEqual(r.json, {
      status: "matched",
      reason: null,
      accountName: "Müller Hydraulik GmbH",
      ownerName: "Jonas Weber",
      keyAccount: true,
    });
  });
  // @relation(US-210-AC1, scope=range_end)

  // @relation(US-210-AC4, scope=range_start)
  test("matching by e-mail domain and by normalised company name, scored with the ER scorer; below the threshold no label; free-mail domains never match by domain alone", async () => {
    // domain alone (no company typed yet)
    assert.equal(
      (await match(ws, anna.token, { email: "einkauf@schmidt-antriebe.de" })).json.accountName,
      "Schmidt Antriebe AG",
    );
    // name alone, case and spacing: found, but without an anchor only a question ("Possible customer: X?")
    assert.deepEqual(
      [
        (await match(ws, anna.token, { company: "SCHMIDT ANTRIEBE" })).json.status,
        (await match(ws, anna.token, { company: "SCHMIDT ANTRIEBE" })).json.ownerName,
      ],
      ["possible", null],
    );
    // the same name with another legal form may be another company: the scorer keeps it below the threshold
    assert.equal((await match(ws, anna.token, { company: "Schmidt Antriebe GmbH" })).json.status, "none");
    // a similar but different name: candidate found by token, scored below the threshold
    const weak = (await match(ws, anna.token, { company: "Schmidt Antriebe Logistik" })).json;
    assert.deepEqual([weak.status, weak.accountName], ["none", null]);
    assert.ok(["below_threshold", "no_candidate"].includes(weak.reason), weak.reason);
    // a free-mail address never matches by its domain, even when a CRM account carries that domain
    const free = (await match(ws, anna.token, { email: "visitor@gmail.com" })).json;
    assert.deepEqual([free.status, free.accountName], ["none", null]);
    // name + different company domain (a namesake): no match
    assert.equal(
      (await match(ws, anna.token, { company: "Müller Hydraulik GmbH", email: "x@other-mueller.com" })).json.status,
      "none",
    );
    // booth staff of another event cannot ask
    const hall2 = (
      await h.call("POST", "/api/events", {
        token: ws.ownerToken,
        body: { slug: "h2", name: "Hall 2", questionnaire: { id: "q", title: "Q", questions: [] } },
      })
    ).json.id;
    const other = await member(h, ws.ownerToken, "booth_staff", [hall2], "other");
    assert.equal((await match(ws, other.token, { company: "Müller Hydraulik GmbH" })).status, 403);
  });
  // @relation(US-210-AC4, scope=range_end)

  // @relation(US-210-AC5, scope=range_start)
  test("the owner is resolved to display name and e-mail and cached per event for 24 h", async () => {
    const rows = await q1(
      ws,
      "select owner_ref, display_name, email, event_id from account_owner where owner_ref = 'o-jonas'",
    );
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].display_name, rows[0].email, rows[0].event_id], ["Jonas Weber", jonas.email, ws.eventId]);
    // the CRM forgets the owner: the cached name still shows (one small request on a weak hall network)
    await seed(ws, { owners: [{ id: "o-jonas", name: "Renamed", email: jonas.email }] });
    assert.equal(
      (await match(ws, anna.token, { company: "Müller Hydraulik GmbH", email: "k@mueller-hydraulik.de" })).json
        .ownerName,
      "Jonas Weber",
    );
    // older than 24 h: deleted by the maintenance sweep, then fetched again
    await h.db.command(sys(ws), (tx) =>
      tx.q("update account_owner set fetched_at = now() - interval '25 hours' where tenant_id = $1", [ws.tenantId]),
    );
    await signalsMaintenance(h.db, { tenants: [ws.tenantId] });
    assert.equal((await q1(ws, "select count(*)::int as n from account_owner")).at(0)!.n, 0);
    assert.equal(
      (await match(ws, anna.token, { company: "Müller Hydraulik GmbH", email: "k@mueller-hydraulik.de" })).json
        .ownerName,
      "Renamed",
    );
    await seed(ws, { owners: [{ id: "o-jonas", name: "Jonas Weber", email: jonas.email }] });
    await h.db.command(sys(ws), (tx) => tx.q("delete from account_owner where tenant_id = $1", [ws.tenantId]));
  });
  // @relation(US-210-AC5, scope=range_end)

  // @relation(US-210-AC3, scope=range_start)
  test("a conversation with a matched account gets the contact type customer (unless someone chose one)", async () => {
    const a = dA.create(ws.eventId, {
      contact: {
        firstName: "Karl",
        lastName: "Kunde",
        email: "k.kunde@mueller-hydraulik.de",
        company: "Müller Hydraulik GmbH",
      },
    });
    const b = dA.create(ws.eventId, {
      contact: { firstName: "Kira", lastName: "Konkurrenz", company: "Schmidt Antriebe AG" },
    });
    b.patches.push({ path: "contactType", value: "competitor", hlc: dA.hlc.now(), base: null });
    const c = dA.create(ws.eventId, { contact: { firstName: "Nina", lastName: "Neu", company: "Unbekannt GmbH" } });
    assert.equal((await dA.send(h, anna.token, [a, b, c])).json.applied.length, 3);
    const ra = await accountRow(ws, a.id);
    assert.deepEqual(
      [ra.status, ra.account_ref, ra.account_name, ra.owner_user_id],
      ["matched", "a-mueller", "Müller Hydraulik GmbH", uid(jonas)],
    );
    assert.equal((await accountRow(ws, c.id)).status, "none");
    await accountRow(ws, b.id);
    const types = Object.fromEntries(
      (
        await q1(ws, "select id, contact_type, field_hlc ? 'contactType' as stamped from lead where id = any($1)", [
          [a.id, b.id, c.id],
        ])
      ).map((r) => [r.id, [r.contact_type, r.stamped]]),
    );
    assert.deepEqual(types[a.id], ["customer", true], "stamped, so the phone receives it as a server write");
    assert.deepEqual(types[b.id], ["competitor", true], "a chosen type stays");
    assert.deepEqual(types[c.id], [null, false]);
    // the phone reads the synced conversation's label over REST
    const v = await h.call("GET", `/api/accounts/lead/${a.id}`, { token: anna.token });
    assert.deepEqual(
      [v.json.status, v.json.accountName, v.json.ownerName],
      ["matched", "Müller Hydraulik GmbH", "Jonas Weber"],
    );
  });
  // @relation(US-210-AC3, scope=range_end)

  // @relation(US-210-AC6, scope=range_start)
  test("the offline cache: at least 200 top accounts over REST (name, domain, owner display name only), valid until the event ends; the key-account rule decides the list", async () => {
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "update event set starts_on = (now() at time zone time_zone)::date, ends_on = (now() at time zone time_zone)::date + 2 where tenant_id = $1 and id = $2",
        [ws.tenantId, ws.eventId],
      ),
    );
    const r = await h.call("GET", `/api/accounts/top?event=${ws.eventId}`, { token: anna.token });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.status, "ok");
    assert.ok(r.json.accounts.length >= 200, `${r.json.accounts.length}`);
    for (const a of r.json.accounts) assert.deepEqual(Object.keys(a).sort(), ["domain", "name", "ownerName"]);
    assert.deepEqual(
      r.json.accounts.slice(0, 3).map((a: any) => a.name),
      ["Müller Hydraulik GmbH", "Schmidt Antriebe AG", "Bulk 259 GmbH"],
      "most recent activity first",
    );
    assert.ok(!r.json.accounts.some((a: any) => a.name === "Ohne Besitzer KG"), "accounts with an owner");
    assert.ok(!JSON.stringify(r.json).includes("@"), "no owner e-mail goes to the phone");
    const until = new Date(r.json.validUntil);
    assert.ok(
      until.getTime() > Date.now() + 2 * 86_400_000 && until.getTime() <= Date.now() + 3 * 86_400_000 + 3_600_000,
      `deleted on the phone after the event ends (${r.json.validUntil})`,
    );
    // CRM field rule: the cache holds the key accounts
    const em = await member(h, ws.ownerToken, "event_manager", [ws.eventId], "em");
    assert.equal(
      (
        await h.call("PUT", `/api/key-accounts/rule?event=${ws.eventId}`, {
          token: em.token,
          body: { mode: "field", fieldName: "type", fieldValue: "KEY" },
        })
      ).status,
      200,
    );
    const k = await h.call("GET", `/api/accounts/top?event=${ws.eventId}`, { token: anna.token });
    assert.equal(k.json.accounts.length, 31);
    assert.equal(
      (await h.call("PUT", `/api/key-accounts/rule?event=${ws.eventId}`, { token: em.token, body: { mode: "owned" } }))
        .status,
      200,
    );
  });
  // @relation(US-210-AC6, scope=range_end)

  // @relation(US-210-AC7, scope=range_start)
  test("CRM down or no read scope: no label and no error on the phone; the console says why", async () => {
    await seed(ws, { noScope: true });
    const r = await match(ws, anna.token, { company: "Müller Hydraulik GmbH" });
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.status, r.json.reason, r.json.accountName], ["off", "scope_missing", null]);
    assert.deepEqual((await h.call("GET", "/api/accounts/status", { token: ws.ownerToken })).json, {
      status: "off",
      reason: "scope_missing",
    });
    assert.equal(
      (await h.call("GET", `/api/accounts/top?event=${ws.eventId}`, { token: anna.token })).json.status,
      "off",
    );
    await seed(ws, { noScope: false });
    assert.equal(
      (await h.call("POST", "/api/dev/fake-crm/outage", { token: ws.ownerToken, body: { down: 503 } })).status,
      200,
    );
    const d = await match(ws, anna.token, { company: "Müller Hydraulik GmbH" });
    assert.deepEqual([d.status, d.json.status, d.json.reason], [200, "off", "crm_down"]);
    const l = dA.create(ws.eventId, { contact: { lastName: "Down", company: "Müller Hydraulik GmbH" } });
    assert.equal((await dA.send(h, anna.token, [l])).json.applied.length, 1, "capture is never blocked");
    assert.deepEqual([(await accountRow(ws, l.id)).status, (await accountRow(ws, l.id)).reason], ["off", "crm_down"]);
    await h.call("POST", "/api/dev/fake-crm/outage", { token: ws.ownerToken, body: { down: null } });
    assert.deepEqual((await h.call("GET", "/api/accounts/status", { token: ws.ownerToken })).json, {
      status: "on",
      reason: null,
    });
  });
  // @relation(US-210-AC7, scope=range_end)
});
// @relation(US-210, scope=range_end)

// @relation(US-210-AC7, scope=range_start)
describe("no CRM connected", () => {
  let h2: Harness;
  before(async () => {
    h2 = await harness({ crmFallback: "none" });
  });
  after(async () => h2?.stop());
  // @relation(US-210-AC7, scope=range_start)
  test("without a CRM the phone gets no label and no error; the console shows 'CRM not connected'", async () => {
    const ws = await h2.workspace("NoCrm");
    const r = await h2.call(
      "GET",
      `/api/accounts/match?event=${ws.eventId}&company=${encodeURIComponent("Müller Hydraulik GmbH")}`,
      { token: ws.ownerToken },
    );
    assert.deepEqual([r.status, r.json.status, r.json.reason], [200, "off", "crm_not_connected"]);
    assert.deepEqual((await h2.call("GET", "/api/accounts/status", { token: ws.ownerToken })).json, {
      status: "off",
      reason: "crm_not_connected",
    });
    assert.deepEqual(
      (await h2.call("GET", `/api/accounts/top?event=${ws.eventId}`, { token: ws.ownerToken })).json.accounts,
      [],
    );
  });
  // @relation(US-210-AC7, scope=range_end)
});
// @relation(US-210-AC7, scope=range_end)

// @relation(US-229, scope=range_start)
describe("key-account arrival alert", () => {
  let ws: Ws;
  let anna: Member;
  let jonas: Member;
  let em: Member;
  let jonasPush = "";
  const dA = new NoteDevice();
  before(async () => {
    ws = await h.workspace("KeyAcc");
    await h.db.command(sys(ws), (tx) =>
      tx.q("update event set booth = '3', languages = '{en}' where tenant_id = $1 and id = $2", [
        ws.tenantId,
        ws.eventId,
      ]),
    );
    anna = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "anna");
    jonas = await member(h, ws.ownerToken, "booth_staff", null, "jonas");
    em = await member(h, ws.ownerToken, "event_manager", [ws.eventId], "em");
    await h.owner.query("update app_user set display_name = 'Lisa Schmidt' where id = $1", [uid(anna)]);
    jonasPush = `fcm-${randomBytes(24).toString("base64url")}`;
    assert.equal(
      (
        await h.call("POST", "/api/push/token", {
          token: jonas.token,
          body: {
            deviceId: `d${randomBytes(6).toString("hex")}`,
            platform: "android",
            token: jonasPush,
            language: "en",
          },
        })
      ).status,
      200,
    );
    await seed(ws, {
      reset: true,
      accounts: [
        {
          id: "k-mueller",
          name: "Müller GmbH",
          domain: "mueller.example",
          ownerId: "o-jonas",
          fields: { type: "KEY" },
        },
        {
          id: "k-petra",
          name: "Petra Kunde AG",
          domain: "petra-kunde.example",
          ownerId: "o-petra",
          fields: { type: "KEY" },
        },
        {
          id: "k-other",
          name: "Nebenbei GmbH",
          domain: "nebenbei.example",
          ownerId: "o-petra",
          fields: { type: "SMALL" },
        },
        { id: "k-self", name: "Selbst AG", domain: "selbst.example", ownerId: "o-lisa", fields: { type: "KEY" } },
      ],
      owners: [
        { id: "o-jonas", name: "Jonas Weber", email: jonas.email },
        { id: "o-petra", name: "Petra Schulz", email: "petra.schulz@crm-owner.example" },
        { id: "o-lisa", name: "Lisa Schmidt", email: anna.email },
      ],
    });
  });
  const capture = async (company: string, email: string, o: { capturedAt?: string } = {}) => {
    const l = dA.create(ws.eventId, {
      contact: { firstName: "Vera", lastName: "Geheim", email, phone: "+49 170 5550199", company },
      completed: true,
      ...(o.capturedAt ? { capturedAt: o.capturedAt } : {}),
    });
    l.patches.push({ path: "rating", value: "hot", hlc: dA.hlc.now(), base: null });
    const r = await dA.send(h, anna.token, [l]);
    assert.equal(r.json.applied.length, 1, r.text);
    await accountRow(ws, l.id);
    return l.id;
  };

  // @relation(US-229-AC1, scope=range_start)
  test("one key-account signal per account, event and day; later captures of the same account join it; the owner capturing is no alert", async () => {
    const a = await capture("Müller GmbH", "v.geheim@mueller.example");
    const s = await keySignals(ws);
    assert.equal(s.length, 1);
    assert.deepEqual([s[0].lead_id, s[0].recipients, s[0].actor_label], [a, [uid(jonas)], "Lisa"]);
    assert.match(s[0].dedupe_key, new RegExp(`^key_account:k-mueller:o-jonas:${ws.eventId}:\\d{4}-\\d{2}-\\d{2}$`));
    const b = await capture("Müller GmbH", "b.zweite@mueller.example");
    assert.equal((await keySignals(ws)).length, 1, "no second alert");
    assert.equal((await accountRow(ws, b)).signal_id, s[0].id, "joins the day's alert");
    // the owner is the capturer: no alert
    await capture("Selbst AG", "x@selbst.example");
    assert.equal((await keySignals(ws)).length, 1);
  });
  // @relation(US-229-AC1, scope=range_end)

  // @relation(US-229-AC3, scope=range_start)
  test("delivery: the member owner with a phone gets a push within 60 s; an owner outside leadfair gets three lines by e-mail within 2 min (the colleague's contact, no sign-in link)", async () => {
    const s = (await keySignals(ws))[0];
    const t0 = Date.now();
    const [m] = (await h.until(async () => {
      const x = provider.sent.filter((p) => p.data.signalId === s.id);
      return x.length ? x : null;
    }, 60_000)) as typeof provider.sent;
    assert.ok(Date.now() - t0 < 60_000);
    assert.equal(`${m!.title} / ${m!.body}`, "Müller GmbH · your customer / at booth 3 now, with Lisa");
    assert.equal(m!.category, "key_account", "Call Lisa / I'm coming / Open");
    assert.equal(m!.token, jonasPush);
    // the mail channel leaves a member with push alone
    const md = (
      await q1(ws, "select status, last_error from booth_signal_delivery where signal_id = $1 and channel = 'mail'", [
        s.id,
      ])
    )[0];
    assert.ok(!md || md.last_error === "owner_has_push" || md.status !== "succeeded");
    // owner outside leadfair
    const before = mail.sent.length;
    const t1 = Date.now();
    const p = await capture("Petra Kunde AG", "einkauf@petra-kunde.example");
    const mails = (await h.until(async () => {
      const x = mail.sent.slice(before).filter((x) => x.to === "petra.schulz@crm-owner.example");
      return x.length ? x : null;
    }, 120_000)) as typeof mail.sent;
    assert.ok(Date.now() - t1 < 120_000);
    assert.equal(mails.length, 1);
    const e = mails[0]!;
    assert.equal(e.subject, "Petra Kunde AG (your customer) is at the booth now");
    assert.equal(e.text.trim().split("\n").length, 3, "three lines");
    assert.match(e.text, /booth 3/);
    assert.match(e.text, /talking to Lisa/);
    assert.ok(!/https?:\/\//.test(e.text), "no link an outside owner cannot open");
    // the capturer's line: "Petra Schulz was e-mailed"
    const v = await h.until(async () => {
      const r = await h.call("GET", `/api/accounts/lead/${p}`, { token: anna.token });
      return r.json.alert === "emailed" ? r.json : null;
    }, 10_000);
    assert.equal((v as any).ownerName, "Petra Schulz");
  });
  // @relation(US-229-AC3, scope=range_end)

  // @relation(US-229-AC3, US-248-AC4, US-248, scope=range_start)
  test("the owner e-mail, the owner's card and the Teams mention use the capturer's / owner's Teams address, not the sign-in e-mail; a card waiting on a paused Teams channel reads 'teams_paused'", async () => {
    const lisaTeams = "lisa.schmidt@kessler-teams.example";
    const jonasTeams = "jonas.weber@kessler-teams.example";
    for (const [m, a] of [
      [anna, lisaTeams],
      [jonas, jonasTeams],
    ] as const) {
      const r = await h.call("PUT", `/api/teams/addresses/${uid(m)}`, {
        token: ws.ownerToken,
        body: { teamsAddress: a },
      });
      assert.equal(r.status, 200, r.text);
    }
    await seed(ws, {
      accounts: [
        {
          id: "k-teams",
          name: "Teams Probe AG",
          domain: "teams-probe.example",
          ownerId: "o-petra",
          fields: { type: "KEY" },
        },
      ],
    });
    const before = mail.sent.length;
    const p = await capture("Teams Probe AG", "einkauf@teams-probe.example");
    const [e] = (await h.until(async () => {
      const x = mail.sent.slice(before).filter((x) => x.to === "petra.schulz@crm-owner.example");
      return x.length ? x : null;
    }, 120_000)) as typeof mail.sent;
    assert.match(e!.text, new RegExp(`Teams ${lisaTeams.replace(/\./g, "\\.")}`), "the capturer's Teams address");
    assert.ok(!e!.text.includes(anna.email), "not the sign-in e-mail");
    // the member owner's card ("Call Lisa"): the capturer's Teams address
    const mine = (
      await q1(
        ws,
        "select la.lead_id from lead_account la where la.account_ref = 'k-mueller' order by la.lead_id limit 1",
      )
    )[0].lead_id;
    const card = (await h.call("GET", `/api/accounts/lead/${mine}`, { token: jonas.token })).json;
    assert.equal(card.viewerIsOwner, true);
    assert.equal(card.capturer.teams, lisaTeams);
    // the Teams card's owner (resolver): a member owner by their Teams address, an outside owner by the CRM e-mail
    const r = keyAccountOwnerResolver(h.db);
    const sig = (id: string) => ({ id: randomUUID(), sourceId: "x", eventId: ws.eventId, leadId: id });
    assert.deepEqual(await r(ws.tenantId, sig(mine)), { name: "Jonas Weber", teamsAddress: jonasTeams });
    assert.deepEqual(await r(ws.tenantId, sig(p)), {
      name: "Petra Schulz",
      teamsAddress: "petra.schulz@crm-owner.example",
    });
    // switched off: no Teams address at all
    assert.equal(
      (
        await h.call("PUT", `/api/teams/addresses/${uid(jonas)}`, {
          token: ws.ownerToken,
          body: { teamsAddress: false },
        })
      ).status,
      200,
    );
    assert.deepEqual(await r(ws.tenantId, sig(mine)), { name: "Jonas Weber", teamsAddress: null });
    // nobody reached and the Teams card waits on a paused channel -> "teams_paused", never "notified"
    const s = (await q1(ws, "select signal_id from lead_account where lead_id = $1", [p]))[0].signal_id as string;
    await h.db.command(sys(ws), async (tx) => {
      await tx.q(
        "update booth_signal_delivery set status = 'skipped', last_error = 'owner_email_unknown' where tenant_id = $1 and signal_id = $2",
        [ws.tenantId, s],
      );
      await tx.q(
        "insert into booth_signal_delivery (tenant_id, signal_id, channel, status, last_error, done_at) values ($1, $2, 'teams', 'skipped', 'teams_paused', now())",
        [ws.tenantId, s],
      );
    });
    assert.equal((await h.call("GET", `/api/accounts/lead/${p}`, { token: anna.token })).json.alert, "teams_paused");
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "update booth_signal_delivery set last_error = 'no_teams_channel' where tenant_id = $1 and signal_id = $2 and channel = 'teams'",
        [ws.tenantId, s],
      ),
    );
    assert.equal((await h.call("GET", `/api/accounts/lead/${p}`, { token: anna.token })).json.alert, "not_reachable");
    for (const m of [anna, jonas])
      await h.call("PUT", `/api/teams/addresses/${uid(m)}`, { token: ws.ownerToken, body: { teamsAddress: null } });
  });
  // @relation(US-229-AC3, US-248-AC4, US-248, scope=range_end)

  // @relation(US-229-AC2, scope=range_start)
  test("the key-account rule: owned accounts (default), a CRM field condition or an uploaded list; the alert can be switched off per event; event managers only", async () => {
    assert.equal(
      (
        await h.call("PUT", `/api/key-accounts/rule?event=${ws.eventId}`, {
          token: anna.token,
          body: { mode: "owned" },
        })
      ).status,
      403,
    );
    assert.deepEqual((await h.call("GET", `/api/key-accounts/rule?event=${ws.eventId}`, { token: em.token })).json, {
      mode: "owned",
      fieldName: null,
      fieldValue: null,
      listCount: 0,
      list: [],
      alertsEnabled: true,
      stored: false,
    });
    // field rule: type = KEY -> "Nebenbei" (SMALL) is no key account
    assert.equal(
      (
        await h.call("PUT", `/api/key-accounts/rule?event=${ws.eventId}`, {
          token: em.token,
          body: { mode: "field", fieldName: "type", fieldValue: "KEY" },
        })
      ).status,
      200,
    );
    const n0 = (await keySignals(ws)).length;
    const small = await capture("Nebenbei GmbH", "a@nebenbei.example");
    assert.equal((await accountRow(ws, small)).key_account, false);
    assert.equal((await keySignals(ws)).length, n0);
    // uploaded list: Nebenbei is on it
    const put = await h.call("PUT", `/api/key-accounts/rule?event=${ws.eventId}`, {
      token: em.token,
      body: { mode: "list", list: ["Nebenbei GmbH;nebenbei.example", "other.example"] },
    });
    assert.equal(put.json.listCount, 3);
    await capture("Nebenbei GmbH", "b@nebenbei.example");
    assert.equal((await keySignals(ws)).length, n0 + 1);
    // switched off for the event: matched and labelled, but no alert
    assert.equal(
      (
        await h.call("PUT", `/api/key-accounts/rule?event=${ws.eventId}`, {
          token: em.token,
          body: { mode: "owned", alertsEnabled: false },
        })
      ).status,
      200,
    );
    await h.db.command(sys(ws), (tx) =>
      tx.q("delete from booth_signal where tenant_id = $1 and kind = 'key_account'", [ws.tenantId]),
    );
    const off = await capture("Müller GmbH", "c@mueller.example");
    assert.equal((await accountRow(ws, off)).key_account, true);
    assert.equal((await keySignals(ws)).length, 0);
    const audit = await q1(
      ws,
      "select count(*)::int as n from audit_log where action = 'keyaccount.rule_set' and entity_id = $1",
      [ws.eventId],
    );
    assert.equal(audit[0].n, 3);
    assert.equal(
      (
        await h.call("PUT", `/api/key-accounts/rule?event=${ws.eventId}`, {
          token: em.token,
          body: { mode: "owned", alertsEnabled: true },
        })
      ).status,
      200,
    );
  });
  // @relation(US-229-AC2, scope=range_end)

  // @relation(US-229-AC5, scope=range_start)
  test("an offline capture alerts when it syncs; one older than the event day is dropped, not sent late", async () => {
    await h.db.command(sys(ws), (tx) =>
      tx.q("delete from booth_signal where tenant_id = $1 and kind = 'key_account'", [ws.tenantId]),
    );
    const old = await capture("Müller GmbH", "d@mueller.example", {
      capturedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    });
    assert.equal((await accountRow(ws, old)).status, "matched");
    assert.equal((await keySignals(ws)).length, 0, "yesterday's capture synced today: no alert");
    await capture("Müller GmbH", "e@mueller.example", { capturedAt: new Date(Date.now() - 60_000).toISOString() });
    assert.equal((await keySignals(ws)).length, 1, "queued offline earlier today: alerted on sync");
    const s = (await keySignals(ws))[0];
    assert.ok(
      new Date(s.expires_at).getTime() > Date.now() && new Date(s.expires_at).getTime() <= Date.now() + 86_400_000,
      "expires at the end of the event day",
    );
  });
  // @relation(US-229-AC5, scope=range_end)

  // @relation(US-229-AC6, scope=range_start)
  test("only team-level counts (alerts sent, opened) are stored and shown; nothing per person", async () => {
    const cols = (
      await h.owner.query(
        "select column_name from information_schema.columns where table_name = 'booth_signal_open_count' order by ordinal_position",
      )
    ).rows.map((r) => r.column_name);
    assert.deepEqual(
      cols,
      ["tenant_id", "event_id", "kind", "day", "opened"],
      "an open is counted per event, kind and day: no signal, no person",
    );
    const s = (await keySignals(ws))[0];
    await h.until(
      async () =>
        (await q1(ws, "select 1 from booth_signal_delivery where signal_id = $1 and status = 'succeeded'", [s.id]))
          .length
          ? true
          : null,
      10_000,
    );
    assert.equal((await h.call("POST", `/api/signals/${s.id}/opened`, { token: jonas.token })).status, 200);
    assert.equal(
      (await h.call("POST", `/api/signals/${s.id}/opened`, { token: anna.token })).status,
      403,
      "only a recipient",
    );
    const st = await h.call("GET", `/api/signals/stats?event=${ws.eventId}`, { token: em.token });
    assert.equal(st.status, 200, st.text);
    const ka = st.json.find((x: any) => x.kind === "key_account");
    assert.deepEqual(Object.keys(ka).sort(), ["kind", "opened", "sent", "signals"]);
    assert.ok(ka.sent >= 1);
    assert.equal(
      ka.opened,
      ka.signals >= 5 ? ka.opened : null,
      "few signals: no opened count that could name a person",
    );
    assert.ok(!st.text.includes(uid(jonas)) && !st.text.includes(uid(anna)));
    assert.equal((await h.call("GET", `/api/signals/stats?event=${ws.eventId}`, { token: anna.token })).status, 403);
  });
  // @relation(US-229-AC6, scope=range_end)

  // @relation(US-229-AC7, scope=range_start)
  test("the alert carries no consent data, rating or score and no visitor e-mail or phone", async () => {
    const ids = (await keySignals(ws)).map((s) => s.id);
    const pushes = provider.sent.filter((m) => m.data.kind === "key_account");
    const mails = mail.sent.filter((m) => m.messageId.startsWith("<keyacc."));
    assert.ok(pushes.length && mails.length && ids.length);
    const rows = await q1(ws, "select * from booth_signal where kind = 'key_account'");
    for (const text of [
      JSON.stringify(pushes),
      JSON.stringify(mails.map((m) => [m.subject, m.text])),
      JSON.stringify(rows),
    ]) {
      for (const v of [
        "Vera",
        "Geheim",
        "@mueller.example",
        "@petra-kunde.example",
        "+49 170",
        "5550199",
        "hot",
        "consent",
        "score",
      ])
        assert.ok(!text.includes(v), `${v} leaked`);
    }
  });
  // @relation(US-229-AC7, scope=range_end)

  // @relation(US-229, scope=range_start)
  test("Teams seams: the Teams card's owner resolver names a CRM owner outside leadfair from the 24 h cache; the top-lead emitter runs after each persisted capture", async () => {
    const lead = (await q1(ws, "select la.lead_id from lead_account la where la.account_ref = 'k-petra' limit 1"))[0]
      .lead_id;
    const s = (
      await q1(ws, "select id, source_id, event_id, lead_id from booth_signal where kind = 'key_account' limit 1")
    )[0];
    const r = keyAccountOwnerResolver(h.db);
    assert.deepEqual(await r(ws.tenantId, { id: s.id, sourceId: "k-petra", eventId: ws.eventId, leadId: lead }), {
      name: "Petra Schulz",
      teamsAddress: "petra.schulz@crm-owner.example",
    });
    assert.equal(await r(ws.tenantId, { id: s.id, sourceId: "x", eventId: ws.eventId, leadId: null }), null);
    const seen: string[] = [];
    registerTopLeadEmitter(async (tx, _jobs, leadId) => void seen.push(`${tx.ctx.tenantId}:${leadId}`));
    try {
      const id = await capture("Unbekannt AG", "x@unbekannt.example");
      assert.deepEqual(seen, [`${ws.tenantId}:${id}`], "called once, inside the mutation's transaction");
    } finally {
      registerTopLeadEmitter(undefined); // back to the wired default (emitTopLead)
    }
  });
  // @relation(US-229, scope=range_end)

  // @relation(US-229, scope=range_start)
  test("isolation: another workspace sees no account rows, rules or owner cache", async () => {
    const other = await h.workspace("KeyAccIso");
    const n = (
      await h.db.read(other.tenantId, (q) =>
        q.query(
          "select (select count(*) from lead_account)::int + (select count(*) from account_owner)::int + (select count(*) from key_account_rule)::int as n",
        ),
      )
    ).rows[0].n;
    assert.equal(n, 0);
    assert.equal(
      (await h.call("GET", `/api/key-accounts/rule?event=${ws.eventId}`, { token: other.ownerToken })).status,
      404,
    );
    void randomUUID;
  });
  // @relation(US-229, scope=range_end)
});
// @relation(US-229, scope=range_end)
