// @relation(US-337, scope=file)
// The CRM is down during the fair. One incident instead of red rows, a calm booth state
// (crm_status = paused through the sync projection), one reconnect mail on 401, and a drain with 0
// duplicates. The 2-minute threshold is shortened for the test (harness incident config).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { PAUSED_REASON } from "../../apps/api/src/crm/incidents.ts";
import { allSynced, conversation, quiet, syncOf } from "./crm-helpers.ts";

let h: Harness;
const THRESHOLD = 1_500;
before(async () => {
  h = await harness({ incident: { thresholdMs: THRESHOLD, probeMs: 400, retryMs: 300 } });
});
after(() => h?.stop());

// distinct people: the resolver drops digits from names, so "Rain1" and "Rain2" would be one person
const NAMES = [
  "Albers",
  "Brandt",
  "Claasen",
  "Dietz",
  "Ebert",
  "Fuchs",
  "Grote",
  "Haas",
  "Imhof",
  "Jansen",
  "Kranz",
  "Lorenz",
];
const incidents = async (token: string) => (await h.call("GET", "/api/crm/incidents", { token })).json as any[];
const paused = (ws: { tenantId: string }, ids: string[]) =>
  h.until(
    async () =>
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query(
            "select count(*)::int as n from lead where tenant_id = $1 and id = any($2) and crm_status = 'paused'",
            [ws.tenantId, ids],
          ),
        )
      ).rows[0].n === ids.length,
    20_000,
  );

// @relation(US-337-AC1, US-337-AC3, scope=range_start)
test("5xx for longer than the threshold: booth phones show 'CRM paused' (no error), the console one incident with cause and start time", async () => {
  const ws = await h.workspace("Outage");
  const fake = h.fakeCrm(ws.tenantId);
  fake.down = { status: 503 };
  const t0 = Date.now();
  const leads = [];
  for (let i = 0; i < 4; i++)
    leads.push(
      await conversation(h, ws, {
        contact: { firstName: "O", lastName: NAMES[i]!, email: `o${i}@outage.test`, company: "Outage AG" },
      }),
    );
  const ids = leads.map((l) => l.id);
  // inside the threshold: quiet retries, never the error queue
  const early = await syncOf(h, ws, ids[0]!);
  assert.notEqual(early.status, "error");
  await paused(ws, ids);
  assert.ok(Date.now() - t0 >= THRESHOLD - 200, "paused only after the threshold");
  const s = await syncOf(h, ws, ids[1]!);
  assert.equal(s.crm_status, "paused");
  assert.equal(s.crm_reason, PAUSED_REASON, "Saved. CRM is paused; we send automatically");
  const proj = (await h.owner.query("select crm_status, crm_reason from sync.lead_v where id = $1", [ids[1]])).rows[0];
  assert.deepEqual(
    [proj?.crm_status, proj?.crm_reason],
    ["paused", PAUSED_REASON],
    "the device sees it through the sync projection",
  );
  assert.equal(
    ((await h.call("GET", "/api/sync-errors", { token: ws.ownerToken })).json as any[]).length,
    0,
    "no red rows",
  );
  const inc = await incidents(ws.ownerToken);
  assert.equal(inc.length, 1, "one incident");
  assert.equal(inc[0].cause, "unavailable");
  assert.ok(Date.parse(inc[0].startedAt) >= t0 - 1000 && Date.parse(inc[0].startedAt) <= Date.now());
  assert.equal(inc[0].closedAt, null);
  assert.equal(inc[0].pausedLeads, 4);
  assert.match(inc[0].banner, /not reachable since \d\d:\d\d UTC\. 4 leads wait/);
  assert.equal(
    (await h.call("GET", "/api/crm/incidents", { token: ws.deviceKey })).status,
    403,
    "device keys do not read incidents",
  );

  // Same outage: the CRM comes back; lost responses during the drain still write nothing twice
  let lose = 2;
  fake.faults = (op) => (op === "create" && lose-- > 0 ? "after" : undefined);
  fake.down = null;
  await allSynced(h, ws, ids, 40_000);
  await quiet(h);
  assert.equal(fake.contacts.size, 4, "0 duplicates");
  assert.equal(fake.activities.length, 4);
  // lost responses during the drain (1.5 s threshold in this test) may open a short second incident; every
  // incident closes and together they count each lead once
  const all = await incidents(ws.ownerToken);
  assert.ok(
    all.every((x) => x.closedAt),
    "the banner closes",
  );
  assert.equal(
    all.reduce((n, x) => n + x.sentAfter, 0),
    4,
  );
  assert.match(all[0].banner, /^\d leads? sent after the outage\.$/);
  assert.equal((await syncOf(h, ws, ids[0]!)).crm_status, "synced");
});
// @relation(US-337-AC1, US-337-AC3, scope=range_end)

// @relation(US-337-AC3, scope=range_start)
test("the queue drains with 0 duplicates after a long outage with many leads", async () => {
  const ws = await h.workspace("Drain");
  const fake = h.fakeCrm(ws.tenantId);
  fake.down = { status: 503 };
  const ids: string[] = [];
  for (let i = 0; i < 12; i++)
    ids.push(
      (
        await conversation(h, ws, {
          contact: {
            firstName: "D",
            lastName: NAMES[i]!,
            email: `d${i}@${["nordlicht", "suedwind", "westhafen"][i % 3]}.test`,
            company: ["Nordlicht GmbH", "Suedwind AG", "Westhafen KG"][i % 3]!,
          },
          notes: [`note ${i}`],
        })
      ).id,
    );
  await paused(ws, ids);
  fake.down = null;
  await allSynced(h, ws, ids, 40_000);
  await quiet(h);
  assert.equal(fake.contacts.size, 12);
  assert.equal(fake.companies.size, 3);
  assert.equal(fake.activities.length, 12);
  assert.equal(fake.entryNotes.length, 12);
  const inc = (await incidents(ws.ownerToken))[0];
  const dbg = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select id, paused_leads, sent_after, opened_at, closed_at from crm_incident where tenant_id = $1", [
        ws.tenantId,
      ]),
    )
  ).rows;
  const log = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select message from sync_attempt where tenant_id = $1 and lead_id = $2 order by id", [
        ws.tenantId,
        ids[5],
      ]),
    )
  ).rows.map((r) => r.message);
  assert.deepEqual([inc.pausedLeads, inc.sentAfter], [12, 12], JSON.stringify({ dbg, log }));
});
// @relation(US-337-AC3, scope=range_end)

// @relation(US-337-AC2, scope=range_start)
test("a revoked token (401): one reconnect e-mail to the CRM admins, however many leads and probes", async () => {
  const ws = await h.workspace("Revoke");
  const admin = `admin-${Date.now()}@revoke.test`;
  await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email: admin, role: "admin" } });
  await h.call("POST", "/api/members", {
    token: ws.ownerToken,
    body: { email: `staff-${Date.now()}@revoke.test`, role: "booth_staff" },
  });
  const fake = h.fakeCrm(ws.tenantId);
  fake.down = { status: 401 };
  const ids: string[] = [];
  for (let i = 0; i < 3; i++)
    ids.push(
      (
        await conversation(h, ws, {
          contact: { firstName: "R", lastName: NAMES[i]!, email: `r${i}@revoke.test`, company: "Revoke AG" },
        })
      ).id,
    );
  await paused(ws, ids);
  await new Promise((r) => setTimeout(r, 1_500)); // several probes while still down
  const mails = h.mail.sent.filter((m) => m.subject === "leadfair: reconnect your CRM");
  assert.deepEqual(
    mails.map((m) => m.to).sort(),
    [admin, ws.ownerEmail].sort(),
    "one mail per CRM admin (owner, admin), none to booth staff",
  );
  assert.match(mails[0]!.text, /reconnect the CRM/);
  const inc = (await incidents(ws.ownerToken))[0];
  assert.equal(inc.cause, "auth");
  assert.equal(inc.reconnectMailSent, true);
  fake.down = null; // reconnected
  await allSynced(h, ws, ids, 40_000);
  assert.equal(
    h.mail.sent.filter((m) => m.subject === "leadfair: reconnect your CRM" && m.tags?.tenant === ws.tenantId).length,
    2,
    "still one per admin",
  );
  assert.equal(fake.contacts.size, 3);
});
// @relation(US-337-AC2, scope=range_end)

// @relation(US-337, scope=range_start)
test("a short blip (one 5xx) is retried quietly and opens no incident", async () => {
  const ws = await h.workspace("Notoutage");
  const fake = h.fakeCrm(ws.tenantId);
  fake.faults = (op) => (op === "create" ? "before" : undefined);
  const l = await conversation(h, ws, {
    contact: { firstName: "V", lastName: "Alid", email: "v@notoutage.test", company: "Valid AG" },
  });
  // "before" = 503 without effect: an outage signal, quietly retried
  await h.until(async () => (await syncOf(h, ws, l.id)).reason?.includes("retrying"));
  fake.faults = undefined;
  await allSynced(h, ws, [l.id]);
  assert.equal(((await incidents(ws.ownerToken)) as any[]).length, 0, "a short blip opens no incident");
});
// @relation(US-337, scope=range_end)

// @relation(US-337-AC1, scope=range_start)
test("a test puts the demo CRM into an outage through the API: the booth sees 'paused'; switched back, the leads drain", async () => {
  const ws = await h.workspace("OutageRoute");
  assert.equal(
    (await h.call("POST", "/api/dev/fake-crm/outage", { token: ws.deviceKey, body: { down: 503 } })).status,
    403,
    "owner / admin only",
  );
  assert.equal(
    (await h.call("POST", "/api/dev/fake-crm/outage", { token: ws.ownerToken, body: { down: 503 } })).status,
    200,
  );
  const l = await conversation(h, ws, {
    contact: { firstName: "O", lastName: "Route", email: "o.route@outage.test", company: "Outage AG" },
  });
  await paused(ws, [l.id]);
  assert.equal((await syncOf(h, ws, l.id)).crm_status, "paused");
  assert.equal(
    (await h.call("POST", "/api/dev/fake-crm/outage", { token: ws.ownerToken, body: { down: null } })).status,
    200,
  );
  await allSynced(h, ws, [l.id]);
});
// @relation(US-337-AC1, scope=range_end)
