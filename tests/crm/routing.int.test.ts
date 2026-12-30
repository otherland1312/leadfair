// @relation(US-344, US-332, US-334, US-336, scope=file)
// Territory routing light (key account -> postal code -> country, owner as CRM owner,
// needs-owner queue, daily digest), error suggestion + apply to N, CRM card.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { runDigest } from "../../apps/api/src/routing/digest.ts";
import { allSynced, conversation, member, quiet } from "./crm-helpers.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

const ownerOf = async (ws: { tenantId: string }, id: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select owner_user_id, owner_label, owner_source from lead where id = $1", [id]),
    )
  ).rows[0];

// @relation(US-344-AC1, scope=range_start)
test("the first matching rule (key account -> postal code -> country) sets the owner on sync and as the CRM owner", async () => {
  const ws = await h.workspace("Route");
  const schulz = await member(h, ws, `m.schulz-${Date.now()}@route.test`, "booth_staff", [ws.eventId]);
  const huber = await member(h, ws, `a.huber-${Date.now()}@route.test`);
  const kam = await member(h, ws, `kam-${Date.now()}@route.test`);
  const emails = new Map(
    (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select u.id, u.email from app_user u where u.id = any($1)", [[schulz, huber, kam]]),
      )
    ).rows.map((r) => [r.id, r.email]),
  );
  const fake = h.fakeCrm(ws.tenantId);
  fake.owners.set(emails.get(schulz)!, "crm-user-schulz");
  fake.owners.set(emails.get(kam)!, "crm-user-kam");
  const put = await h.call("PUT", "/api/routing-rules", {
    token: ws.ownerToken,
    body: {
      eventId: ws.eventId,
      rules: [
        { kind: "country", countries: ["Austria", "CH"], ownerUserId: huber },
        { kind: "postcode", country: "Germany", from: "30000", to: "31999", ownerUserId: schulz },
        {
          kind: "key_account",
          names: ["Kessler Antriebe GmbH"],
          domains: ["https://www.kessler.example"],
          ownerUserId: kam,
        },
      ],
    },
  });
  assert.equal(put.status, 200, put.text);
  assert.deepEqual(
    put.json.rules.map((r: any) => r.sentence),
    [
      `Country AT, CH → ${emails.get(huber)}`,
      `DE PLZ 30000–31999 → ${emails.get(schulz)}`,
      `Key account kessler antriebe, kessler.example → ${emails.get(kam)}`,
    ],
  );
  const hannover = await conversation(h, ws, {
    contact: {
      firstName: "Hans",
      lastName: "Hannover",
      email: "hans@hannover-gmbh.test",
      company: "Hannover Werk GmbH",
      zip: "30159",
      country: "Germany",
    },
    rating: "A",
  });
  const kessler = await conversation(h, ws, {
    contact: {
      firstName: "Kurt",
      lastName: "Kessler",
      email: "kurt@kessler.example",
      company: "Kessler Antriebe",
      zip: "30159",
    },
    rating: "B",
  });
  const wien = await conversation(h, ws, {
    contact: {
      firstName: "Wilma",
      lastName: "Wien",
      email: "w@wien-ag.test",
      company: "Wien AG",
      zip: "1010",
      country: "Österreich",
    },
  });
  const munich = await conversation(h, ws, {
    contact: {
      firstName: "Max",
      lastName: "München",
      email: "max@muenchen.test",
      company: "München KG",
      zip: "80331",
      country: "DE",
    },
    rating: "A",
  });
  assert.deepEqual(
    [(await ownerOf(ws, hannover.id)).owner_user_id, (await ownerOf(ws, hannover.id)).owner_source],
    [schulz, "rule"],
    "postal code",
  );
  assert.equal((await ownerOf(ws, hannover.id)).owner_label, emails.get(schulz));
  assert.equal((await ownerOf(ws, kessler.id)).owner_user_id, kam, "key account wins over the postal code");
  assert.equal((await ownerOf(ws, wien.id)).owner_user_id, huber, "country");
  assert.equal((await ownerOf(ws, munich.id)).owner_source, "unrouted", "no rule matched: needs owner");
  // PO decision m11: a postcode rule needs a known country; without one the next rule (or the default) applies
  const noCountry = await conversation(h, ws, {
    contact: {
      firstName: "Nora",
      lastName: "Nocountry",
      email: "nora@nocountry.test",
      company: "Nocountry GmbH",
      zip: "30159",
    },
    complete: false,
  });
  assert.equal((await ownerOf(ws, noCountry.id)).owner_source, "unrouted");
  // the device sees the owner through the sync projection (team view)
  const proj = (await h.owner.query("select owner_user_id, owner_label from sync.lead_v where id = $1", [hannover.id]))
    .rows[0];
  assert.equal(proj?.owner_user_id, schulz);
  await allSynced(h, ws, [hannover.id, kessler.id, wien.id, munich.id]);
  const byEmail = (e: string) => [...fake.contacts.values()].find((c) => c.email === e)!;
  assert.equal(byEmail("hans@hannover-gmbh.test").ownerId, "crm-user-schulz", "written as the CRM owner");
  assert.equal(byEmail("kurt@kessler.example").ownerId, "crm-user-kam");
  assert.equal(byEmail("w@wien-ag.test").ownerId, undefined, "an owner without a CRM user leaves the CRM default");
  assert.match(
    fake.activities.find(
      (a) => a.contactId === [...fake.contacts.entries()].find(([, c]) => c.email === "hans@hannover-gmbh.test")![0],
    )!.body,
    new RegExp(`Owner: ${emails.get(schulz)!.replace(".", "\\.")}`),
  );

  // needs owner (console office view) + one-click assignment, which routing never changes again
  const queue = await h.call("GET", `/api/routing/needs-owner?event=${ws.eventId}`, { token: ws.ownerToken });
  assert.deepEqual(queue.json.map((x: any) => x.id).sort(), [munich.id, noCountry.id].sort());
  const asg = await h.call("POST", `/api/leads/${munich.id}/owner`, {
    token: ws.ownerToken,
    body: { ownerUserId: huber },
  });
  assert.equal(asg.status, 200, asg.text);
  assert.deepEqual(
    [(await ownerOf(ws, munich.id)).owner_user_id, (await ownerOf(ws, munich.id)).owner_source],
    [huber, "manual"],
  );
  assert.deepEqual(
    (await h.call("GET", `/api/routing/needs-owner?event=${ws.eventId}`, { token: ws.ownerToken })).json.map(
      (x: any) => x.id,
    ),
    [noCountry.id],
  );
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q('update lead set contact = contact || \'{"zip": "30161"}\'::jsonb where id = $1', [munich.id]),
  );
  assert.equal((await ownerOf(ws, munich.id)).owner_user_id, huber, "a manual owner stays");
  await quiet(h);
});
// @relation(US-344-AC1, scope=range_end)

// @relation(US-344, scope=range_start)
test("authorisation: booth staff cannot set rules or owners; an owner must be a member with access to the event", async () => {
  const ws = await h.workspace("Routeauth");
  const staffEmail = `staff-${Date.now()}@routeauth.test`;
  const staff = await member(h, ws, staffEmail, "booth_staff", [ws.eventId]);
  const staffToken = await h.login(staffEmail);
  const other = await h.call("POST", "/api/events", {
    token: ws.ownerToken,
    body: {
      slug: "other",
      name: "Other Messe",
      questionnaire: (await h.call("GET", `/api/events/${ws.eventId}`, { token: ws.ownerToken })).json.questionnaire,
    },
  });
  const rule = { kind: "country", countries: ["DE"], ownerUserId: staff };
  assert.equal(
    (await h.call("PUT", "/api/routing-rules", { token: staffToken, body: { eventId: ws.eventId, rules: [rule] } }))
      .status,
    403,
  );
  assert.equal(
    (await h.call("PUT", "/api/routing-rules", { token: ws.deviceKey, body: { eventId: ws.eventId, rules: [rule] } }))
      .status,
    403,
  );
  const outsider = await h.call("PUT", "/api/routing-rules", {
    token: ws.ownerToken,
    body: { eventId: other.json.id, rules: [rule] },
  });
  assert.equal(outsider.status, 422, "the staff member has no access to the other event");
  const stranger = await h.call("PUT", "/api/routing-rules", {
    token: ws.ownerToken,
    body: { eventId: ws.eventId, rules: [{ ...rule, ownerUserId: "00000000-0000-4000-8000-000000000001" }] },
  });
  assert.equal(stranger.status, 422, "not a member");
  const l = await conversation(h, ws, {
    contact: { firstName: "A", lastName: "Uth", email: "a@uth.test", company: "Auth AG" },
    complete: false,
  });
  assert.equal(
    (await h.call("POST", `/api/leads/${l.id}/owner`, { token: staffToken, body: { ownerUserId: staff } })).status,
    403,
  );
  const ws2 = await h.workspace("Routeauth2");
  assert.equal(
    (await h.call("POST", `/api/leads/${l.id}/owner`, { token: ws2.ownerToken, body: { ownerUserId: staff } })).status,
    404,
    "another workspace never sees the lead",
  );
});
// @relation(US-344, scope=range_end)

// @relation(US-344-AC3, scope=range_start)
test("owners get one digest per day with their new top-rated conversations (the top two levels of the event's scale)", async () => {
  const ws = await h.workspace("Digest");
  const email = `owner-a-${Date.now()}@digest.test`;
  const a = await member(h, ws, email);
  await h.call("PUT", "/api/routing-rules", {
    token: ws.ownerToken,
    body: { eventId: null, rules: [{ kind: "postcode", country: null, from: "10000", to: "19999", ownerUserId: a }] },
  });
  await conversation(h, ws, {
    contact: {
      firstName: "Anna",
      lastName: "Arndt",
      email: "anna@digest.test",
      company: "Arndt GmbH",
      zip: "10115",
      country: "DE",
    },
    rating: "A",
    complete: false,
  });
  await conversation(h, ws, {
    contact: {
      firstName: "Bert",
      lastName: "Bauer",
      email: "bert@digest.test",
      company: "Bauer AG",
      zip: "12043",
      country: "DE",
    },
    rating: "B",
    complete: false,
  });
  await conversation(h, ws, {
    contact: {
      firstName: "Carl",
      lastName: "Claus",
      email: "carl@digest.test",
      company: "Claus KG",
      zip: "13353",
      country: "DE",
    },
    rating: "C",
    complete: false,
  });
  await conversation(h, ws, {
    contact: { firstName: "Dora", lastName: "Dahl", email: "dora@digest.test", company: "Dahl SE", zip: "80331" },
    rating: "A",
    complete: false,
  });
  const deps = { db: h.db, jobs: h.jobs, mail: h.mail, mailFrom: "crm@leadfair.test" };
  const now = new Date(Date.now() + 60_000);
  const r = await runDigest(deps, ws.tenantId, now);
  assert.deepEqual(r, { owners: 1, conversations: 2 });
  const mails = h.mail.sent.filter((m) => m.to === email);
  assert.equal(mails.length, 1);
  assert.match(mails[0]!.subject, /2 new top-rated conversations/);
  assert.match(mails[0]!.text, /Hot {2}Anna Arndt, Arndt GmbH/);
  assert.match(mails[0]!.text, /Warm {2}Bert Bauer, Bauer AG/);
  assert.doesNotMatch(mails[0]!.text, /Claus|Dahl/, "only the top two levels, only the owner's");
  assert.deepEqual(await runDigest(deps, ws.tenantId, now), { owners: 0, conversations: 0 }, "once per day");
  assert.equal(h.mail.sent.filter((m) => m.to === email).length, 1);
});
// @relation(US-344-AC3, scope=range_end)

// @relation(US-332-AC1, scope=range_start)
test("a picklist error suggests the closest valid value; 'use and send' (applied to the others) retries with 0 duplicates", async () => {
  const ws = await h.workspace("Suggest");
  const { sim, integrationId } = await h.connectSalesforce(ws);
  const ls = sim.schema.Lead!.fields.find((f) => f.name === "LeadSource")!;
  ls.restricted = true;
  ls.picklist = ["Web", "Trade-Show Lead", "Other"];
  await h.call("GET", `/api/integrations/${integrationId}/schema?refresh=1`, { token: ws.ownerToken });
  const NAMES = ["Albers", "Brandt", "Claasen"];
  const leads = NAMES.map((n, i) =>
    h.lead(ws.eventId, {
      contact: { firstName: "P", lastName: n, email: `p${i}@suggest${i}.test`, company: `${n} AG` },
    }),
  );
  for (const l of leads) await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
  const errs = await h.until(async () => {
    const e = (await h.call("GET", "/api/sync-errors", { token: ws.ownerToken })).json as any[];
    return e.length === 3 ? e : null;
  });
  const { label, ...sugg } = errs![0].suggestion;
  assert.deepEqual(sugg, {
    field: "LeadSource",
    object: "Lead",
    sent: "Trade Show",
    value: "Trade-Show Lead",
    similar: 2,
  });
  // the CRM's own label of the field comes along
  assert.ok(typeof label === "string" && label.length > 0, `label ${label}`);
  const bad = await h.call("POST", `/api/sync-errors/${leads[0]!.id}/fix`, {
    token: ws.ownerToken,
    body: { field: "LeadSource", value: "Fair" },
  });
  assert.equal(bad.status, 422, "only a value of the CRM picklist");
  const fix = await h.call("POST", `/api/sync-errors/${leads[0]!.id}/fix`, {
    token: ws.ownerToken,
    body: { field: "LeadSource", value: "Trade-Show Lead", applyToSimilar: true },
  });
  assert.equal(fix.status, 200, fix.text);
  assert.equal(fix.json.queued, 3, "applied to the 2 others");
  await allSynced(
    h,
    ws,
    leads.map((l) => l.id),
  );
  assert.equal(sim.list("Lead").length, 3, "0 duplicates");
  assert.ok(sim.list("Lead").every((l) => l.LeadSource === "Trade-Show Lead"));
  assert.equal(
    ((await h.call("GET", "/api/sync-errors", { token: ws.ownerToken })).json as any[]).length,
    0,
    "the counter drops",
  );
});
// @relation(US-332-AC1, scope=range_end)

// @relation(US-336, US-334, scope=range_start)
test("the CRM card: time to CRM per lead, a deep link and the history in sentences", async () => {
  const ws = await h.workspace("Card");
  const { sim } = await h.connectHubSpot(ws, { externalIdProperty: true });
  const l = await conversation(h, ws, {
    contact: { firstName: "Clara", lastName: "Card", email: "clara@card.test", company: "Kessler Antriebe" },
    notes: ["wants a call"],
  });
  await allSynced(h, ws, [l.id]);
  const card = await h.call("GET", `/api/leads/${l.id}/crm`, { token: ws.ownerToken });
  assert.equal(card.status, 200, card.text);
  assert.equal(card.json.status, "synced");
  assert.ok(card.json.inCrmAfterMs >= 0 && card.json.inCrmAfterMs < 60_000);
  assert.match(card.json.inCrmAfterText, /^in CRM after \d+ s$/);
  const contactId = sim.list("contacts")[0]!.id;
  assert.equal(card.json.deepLink, `https://app.hubspot.com/contacts/${sim.hubId}/record/0-1/${contactId}`);
  assert.deepEqual(card.json.history, [
    "created contact, created company Kessler Antriebe, added the conversation, added 1 note",
  ]);
  const lat = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select ready_at, synced_at from sync_latency where lead_id = $1", [l.id]),
    )
  ).rows[0];
  assert.ok(lat.ready_at && lat.synced_at, "time-to-CRM is recorded per lead");
  const ws2 = await h.workspace("Card2");
  assert.equal((await h.call("GET", `/api/leads/${l.id}/crm`, { token: ws2.ownerToken })).status, 404);
});
// @relation(US-336, US-334, scope=range_end)

// @relation(US-344-AC1, scope=range_start)
test("per-event switch 'Capturer owns unmatched leads': default off (needs owner); on: the capturing member owns what no rule matches; a rule still wins; device keys never own", async () => {
  const ws = await h.workspace("RouteCap");
  const { TestDevice } = await import("../helpers/sync.ts");
  const huber = await member(h, ws, `a.huber-${Date.now()}@cap.test`);
  const lisaEmail = `lisa-${Date.now()}@cap.test`;
  const lisa = await member(h, ws, lisaEmail, "booth_staff", [ws.eventId]);
  const lisaToken = await h.login(lisaEmail, false);
  const d = new TestDevice();
  const capture = async (contact: Record<string, string>) => {
    const m = d.create(ws.eventId, { contact });
    const r = await d.send(h, lisaToken, [m]);
    assert.equal(r.status, 200, r.text);
    return m.id;
  };
  const settings = async () =>
    (await h.call("GET", `/api/routing/settings?event=${ws.eventId}`, { token: ws.ownerToken })).json
      .capturerOwnsUnmatched;
  const rules = [{ kind: "country", countries: ["AT"], ownerUserId: huber }];
  assert.equal(
    (await h.call("PUT", "/api/routing-rules", { token: ws.ownerToken, body: { eventId: ws.eventId, rules } })).status,
    200,
  );
  assert.equal(await settings(), false, "default off");
  const before = await capture({ firstName: "Gerd", lastName: "Germany", company: "Gerd GmbH", country: "DE" });
  assert.equal((await ownerOf(ws, before)).owner_source, "unrouted", "off: needs owner, as before");
  const on = await h.call("PUT", "/api/routing-rules", {
    token: ws.ownerToken,
    body: { eventId: ws.eventId, rules, capturerOwnsUnmatched: true },
  });
  assert.equal(on.status, 200, on.text);
  assert.ok(on.json.rerouted >= 1, "existing unmatched conversations are routed again");
  assert.equal(await settings(), true);
  assert.deepEqual(
    [(await ownerOf(ws, before)).owner_user_id, (await ownerOf(ws, before)).owner_source],
    [lisa, "capture"],
  );
  const fresh = await capture({ firstName: "Frida", lastName: "Fresh", company: "Fresh AG", country: "DE" });
  assert.deepEqual(
    [(await ownerOf(ws, fresh)).owner_user_id, (await ownerOf(ws, fresh)).owner_source],
    [lisa, "capture"],
  );
  const wien = await capture({ firstName: "Wolf", lastName: "Wien", company: "Wien AG", country: "AT" });
  assert.deepEqual(
    [(await ownerOf(ws, wien)).owner_user_id, (await ownerOf(ws, wien)).owner_source],
    [huber, "rule"],
    "a matching rule wins",
  );
  const byKey = await conversation(h, ws, {
    contact: { firstName: "Kai", lastName: "Key", email: "kai@key.test", company: "Key GmbH", country: "DE" },
    complete: false,
  });
  assert.equal((await ownerOf(ws, byKey.id)).owner_source, "unrouted", "a device key is no member: needs owner");
  const needs = (await h.call("GET", `/api/routing/needs-owner?event=${ws.eventId}`, { token: ws.ownerToken })).json;
  assert.ok(JSON.stringify(needs).includes(byKey.id) && !JSON.stringify(needs).includes(fresh));
  // only managers set it; the workspace scope has no such switch
  assert.equal(
    (
      await h.call("PUT", "/api/routing-rules", {
        token: lisaToken,
        body: { eventId: ws.eventId, rules, capturerOwnsUnmatched: false },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await h.call("PUT", "/api/routing-rules", {
        token: ws.ownerToken,
        body: { eventId: null, rules: [], capturerOwnsUnmatched: true },
      })
    ).status,
    422,
  );
  // off again: back to needs owner
  await h.call("PUT", "/api/routing-rules", {
    token: ws.ownerToken,
    body: { eventId: ws.eventId, rules, capturerOwnsUnmatched: false },
  });
  assert.equal((await ownerOf(ws, fresh)).owner_source, "unrouted");
});
// @relation(US-344-AC1, scope=range_end)
