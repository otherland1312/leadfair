// Account recognition, key-account alerts and the push channel: edge cases and abuse limits, end to end on the real
// write path (sync -> account.match job -> signal outbox -> push channel with the mock provider, owner e-mail channel
// with the memory mail provider).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { helpRequestMutation, handoverMutation, uuidv7 } from "@leadfair/sync-core";
import { harness, type Harness, TEST_HASH_SECRET } from "../helpers/harness.ts";
import { member, NoteDevice } from "../sync/sync-helpers.ts";
import { MockPushProvider } from "../../apps/api/src/push/mock.ts";
import { PushChannel, RECIPIENT_CAP } from "../../apps/api/src/push/channel.ts";
import { OwnerMailChannel } from "../../apps/api/src/accounts/mail-channel.ts";
import { MemoryMailProvider } from "../../apps/api/src/followup/mail.ts";
import { registerBoothJobs } from "../../apps/api/src/signals/routes.ts";
import { runAccountMatch } from "../../apps/api/src/accounts/jobs.ts";
import { accountCaches, matchRate } from "../../apps/api/src/accounts/routes.ts";
import { pushRegistration, STATS_MIN_SIGNALS } from "../../apps/api/src/push/routes.ts";
import { BATCH_SIGNAL_CAP } from "../../apps/api/src/signals/hooks.ts";
import { RateLimiter } from "../../apps/api/src/http/ratelimit.ts";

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
      retry: { baseMs: 100, factor: 2, capMs: 400, jitter: 0, maxAttempts: 6 },
    },
  });
  registerBoothJobs({ db: h.db, jobs: h.jobs, crm: h.crm, maintenanceCron: false });
  await h.jobs.start();
});
after(async () => h?.stop());

const uid = (m: { ref: string }) => m.ref.slice(5);
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const q1 = async (ws: Ws, sql: string, args: unknown[] = []) =>
  (await h.db.read(ws.tenantId, (q) => q.query(sql, args))).rows;
const accountRow = (ws: Ws, leadId: string) =>
  h.until(
    async () => (await q1(ws, "select * from lead_account where lead_id = $1", [leadId]))[0] ?? null,
    10_000,
  ) as Promise<any>;
const keySignals = (ws: Ws) => q1(ws, "select * from booth_signal where kind = 'key_account' order by created_at");
const settled = (ws: Ws, signalId: string, channel?: string) =>
  h.until(async () => {
    const r = await q1(
      ws,
      "select channel, status, attempts, last_error from booth_signal_delivery where signal_id = $1 and ($2::text is null or channel = $2)",
      [signalId, channel ?? null],
    );
    return r.length && r.every((x) => ["succeeded", "skipped", "dead"].includes(x.status)) ? r : null;
  }, 20_000) as Promise<any[]>;
async function seed(ws: Ws, body: unknown) {
  const r = await h.call("POST", "/api/dev/fake-crm/accounts", { token: ws.ownerToken, body });
  assert.equal(r.status, 200, r.text);
}
const match = (ws: Ws, token: string, q: Record<string, string>) =>
  h.call("GET", `/api/accounts/match?${new URLSearchParams({ event: ws.eventId, ...q })}`, { token });
const fcm = () => `fcm-${randomBytes(24).toString("base64url")}`;
const register = async (token: string, o: { deviceId?: string; push?: string; platform?: "android" | "ios" } = {}) => {
  const deviceId = o.deviceId ?? `d${randomBytes(6).toString("hex")}`;
  const push = o.push ?? fcm();
  const r = await h.call("POST", "/api/push/token", {
    token,
    body: { deviceId, platform: o.platform ?? "android", token: push, language: "en" },
  });
  return { r, deviceId, push };
};

describe("account recognition", () => {
  let ws: Ws;
  let anna: Member;
  let jonas: Member;
  const dA = new NoteDevice();
  before(async () => {
    ws = await h.workspace("Rev");
    await h.db.command(sys(ws), (tx) =>
      tx.q("update event set booth = 'B3', languages = '{en}' where tenant_id = $1 and id = $2", [
        ws.tenantId,
        ws.eventId,
      ]),
    );
    anna = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "anna");
    jonas = await member(h, ws.ownerToken, "booth_staff", null, "jonas");
    await seed(ws, {
      reset: true,
      accounts: [
        {
          id: "s-a",
          name: "Schmidt GmbH",
          domain: "schmidt-a.de",
          ownerId: "o-a",
          city: "Hannover",
          postcode: "30159",
          lastActivityAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "s-b",
          name: "Schmidt GmbH",
          domain: "schmidt-b.de",
          ownerId: "o-b",
          city: "Köln",
          postcode: "50667",
          lastActivityAt: "2026-11-01T00:00:00Z",
        },
        { id: "k-m", name: "Müller GmbH", domain: "mueller.example", ownerId: "o-jonas" },
        {
          id: "w-1",
          name: "Weber Pumpen AG",
          domain: "weber-pumpen.example",
          ownerId: "o-a",
          city: "Bremen",
          postcode: "28195",
        },
        { id: "oe-1", name: "Dr. Oetker KG", domain: "oetker.example", ownerId: "o-a" },
      ],
      owners: [
        { id: "o-a", name: "Anton A", email: "anton@crm.example" },
        { id: "o-b", name: "Berta B", email: "berta@crm.example" },
        { id: "o-jonas", name: "Jonas", email: jonas.email },
      ],
    });
  });

  // @relation(US-210-AC4, scope=range_start)
  test("a bare company name never auto-picks one of several same-named accounts: no label, no contact type, no alert, no e-mail", async () => {
    const r = await match(ws, anna.token, { company: "Schmidt" });
    assert.deepEqual(
      [r.json.status, r.json.reason, r.json.accountName, r.json.ownerName],
      ["none", "ambiguous", null, null],
    );
    const before = mail.sent.length;
    const l = dA.create(ws.eventId, {
      contact: { firstName: "Hans", lastName: "Schmidt", company: "Schmidt" },
      completed: true,
    });
    assert.equal((await dA.send(h, anna.token, [l])).json.applied.length, 1);
    const row = await accountRow(ws, l.id);
    assert.deepEqual([row.status, row.reason, row.owner_ref, row.signal_id], ["none", "ambiguous", null, null]);
    assert.equal((await q1(ws, "select contact_type from lead where id = $1", [l.id]))[0].contact_type, null);
    await new Promise((res) => setTimeout(res, 500));
    assert.equal(
      mail.sent.slice(before).filter((m) => m.to === "berta@crm.example" || m.to === "anton@crm.example").length,
      0,
      "nobody is told about a visit without an anchor",
    );
  });
  // @relation(US-210-AC4, scope=range_end)

  // @relation(US-210-AC4, scope=range_start)
  test("an anchor picks the right one of same-named accounts: the e-mail domain, or the exact name with city or postcode", async () => {
    assert.deepEqual(
      [
        (await match(ws, anna.token, { company: "Schmidt GmbH", email: "h@schmidt-a.de" })).json.ownerName,
        (await match(ws, anna.token, { company: "Schmidt GmbH", email: "h@schmidt-b.de" })).json.ownerName,
      ],
      ["Anton A", "Berta B"],
    );
    const city = (await match(ws, anna.token, { company: "Schmidt GmbH", city: "Köln" })).json;
    assert.deepEqual([city.status, city.ownerName], ["matched", "Berta B"]);
    const zip = (await match(ws, anna.token, { company: "Schmidt GmbH", zip: "D-30159" })).json;
    assert.deepEqual([zip.status, zip.ownerName], ["matched", "Anton A"]);
    // a conflicting domain is no anchor, even with the right city
    assert.notEqual(
      (await match(ws, anna.token, { company: "Schmidt GmbH", city: "Köln", email: "x@other.example" })).json.status,
      "matched",
    );
  });
  // @relation(US-210-AC4, scope=range_end)

  // @relation(US-210-AC4, scope=range_start)
  test("the name alone of a single account is 'possible': named as a question without owner, no contact type, no alert; one tap confirms it, then the label, the type and the alert follow", async () => {
    const r = await match(ws, anna.token, { company: "Weber Pumpen AG" });
    assert.deepEqual(
      [r.json.status, r.json.accountName, r.json.ownerName, r.json.keyAccount],
      ["possible", "Weber Pumpen AG", null, false],
    );
    const l = dA.create(ws.eventId, { contact: { lastName: "Name", company: "Weber Pumpen AG" }, completed: true });
    assert.equal((await dA.send(h, anna.token, [l])).json.applied.length, 1);
    const row = await accountRow(ws, l.id);
    assert.deepEqual(
      [row.status, row.account_ref, row.account_name, row.owner_ref, row.owner_user_id, row.signal_id],
      ["possible", "w-1", "Weber Pumpen AG", null, null, null],
    );
    assert.equal((await q1(ws, "select contact_type from lead where id = $1", [l.id]))[0].contact_type, null);
    const v = (await h.call("GET", `/api/accounts/lead/${l.id}`, { token: anna.token })).json;
    assert.deepEqual([v.status, v.accountName, v.ownerName, v.alert], ["possible", "Weber Pumpen AG", null, null]);
    assert.equal((await keySignals(ws)).filter((s) => s.lead_id === l.id).length, 0);
    // one tap: "Yes, customer"
    assert.equal(
      (
        await h.call("POST", `/api/accounts/lead/${l.id}/confirm`, {
          token: anna.token,
          body: { accountRef: "x-other" },
        })
      ).status,
      409,
      "only the account that was asked about",
    );
    const c = await h.call("POST", `/api/accounts/lead/${l.id}/confirm`, {
      token: anna.token,
      body: { accountRef: "w-1" },
    });
    assert.equal(c.status, 200, c.text);
    assert.equal(c.json.status, "matched");
    const after2 = (
      await q1(ws, "select status, confirmed_by, owner_ref from lead_account where lead_id = $1", [l.id])
    )[0];
    assert.deepEqual([after2.status, after2.confirmed_by, after2.owner_ref], ["matched", anna.ref, "o-a"]);
    assert.equal((await q1(ws, "select contact_type from lead where id = $1", [l.id]))[0].contact_type, "customer");
    assert.equal((await keySignals(ws)).filter((s) => s.lead_id === l.id).length, 1, "the owner is alerted only now");
    assert.equal(
      (
        await q1(ws, "select count(*)::int as n from audit_log where action = 'account.confirmed' and entity_id = $1", [
          l.id,
        ])
      )[0].n,
      1,
    );
  });
  // @relation(US-210-AC4, scope=range_end)

  // @relation(US-210-AC4, scope=range_start)
  test("the search token skips titles and generic words ('Dr. Oetker' finds the account)", async () => {
    const r = await match(ws, anna.token, { company: "Dr. Oetker", email: "x@oetker.example" });
    assert.equal(r.json.status, "matched");
    assert.equal((await match(ws, anna.token, { company: "Dr. Oetker" })).json.accountName, "Dr. Oetker KG");
  });
  // @relation(US-210-AC4, scope=range_end)

  // @relation(US-210, scope=range_start)
  test("a match that races an erasure writes nothing and alerts nobody", async () => {
    const l = dA.create(ws.eventId, {
      contact: { lastName: "Race", email: "r@mueller.example", company: "Müller GmbH" },
      completed: true,
    });
    assert.equal((await dA.send(h, anna.token, [l])).json.applied.length, 1);
    await accountRow(ws, l.id);
    await h.db.command(sys(ws), (tx) =>
      tx.q("delete from booth_signal where tenant_id = $1 and lead_id = $2", [ws.tenantId, l.id]),
    );
    await h.db.command(sys(ws), (tx) =>
      tx.q("delete from lead_account where tenant_id = $1 and lead_id = $2", [ws.tenantId, l.id]),
    );
    const out = await runAccountMatch({ db: h.db, jobs: h.jobs, crm: h.crm }, ws.tenantId, l.id, {
      afterLookup: () =>
        h.db
          .command(sys(ws), (tx) =>
            tx.q("update lead set erased_at = now() where tenant_id = $1 and id = $2", [ws.tenantId, l.id]),
          )
          .then(() => {}),
    });
    assert.equal(out, "gone");
    assert.equal((await q1(ws, "select count(*)::int as n from lead_account where lead_id = $1", [l.id]))[0].n, 0);
    assert.equal((await q1(ws, "select count(*)::int as n from booth_signal where lead_id = $1", [l.id]))[0].n, 0);
  });
  // @relation(US-210, scope=range_end)

  // @relation(US-229-AC1, scope=range_start)
  test("after the CRM owner changed during the day, the new owner gets their own alert", async () => {
    const l1 = dA.create(ws.eventId, {
      contact: { lastName: "Eins", email: "a@weber-pumpen.example", company: "Weber Pumpen AG" },
      completed: true,
    });
    assert.equal((await dA.send(h, anna.token, [l1])).json.applied.length, 1);
    const r1 = await accountRow(ws, l1.id);
    await h.until(
      async () =>
        (await q1(ws, "select signal_id from lead_account where lead_id = $1", [l1.id]))[0]?.signal_id ? true : null,
      10_000,
    );
    await seed(ws, {
      accounts: [
        {
          id: "w-1",
          name: "Weber Pumpen AG",
          domain: "weber-pumpen.example",
          ownerId: "o-b",
          city: "Bremen",
          postcode: "28195",
        },
      ],
    });
    const l2 = dA.create(ws.eventId, {
      contact: { lastName: "Zwei", email: "b@weber-pumpen.example", company: "Weber Pumpen AG" },
      completed: true,
    });
    assert.equal((await dA.send(h, anna.token, [l2])).json.applied.length, 1);
    const r2 = await h.until(
      async () =>
        (await q1(ws, "select * from lead_account where lead_id = $1 and signal_id is not null", [l2.id]))[0] ?? null,
      10_000,
    );
    assert.notEqual(
      (r2 as any).signal_id,
      (await q1(ws, "select signal_id from lead_account where lead_id = $1", [l1.id]))[0].signal_id,
      "a new signal for the new owner",
    );
    assert.equal((r2 as any).owner_ref, "o-b");
    void r1;
  });
  // @relation(US-229-AC1, scope=range_end)

  // @relation(US-210, scope=range_start)
  test("the customer lookup: capturing roles only, rate-limited per person, every lookup audited; the CRM is asked once per cache period", async () => {
    const reviewer = await member(h, ws.ownerToken, "reviewer", [ws.eventId], "rev");
    assert.equal((await match(ws, reviewer.token, { company: "Müller GmbH" })).status, 403);
    const n0 = (await q1(ws, "select count(*)::int as n from audit_log where action = 'account.looked_up'"))[0].n;
    await match(ws, anna.token, { company: "Müller GmbH" });
    const n1 = (await q1(ws, "select count(*)::int as n from audit_log where action = 'account.looked_up'"))[0].n;
    assert.equal(n1, n0 + 1);
    const a = (await q1(ws, "select * from audit_log where action = 'account.looked_up' order by ts desc limit 1"))[0];
    assert.ok(!JSON.stringify(a).includes("Müller"), "the audit names how, not whom");
    // the limiter: 30 per minute and person (a fresh limiter so the earlier tests do not count)
    const saved = matchRate.limiter;
    matchRate.limiter = new RateLimiter({ perPrincipalPerMin: 3, perTenantPerMin: 100 });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await match(ws, anna.token, { company: `Probe ${i}` })).status);
      assert.deepEqual(codes, [200, 200, 200, 429]);
    } finally {
      matchRate.limiter = saved;
    }
    // the cache: a second lookup of the same company does not reach the CRM
    accountCaches.demo = true;
    try {
      accountCaches.match.clear();
      await match(ws, anna.token, { company: "Müller GmbH", email: "x@mueller.example" });
      assert.equal(
        (await h.call("POST", "/api/dev/fake-crm/outage", { token: ws.ownerToken, body: { down: 503 } })).status,
        200,
      );
      const again = await match(ws, anna.token, { company: "Müller GmbH", email: "x@mueller.example" });
      assert.equal(again.json.status, "matched", "answered from the cache while the CRM is down");
    } finally {
      accountCaches.demo = false;
      await h.call("POST", "/api/dev/fake-crm/outage", { token: ws.ownerToken, body: { down: null } });
    }
  });
  // @relation(US-210, scope=range_end)
});

describe("console key-account rule", () => {
  // @relation(US-229-AC2, scope=range_start)
  test("the field rule offers the CRM's own fields (label, type, options), never a typed API name; the stored list comes back as typed", async () => {
    const ws = await h.workspace("RevRule");
    const em = await member(h, ws.ownerToken, "event_manager", [ws.eventId], "em");
    const staff = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "staff");
    await seed(ws, {
      reset: true,
      accounts: [
        { id: "a1", name: "Alpha AG", ownerId: "o1", fields: { type: "KEY" } },
        { id: "a2", name: "Beta AG", ownerId: "o1", fields: { type: "OTHER" } },
      ],
      owners: [{ id: "o1", name: "O", email: "o@crm.example" }],
    });
    const f = await h.call("GET", `/api/key-accounts/fields?event=${ws.eventId}`, { token: em.token });
    assert.equal(f.status, 200, f.text);
    assert.equal(f.json.status, "ok");
    const type = f.json.fields.find((x: any) => x.name === "type");
    assert.deepEqual(type, { name: "type", label: "Company type", type: "picklist", options: ["KEY", "OTHER"] });
    assert.equal(
      (await h.call("GET", `/api/key-accounts/fields?event=${ws.eventId}`, { token: staff.token })).status,
      403,
    );
    await seed(ws, { noScope: true });
    assert.deepEqual((await h.call("GET", `/api/key-accounts/fields?event=${ws.eventId}`, { token: em.token })).json, {
      status: "off",
      reason: "scope_missing",
      fields: [],
    });
    await seed(ws, { noScope: false });
    const lines = ["Alpha AG", "beta.example", "Gamma GmbH;gamma.example"];
    assert.equal(
      (
        await h.call("PUT", `/api/key-accounts/rule?event=${ws.eventId}`, {
          token: em.token,
          body: { mode: "list", list: lines },
        })
      ).status,
      200,
    );
    const r = (await h.call("GET", `/api/key-accounts/rule?event=${ws.eventId}`, { token: em.token })).json;
    assert.deepEqual([r.mode, r.list, r.listCount], ["list", lines, 4]);
  });
  // @relation(US-229-AC2, scope=range_end)
});

describe("key-account delivery", () => {
  let ws: Ws;
  let lisa: Member;
  let jonas: Member;
  const dA = new NoteDevice();
  before(async () => {
    ws = await h.workspace("RevMail");
    await h.db.command(sys(ws), (tx) =>
      tx.q("update event set booth = 'B3', languages = '{en}', name = 'SPS 2026' where tenant_id = $1 and id = $2", [
        ws.tenantId,
        ws.eventId,
      ]),
    );
    lisa = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "lisa");
    jonas = await member(h, ws.ownerToken, "booth_staff", null, "jonas");
    await h.owner.query("update app_user set display_name = 'Lisa Schmidt' where id = $1", [uid(lisa)]);
    await h.owner.query("update app_user set display_name = 'Jonas Weber' where id = $1", [uid(jonas)]);
    await h.db.command(sys(ws), (tx) =>
      tx.q("update membership set phone = '+491705550123' where tenant_id = $1 and user_id = $2", [
        ws.tenantId,
        uid(lisa),
      ]),
    );
    await seed(ws, {
      reset: true,
      accounts: [
        { id: "k-m", name: "Müller GmbH", domain: "mueller.example", ownerId: "o-jonas" },
        { id: "k-p", name: "Petra Kunde AG", domain: "petra-kunde.example", ownerId: "o-petra" },
      ],
      owners: [
        { id: "o-jonas", name: "Jonas Weber", email: jonas.email },
        { id: "o-petra", name: "Petra Schulz", email: "petra.schulz@crm-owner.example" },
      ],
    });
  });
  const capture = async (company: string, email: string) => {
    const l = dA.create(ws.eventId, {
      contact: { firstName: "Vera", lastName: "Geheim", email, phone: "+49 170 5550199", company },
      completed: true,
    });
    assert.equal((await dA.send(h, lisa.token, [l])).json.applied.length, 1);
    await accountRow(ws, l.id);
    return l.id;
  };
  const signalFor = (leadId: string) =>
    h.until(
      async () =>
        (await q1(ws, "select * from booth_signal where kind = 'key_account' and lead_id = $1", [leadId]))[0] ?? null,
      10_000,
    ) as Promise<any>;
  const freshDay = () =>
    h.db.command(sys(ws), (tx) =>
      tx.q("delete from booth_signal where tenant_id = $1 and kind = 'key_account'", [ws.tenantId]),
    );

  // @relation(US-229-AC3, scope=range_start)
  test("the e-mail to an owner outside leadfair: no sign-in link; the colleague's name, phone and Teams; booth and event; the visitor only as the company", async () => {
    const before = mail.sent.length;
    const p = await capture("Petra Kunde AG", "einkauf@petra-kunde.example");
    const m = (await h.until(
      async () => mail.sent.slice(before).find((x) => x.to === "petra.schulz@crm-owner.example") ?? null,
      20_000,
    )) as (typeof mail.sent)[number];
    assert.equal(m.subject, "Petra Kunde AG (your customer) is at the booth now");
    const lines = m.text.trim().split("\n");
    assert.equal(lines.length, 3);
    assert.match(lines[0]!, /booth B3 at SPS 2026 now, talking to Lisa Schmidt/);
    assert.equal(lines[1], `Reach Lisa Schmidt: phone +491705550123 · Teams ${lisa.email}.`);
    assert.ok(!/https?:\/\//.test(m.text), "no link a non-member cannot open");
    for (const v of ["Vera", "Geheim", "einkauf@", "5550199"]) assert.ok(!m.text.includes(v), `${v} leaked`);
    // the capturer's line says how the owner was told
    const v = (await h.until(async () => {
      const r = await h.call("GET", `/api/accounts/lead/${p}`, { token: lisa.token });
      return r.json.alert === "emailed" ? r.json : null;
    }, 10_000)) as any;
    assert.equal(v.ownerName, "Petra Schulz");
  });
  // @relation(US-229-AC3, scope=range_end)

  // @relation(US-229-AC3, scope=range_start)
  test("a member owner who switched key-account alerts off gets neither push nor e-mail", async () => {
    await freshDay();
    const dev = await register(jonas.token);
    assert.equal(dev.r.status, 200, dev.r.text);
    assert.equal(
      (
        await h.call("PUT", "/api/push/prefs", {
          token: jonas.token,
          body: { handover: true, mention: true, help: true, key_account: false },
        })
      ).status,
      200,
    );
    const before = mail.sent.length;
    const p0 = provider.sent.length;
    const l = await capture("Müller GmbH", "k@mueller.example");
    const s = await signalFor(l);
    const ds = await settled(ws, s.id);
    assert.deepEqual(ds.map((x: any) => [x.channel, x.status, x.last_error]).sort(), [
      ["mail", "skipped", "switched_off"],
      ["push", "skipped", "switched_off"],
    ]);
    assert.equal(mail.sent.slice(before).filter((x) => x.to === jonas.email).length, 0);
    assert.equal(provider.sent.slice(p0).filter((x) => x.data.signalId === s.id).length, 0);
    await h.call("PUT", "/api/push/prefs", {
      token: jonas.token,
      body: { handover: true, mention: true, help: true, key_account: true },
    });
    await h.db.command(sys(ws), (tx) =>
      tx.q("delete from push_token where tenant_id = $1 and user_id = $2", [ws.tenantId, uid(jonas)]),
    );
  });
  // @relation(US-229-AC3, scope=range_end)

  // @relation(US-229-AC3, scope=range_start)
  test("a member owner whose push cannot arrive (token reported invalid) gets the e-mail instead, with the sign-in link", async () => {
    await freshDay();
    const dev = await register(jonas.token);
    provider.invalidTokens.add(dev.push);
    const before = mail.sent.length;
    const l = await capture("Müller GmbH", "z@mueller.example");
    const s = await signalFor(l);
    const m = (await h.until(
      async () => mail.sent.slice(before).find((x) => x.to === jonas.email) ?? null,
      20_000,
    )) as (typeof mail.sent)[number];
    assert.match(
      m.text,
      /Open the conversation \(sign-in required\): https:\/\/app\.leadfair\.test\/s\//,
      "a member can sign in",
    );
    const link = /https:\/\/app\.leadfair\.test\/s\/(\S+)/.exec(m.text)?.[1] ?? assert.fail("no link");
    const go = await h.call("GET", `/s/${link}`);
    assert.equal(go.status, 302);
    assert.equal(go.headers.get("location"), `https://app.leadfair.test/console/leads/${l}`);
    assert.equal((await h.call("GET", `/s/${link.slice(0, -2)}xx`)).status, 404, "a forged link is refused");
    const ds = await settled(ws, s.id);
    assert.deepEqual(ds.map((x: any) => [x.channel, x.status]).sort(), [
      ["mail", "succeeded"],
      ["push", "dead"],
    ]);
    provider.invalidTokens.clear();
  });
  // @relation(US-229-AC3, scope=range_end)

  // @relation(US-229-AC3, scope=range_start)
  test("two deliveries of the owner e-mail at the same time send it once", async () => {
    await freshDay();
    const before = mail.sent.length;
    const l = await capture("Petra Kunde AG", "zwei@petra-kunde.example");
    const s = await signalFor(l);
    await settled(ws, s.id, "mail");
    // replay the mail delivery twice in parallel (a lease timeout / a crash after the send)
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "update push_send set status = 'sending', updated_at = now() - interval '2 minutes' where tenant_id = $1 and signal_id = $2 and device_id = 'mail:owner'",
        [ws.tenantId, s.id],
      ),
    );
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "update booth_signal_delivery set status = 'retrying', next_attempt_at = now() where tenant_id = $1 and signal_id = $2 and channel = 'mail'",
        [ws.tenantId, s.id],
      ),
    );
    const ch = new OwnerMailChannel(() => ({
      db: h.db,
      mail,
      mailFrom: "alerts@leadfair.test",
      publicUrl: "https://app.leadfair.test",
      hashSecret: TEST_HASH_SECRET,
    }));
    const sig = {
      id: s.id,
      tenantId: ws.tenantId,
      eventId: ws.eventId,
      kind: "key_account" as const,
      leadId: l,
      sourceId: "k-p",
      dedupeKey: s.dedupe_key,
      recipients: [],
      actorUserId: uid(lisa),
      actorLabel: "Lisa",
      createdAt: new Date().toISOString(),
      expiresAt: null,
    };
    const d = {
      signal: sig,
      view: { company: "Petra Kunde AG", actorFirstName: "Lisa" },
      attempt: 2,
      collapseKey: "x",
    };
    const rs = await Promise.all([ch.deliver(d), ch.deliver(d)]);
    assert.equal(rs.filter((r) => r.status === "sent").length, 1, JSON.stringify(rs));
    assert.equal(
      mail.sent.slice(before).filter((x) => x.messageId === `<keyacc.${s.id}@leadfair>`).length,
      2,
      "the first delivery's mail + exactly one replay",
    );
  });
  // @relation(US-229-AC3, scope=range_end)

  // @relation(US-229, scope=range_start)
  test("the owner sees who captured it and answers 'I'm coming': a note in the conversation and a push to the capturer; nobody else can", async () => {
    await freshDay();
    const lisaDev = await register(lisa.token);
    const dev = await register(jonas.token);
    const l = await capture("Müller GmbH", "c@mueller.example");
    const s = await signalFor(l);
    await settled(ws, s.id, "push");
    const v = (await h.call("GET", `/api/accounts/lead/${l}`, { token: jonas.token })).json;
    assert.deepEqual(
      [
        v.viewerIsOwner,
        v.capturer?.userId,
        v.capturer?.name,
        v.capturer?.phone,
        v.capturer?.teams,
        v.signalId,
        v.alert,
      ],
      [true, uid(lisa), "Lisa Schmidt", "+491705550123", lisa.email, s.id, "notified"],
    );
    const lv = (await h.call("GET", `/api/accounts/lead/${l}`, { token: lisa.token })).json;
    assert.deepEqual(
      [lv.viewerIsOwner, lv.capturer, lv.signalId],
      [false, null, null],
      "the capturer gets no owner card",
    );
    assert.equal((await h.call("POST", `/api/signals/${s.id}/coming`, { token: lisa.token, body: {} })).status, 403);
    const r = await h.call("POST", `/api/signals/${s.id}/coming`, { token: jonas.token, body: {} });
    assert.equal(r.status, 200, r.text);
    assert.equal(
      (await h.call("POST", `/api/signals/${s.id}/coming`, { token: jonas.token, body: {} })).json.again,
      true,
      "a second tap writes nothing",
    );
    const notes = await q1(ws, "select body, author_user_id, mentions from note_entry where lead_id = $1", [l]);
    assert.equal(notes.length, 1);
    assert.deepEqual(
      [notes[0].body, notes[0].author_user_id, notes[0].mentions],
      ["On my way to the booth.", uid(jonas), [uid(lisa)]],
    );
    const push = (await h.until(
      async () => provider.sent.find((m) => m.token === lisaDev.push && m.data.kind === "mention") ?? null,
      10_000,
    )) as (typeof provider.sent)[number];
    assert.equal(`${push.title} / ${push.body}`, "Müller GmbH / Jonas is coming to the booth");
    const after = (await h.until(async () => {
      const x = await h.call("GET", `/api/accounts/lead/${l}`, { token: lisa.token });
      return x.json.alert === "coming" ? x.json : null;
    }, 5_000)) as any;
    assert.equal(after.alert, "coming");
    void dev;
  });
  // @relation(US-229, scope=range_end)

  // @relation(US-229, scope=range_start)
  test("the key-account push reads '<company> · your customer' / 'at booth B3 now, with Lisa'; it carries no CRM account id", async () => {
    const m = provider.sent.filter((x) => x.data.kind === "key_account").at(-1)!;
    assert.equal(m.title, "Müller GmbH · your customer");
    assert.equal(m.body, "at booth B3 now, with Lisa");
    assert.ok(!JSON.stringify(m).includes("k-m"), "the CRM account id stays at home");
    assert.equal(m.data.sourceId, m.data.signalId);
    assert.equal(m.collapseKey, `key_account:${m.data.signalId}`);
    assert.equal(m.channelId, "key_account");
  });
  // @relation(US-229, scope=range_end)
});

describe("push channel and routes", () => {
  let ws: Ws;
  let anna: Member;
  let jonas: Member;
  let mia: Member;
  let conv = "";
  const dA = new NoteDevice();
  before(async () => {
    ws = await h.workspace("RevPush");
    anna = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "anna");
    jonas = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "jonas");
    mia = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "mia");
    await h.owner.query("update app_user set display_name = 'Nadine Kraft' where id = $1", [uid(anna)]);
    const c = dA.create(ws.eventId, { contact: { lastName: "X", company: "Visit AG" }, completed: true });
    assert.equal((await dA.send(h, anna.token, [c])).json.applied.length, 1);
    conv = c.id;
  });

  // @relation(US-249-AC4, scope=range_start)
  test("a configuration error keeps every token (dead letter, no deletion); an APNs BadDeviceToken deletes only when another iOS token was accepted recently", async () => {
    const a = await register(jonas.token);
    provider.script.push({ status: "failed", error: "SENDER_ID_MISMATCH" });
    const s1 = await h.db.command(sys(ws), (tx) =>
      h.signals.emit(tx, {
        kind: "mention",
        eventId: ws.eventId,
        leadId: conv,
        sourceId: randomUUID(),
        recipients: [uid(jonas)],
        actorLabel: "Nadine",
      }),
    );
    const [d1] = await settled(ws, s1.id);
    assert.equal(d1.status, "dead");
    assert.equal(
      (await q1(ws, "select count(*)::int as n from push_token where token = $1", [a.push]))[0].n,
      1,
      "a wrong FCM project deletes nothing",
    );
    // iOS: BadDeviceToken with no other iOS success in 24 h = sandbox / production mix-up: kept
    const ios = await register(mia.token, { platform: "ios", push: randomBytes(32).toString("hex") });
    provider.script.push({ status: "invalid_token", error: "BadDeviceToken" });
    const s2 = await h.db.command(sys(ws), (tx) =>
      h.signals.emit(tx, {
        kind: "mention",
        eventId: ws.eventId,
        leadId: conv,
        sourceId: randomUUID(),
        recipients: [uid(mia)],
        actorLabel: "Nadine",
      }),
    );
    await settled(ws, s2.id);
    assert.equal((await q1(ws, "select count(*)::int as n from push_token where token = $1", [ios.push]))[0].n, 1);
    // another iOS token was accepted: now BadDeviceToken really means this token
    const ios2 = await register(anna.token, { platform: "ios", push: randomBytes(32).toString("hex") });
    const s3 = await h.db.command(sys(ws), (tx) =>
      h.signals.emit(tx, {
        kind: "mention",
        eventId: ws.eventId,
        leadId: conv,
        sourceId: randomUUID(),
        recipients: [uid(anna)],
        actorLabel: "Mia",
      }),
    );
    await settled(ws, s3.id);
    provider.script.push({ status: "invalid_token", error: "BadDeviceToken" });
    const s4 = await h.db.command(sys(ws), (tx) =>
      h.signals.emit(tx, {
        kind: "mention",
        eventId: ws.eventId,
        leadId: conv,
        sourceId: randomUUID(),
        recipients: [uid(mia)],
        actorLabel: "Nadine",
      }),
    );
    await settled(ws, s4.id);
    assert.equal((await q1(ws, "select count(*)::int as n from push_token where token = $1", [ios.push]))[0].n, 0);
    void ios2;
  });
  // @relation(US-249-AC4, scope=range_end)

  // @relation(US-249-AC4, scope=range_start)
  test("a device claimed by a running delivery is not pushed a second time; parallel sends finish a large team quickly", async () => {
    const b = await register(mia.token);
    const s = await h.db.command(sys(ws), async (tx) => {
      const x = await h.signals.emit(tx, {
        kind: "mention",
        eventId: ws.eventId,
        leadId: conv,
        sourceId: randomUUID(),
        recipients: [uid(mia)],
        actorLabel: "Nadine",
      });
      // another delivery claimed the device a moment ago (still in flight)
      await tx.q(
        "insert into push_send (tenant_id, signal_id, device_id, status, attempts, provider) values ($1, $2, $3, 'sending', 1, 'mock')",
        [ws.tenantId, x.id, b.deviceId],
      );
      return x;
    });
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(
      provider.sent.filter((m) => m.data.signalId === s.id).length,
      0,
      "the fresh claim stays with the other delivery",
    );
    const d = (await q1(ws, "select status, last_error from booth_signal_delivery where signal_id = $1", [s.id]))[0];
    assert.deepEqual([d.status, d.last_error], ["retrying", "claimed_elsewhere"]);
    // 30 devices with a 150 ms provider: parallel (pool of 10), not 4.5 s in a row
    const many: Member[] = [];
    for (let i = 0; i < 30; i++) many.push(await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "crowd"));
    for (const m of many) await register(m.token);
    provider.delayMs = 150;
    try {
      const t0 = Date.now();
      const s2 = await h.db.command(sys(ws), (tx) =>
        h.signals.emit(tx, {
          kind: "mention",
          eventId: ws.eventId,
          leadId: conv,
          sourceId: randomUUID(),
          recipients: many.map(uid),
          actorLabel: "Nadine",
        }),
      );
      const [d2] = await settled(ws, s2.id);
      assert.equal(d2.status, "succeeded");
      assert.equal(provider.sent.filter((m) => m.data.signalId === s2.id).length, 30);
      assert.ok(Date.now() - t0 < 3_000, `30 x 150 ms in parallel: ${Date.now() - t0} ms`);
    } finally {
      provider.delayMs = 0;
    }
  });
  // @relation(US-249-AC4, scope=range_end)

  // @relation(US-247-AC3, scope=range_start)
  test("one phone cannot flood the team: 100 help requests in one batch ring once; a person's mentions are capped per minute", async () => {
    const muts = Array.from({ length: 100 }, () =>
      helpRequestMutation(dA.hlc, { id: randomUUID(), eventId: ws.eventId, topic: "x" }),
    );
    const r = await dA.send(h, anna.token, muts);
    assert.equal(r.json.applied.length, 100, "every request is stored (the app shows them)");
    const n = (
      await q1(ws, "select count(*)::int as n from booth_signal where kind = 'help' and actor_user_id = $1", [
        uid(anna),
      ])
    )[0].n;
    assert.equal(n, 1, "one open request per requester rings the team");
    // a batch of note entries mentioning everybody: at most BATCH_SIGNAL_CAP signals
    const notes = Array.from({ length: 40 }, () => {
      const id = uuidv7();
      const x = dA.note(conv, "@all", { id });
      x.patches.push({ path: "mentions", value: [uid(jonas), uid(mia)], hlc: dA.hlc.now(), base: null });
      return x;
    });
    assert.equal((await dA.send(h, anna.token, notes)).json.applied.length, 40);
    const m = (
      await q1(
        ws,
        "select count(*)::int as n from booth_signal where kind = 'mention' and actor_user_id = $1 and created_at > now() - interval '1 minute'",
        [uid(anna)],
      )
    )[0].n;
    assert.ok(m <= Math.min(BATCH_SIGNAL_CAP, 10), `${m} mention signals`);
    // the colleague appears with the display name's first word
    const sig = (
      await q1(ws, "select actor_label from booth_signal where kind = 'mention' and actor_user_id = $1 limit 1", [
        uid(anna),
      ])
    )[0];
    assert.equal(sig.actor_label, "Nadine");
    // hand-over ping-pong is capped by the same per-person limit
    const hand = Array.from({ length: 14 }, (_, i) =>
      handoverMutation(dA.hlc, { leadId: conv, toUserId: i % 2 ? uid(anna) : uid(jonas) }),
    );
    for (const x of hand) await dA.send(h, anna.token, [x]);
    const ho = (
      await q1(
        ws,
        "select count(*)::int as n from booth_signal where kind = 'handover' and created_at > now() - interval '1 minute'",
      )
    )[0].n;
    assert.ok(ho <= 10, `${ho} hand-over signals`);
  });
  // @relation(US-247-AC3, scope=range_end)

  // @relation(US-249, scope=range_start)
  test("the push channel sends at most RECIPIENT_CAP pushes of a kind per person and minute", async () => {
    const x = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "capped");
    const dev = await register(x.token);
    const ids: string[] = [];
    for (let i = 0; i < RECIPIENT_CAP + 2; i++) {
      const s = await h.db.command(sys(ws), (tx) =>
        h.signals.emit(tx, {
          kind: "mention",
          eventId: ws.eventId,
          leadId: conv,
          sourceId: randomUUID(),
          recipients: [uid(x)],
          actorLabel: "Nadine",
        }),
      );
      await settled(ws, s.id);
      ids.push(s.id);
    }
    assert.equal(provider.sent.filter((m) => m.token === dev.push).length, RECIPIENT_CAP);
    const last = (
      await q1(ws, "select status, last_error from booth_signal_delivery where signal_id = $1", [ids.at(-1)])
    )[0];
    assert.deepEqual([last.status, last.last_error], ["skipped", "rate_capped"]);
  });
  // @relation(US-249, scope=range_end)

  // @relation(US-229-AC6, scope=range_start)
  test("opens: only a recipient's tap counts, stored per event, kind and day without a signal or person; few signals show no opened count", async () => {
    const s = await h.db.command(sys(ws), (tx) =>
      h.signals.emit(tx, {
        kind: "key_account",
        eventId: ws.eventId,
        leadId: conv,
        sourceId: "acc-x",
        dedupeKey: `key_account:acc-x:o:${ws.eventId}:2099-01-01`,
        recipients: [uid(jonas)],
        actorLabel: "Nadine",
      }),
    );
    assert.equal(
      (await h.call("POST", `/api/signals/${s.id}/opened`, { token: anna.token, body: {} })).status,
      403,
      "not a recipient",
    );
    assert.equal((await h.call("POST", `/api/signals/${s.id}/opened`, { token: jonas.token, body: {} })).status, 200);
    const cols = (
      await h.owner.query(
        "select column_name from information_schema.columns where table_name = 'booth_signal_open_count' order by ordinal_position",
      )
    ).rows.map((r) => r.column_name);
    assert.deepEqual(cols, ["tenant_id", "event_id", "kind", "day", "opened"], "no signal id, no person");
    assert.equal((await h.owner.query("select to_regclass('booth_signal_open') as t")).rows[0].t, null);
    const em = await member(h, ws.ownerToken, "event_manager", [ws.eventId], "em");
    const st = (await h.call("GET", `/api/signals/stats?event=${ws.eventId}`, { token: em.token })).json;
    const ka = st.find((x: any) => x.kind === "key_account");
    assert.equal(ka.signals < STATS_MIN_SIGNALS ? ka.opened : 0, null, "below the minimum no opened count");
    const mention = st.find((x: any) => x.kind === "mention");
    assert.ok(mention.signals >= STATS_MIN_SIGNALS && typeof mention.opened === "number");
  });
  // @relation(US-229-AC6, scope=range_end)

  // @relation(US-249-AC1, scope=range_start)
  test("only a phone's device session registers a token outside dev; a colleague's live token is never taken over", async () => {
    const dev = {
      session: {
        id: "s",
        kind: "device" as const,
        deviceId: "dev-1",
        expiresAt: "",
        tenantId: null,
        uploadOnly: false,
      },
    };
    const con = {
      session: { id: "s", kind: "console" as const, deviceId: null, expiresAt: "", tenantId: null, uploadOnly: false },
    };
    assert.equal(pushRegistration(dev, "dev-1", false), "ok");
    assert.equal(pushRegistration(dev, "dev-2", false), "other_device");
    assert.equal(pushRegistration(con, "dev-1", false), "no_device_session");
    assert.equal(pushRegistration(con, "dev-1", true), "no_device_session", "a console session never, also in dev");
    assert.equal(pushRegistration({}, "dev-1", false), "no_device_session", "a bare IdP token outside dev");
    assert.equal(pushRegistration({}, "dev-1", true), "ok", "the dev harness");
    // a colleague's live token is never taken over
    const tok = fcm();
    const mine = await register(jonas.token, { push: tok });
    assert.equal(mine.r.status, 200);
    const steal = await register(mia.token, { push: tok });
    assert.equal(steal.r.status, 409);
    assert.equal((await q1(ws, "select user_id from push_token where token = $1", [tok]))[0].user_id, uid(jonas));
    const move = await register(jonas.token, { push: tok });
    assert.equal(move.r.status, 200, "the same person's reinstall moves the token");
    assert.deepEqual(
      (await q1(ws, "select device_id from push_token where token = $1", [tok])).map((r) => r.device_id),
      [move.deviceId],
    );
  });
  // @relation(US-249-AC1, scope=range_end)
});
