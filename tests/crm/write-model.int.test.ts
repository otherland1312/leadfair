// @relation(US-205b, scope=file)
// CRM write model against the fake CRM and the HubSpot / Salesforce simulators:
// one contact per person, one activity per conversation, a deal per intention, one CRM note per note
// entry (edits and deletes follow), the default mapping with rating / type / intention / owner, and the
// correction guard.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { requeueAfterEdit } from "../../apps/api/src/jobs/pipeline.ts";
import { TestDevice } from "../helpers/sync.ts";
import {
  addNote,
  allSynced,
  conversation,
  deleteNote,
  editNote,
  enableDeals,
  intentionEvent,
  quiet,
  syncOf,
} from "./crm-helpers.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

const contact = (over: Record<string, string> = {}) => ({
  firstName: "Vera",
  lastName: "Visitor",
  email: "vera@kessler.test",
  company: "Kessler Antriebe GmbH",
  jobTitle: "Buyer",
  ...over,
});

describe("one contact per person, one activity per conversation", () => {
  // @relation(US-208b-AC1, scope=range_start)
  test("two conversations of one person: 1 contact, 2 activities with their own answers, intention, rating, owner and notes, 1 deal per intention", async () => {
    const ws = await h.workspace("Wmone");
    const ev = await intentionEvent(h, ws);
    await enableDeals(h, ws);
    const a = await conversation(h, ws, {
      eventId: ev,
      contact: contact(),
      followup: "Offer",
      rating: "A",
      contactType: "prospect",
      notes: ["wants a quote for 3 drives"],
      legacyNotes: "legacy single field text",
    });
    await allSynced(h, ws, [a.id]);
    const b = await conversation(h, ws, {
      eventId: ev,
      contact: contact({ jobTitle: "" }),
      followup: "Visit",
      rating: "C",
      contactType: "customer",
      notes: ["expert Lisa joined"],
    });
    const c = await conversation(h, ws, { eventId: ev, contact: contact(), followup: "Offer", rating: "B" });
    await allSynced(h, ws, [a.id, b.id, c.id]);
    await quiet(h);
    const fake = h.fakeCrm(ws.tenantId);
    assert.equal(fake.contacts.size, 1, "one contact per person");
    assert.equal(fake.activities.length, 3, "one activity per conversation");
    // the activity names the level on the event's scale (default Hot / Warm / Cold; stored A / C map by position)
    const body = (rating: string) => fake.activities.find((x) => x.body.includes(`Rating: ${rating}`))!.body;
    assert.match(body("Hot"), /Intention: Offer/);
    assert.match(body("Hot"), /Contact type: prospect/);
    assert.match(body("Hot"), /Owner: device/, "the owner (default: the capturing login) is in the activity");
    assert.match(body("Cold"), /Intention: Visit/);
    assert.match(body("Cold"), /Contact type: customer/);
    for (const x of fake.activities)
      assert.doesNotMatch(x.body, /legacy single field text/, "never the old lead.notes in the activity");
    const notes = fake.entryNotes.map((n) => n.body).sort();
    assert.deepEqual(
      notes,
      ["expert Lisa joined", "wants a quote for 3 drives"],
      "every shared note entry is its own CRM note; PO m14: the legacy owner-only text stays private",
    );
    assert.ok(
      fake.entryNotes.every((n) => n.author && n.at),
      "with author and time",
    );
    assert.deepEqual(
      fake.deals.map((d) => d.name).sort(),
      ["Offer: Vera Visitor", "Visit: Vera Visitor"],
      "one deal per intention (two Offer conversations share one)",
    );
    const person = [...fake.contacts.values()][0]!;
    assert.equal(
      person.rating,
      "Hot",
      "the person is complemented only: the first conversation's values stay (the level's CRM value)",
    );
    assert.equal(person.jobTitle, "Buyer");
  });
  // @relation(US-208b-AC1, scope=range_end)

  // @relation(US-208b-AC2, scope=range_start)
  test("retries after lost responses produce 0 duplicates (contact, activity, notes, deal)", async () => {
    const ws = await h.workspace("Wmretry");
    const ev = await intentionEvent(h, ws);
    await enableDeals(h, ws);
    const fake = h.fakeCrm(ws.tenantId);
    // lost responses on updates and note writes too, not only on creates
    const lost = new Map<string, number>([
      ["create", 1],
      ["update", 1],
      ["createActivity", 1],
      ["createNote", 2],
      ["updateNote", 1],
      ["createDeal", 1],
    ]);
    fake.faults = (op) => {
      const n = lost.get(op) ?? 0;
      if (!n) return undefined;
      lost.set(op, n - 1);
      return "after"; // the write is applied, the response is lost
    };
    const a = await conversation(h, ws, {
      eventId: ev,
      contact: contact({ email: "rita@retry.test" }),
      followup: "Offer",
      rating: "A",
      notes: ["one", "two"],
    });
    const b = await conversation(h, ws, {
      eventId: ev,
      contact: contact({ email: "rita@retry.test" }),
      followup: "Offer",
      rating: "B",
      notes: ["three"],
    });
    await allSynced(h, ws, [a.id, b.id]);
    await quiet(h);
    assert.equal(fake.contacts.size, 1);
    assert.equal(fake.activities.length, 2);
    assert.deepEqual(fake.entryNotes.map((n) => n.body).sort(), ["one", "three", "two"]);
    assert.equal(fake.deals.length, 1);
    // an edit whose update response is lost is applied once, no second note
    const nid = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select id from note_entry where lead_id = $1 and body = 'one'", [a.id]),
      )
    ).rows[0].id;
    await editNote(h, ws, nid, "one, edited");
    await h.until(() => fake.entryNotes.some((n) => n.body === "one, edited"), 30_000);
    await allSynced(h, ws, [a.id, b.id]);
    await quiet(h);
    assert.deepEqual(fake.entryNotes.map((n) => n.body).sort(), ["one, edited", "three", "two"]);
    // a replay of the push writes nothing
    const before = fake.calls;
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
      await tx.q("update lead_sync set status = 'pending' where lead_id = $1", [a.id]);
      await h.jobs.enqueue(
        tx.client,
        "crm.push",
        { tenantId: ws.tenantId, leadId: a.id, traceId: "0123456789abcdef0123456789abcdef" },
        { jobKey: `lead:${ws.tenantId}:${a.id}` },
      );
    });
    await allSynced(h, ws, [a.id]);
    assert.equal(
      fake.contacts.size +
        fake.activities.length +
        fake.entryNotes.filter((n) => n.author !== "leadfair").length +
        fake.deals.length,
      1 + 2 + 3 + 1,
    );
    assert.ok(fake.calls - before <= 4, `replay: reads only (${fake.calls - before} calls)`);
  });
  // @relation(US-208b-AC2, scope=range_end)

  // @relation(US-208b-AC3, scope=range_start)
  test("the server never merges two conversations by itself", async () => {
    const ws = await h.workspace("Wmnomerge");
    const a = await conversation(h, ws, { contact: contact({ email: "nora@nomerge.test" }), rating: "A" });
    const b = await conversation(h, ws, {
      contact: contact({ email: "nora@nomerge.test", jobTitle: "CTO" }),
      rating: "B",
    });
    await allSynced(h, ws, [a.id, b.id]);
    const rows = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select id, person_id, rating, attached_to, deleted_at from lead where id = any($1) order by rating", [
          [a.id, b.id],
        ]),
      )
    ).rows;
    assert.equal(rows.length, 2, "both conversations stay");
    assert.equal(rows[0].person_id, rows[1].person_id, "one person");
    assert.deepEqual(
      rows.map((r) => [r.rating, r.attached_to, r.deleted_at]),
      [
        ["A", null, null],
        ["B", null, null],
      ],
    );
    const fake = h.fakeCrm(ws.tenantId);
    assert.equal(fake.contacts.size, 1);
    assert.equal(fake.activities.length, 2, "two activities, never one merged");
  });
  // @relation(US-208b-AC3, scope=range_end)
});

describe("note entries as CRM notes", () => {
  // @relation(US-210a-AC5, scope=range_start)
  test("fake CRM: one note per entry with author and time; an edit updates that note, a delete removes it", async () => {
    const ws = await h.workspace("Wmnotes");
    const a = await conversation(h, ws, { contact: contact({ email: "nils@notes.test" }), notes: ["first entry"] });
    await allSynced(h, ws, [a.id]);
    const fake = h.fakeCrm(ws.tenantId);
    assert.deepEqual(
      fake.entryNotes.map((n) => [n.author, n.body]),
      [["Lisa Expert", "first entry"]],
    );
    const n2 = await addNote(h, ws, a.id, "second entry by a colleague", "Jonas Booth");
    await h.until(() => fake.entryNotes.length === 2);
    await allSynced(h, ws, [a.id]);
    const ids = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select id, crm_remote_ids from note_entry where lead_id = $1", [a.id]),
      )
    ).rows;
    assert.ok(
      ids.every((r) => typeof r.crm_remote_ids.fake === "string"),
      "the CRM note id is kept per integration",
    );
    await editNote(h, ws, n2, "second entry, edited");
    await h.until(() => fake.entryNotes.some((n) => n.body === "second entry, edited" && n.edited));
    await deleteNote(h, ws, n2);
    await h.until(() => fake.entryNotes.length === 1);
    await quiet(h);
    assert.deepEqual(
      fake.entryNotes.map((n) => n.body),
      ["first entry"],
    );
    assert.equal(fake.activities.length, 1, "notes never add activities");
  });
  // @relation(US-210a-AC5, scope=range_end)

  // @relation(US-210a-AC5, scope=range_start)
  test("HubSpot: one Note engagement per entry with author and time, edit updates it, delete archives it", async () => {
    const ws = await h.workspace("Wmhsnotes");
    const { sim } = await h.connectHubSpot(ws, { externalIdProperty: true });
    const a = await conversation(h, ws, {
      contact: contact({ email: "hanna@hsnotes.test" }),
      notes: ["asked for the price list"],
    });
    await allSynced(h, ws, [a.id]);
    const contactId = sim.list("contacts")[0]!.id;
    const entries = () => sim.notesOf(contactId).filter((n) => n.properties.hs_note_body?.includes("Lisa Expert"));
    assert.equal(entries().length, 1);
    assert.match(
      entries()[0]!.properties.hs_note_body!,
      /Lisa Expert · \d{4}-\d\d-\d\d \d\d:\d\d.*asked for the price list/,
    );
    assert.equal(sim.notesOf(contactId).length, 2, "the conversation activity + one entry");
    const id = (await h.db.read(ws.tenantId, (q) => q.query("select id from note_entry where lead_id = $1", [a.id])))
      .rows[0].id;
    await editNote(h, ws, id, "asked for the price list and a demo");
    await h.until(() => entries()[0]?.properties.hs_note_body?.includes("(edited)"), 45_000); // CRM rate limits (real time) may reschedule a push
    assert.match(entries()[0]!.properties.hs_note_body!, /and a demo/);
    await deleteNote(h, ws, id);
    await h.until(() => entries().length === 0, 45_000); // CRM rate limits (real time) may reschedule a push
    assert.equal(sim.notesOf(contactId).length, 1);
  });
  // @relation(US-210a-AC5, scope=range_end)

  // @relation(US-210a-AC5, scope=range_start)
  test("Salesforce: one Note per entry (title: author, time), edit updates it, delete removes it", async () => {
    const ws = await h.workspace("Wmsfnotes");
    const { sim } = await h.connectSalesforce(ws);
    const a = await conversation(h, ws, {
      contact: contact({ email: "sofia@sfnotes.test" }),
      notes: ["needs ATEX version"],
    });
    await allSynced(h, ws, [a.id]);
    const lead = sim.list("Lead")[0]!;
    const notes = () => sim.list("Note").filter((n) => n.ParentId === lead.Id);
    assert.equal(notes().length, 1);
    assert.match(String(notes()[0]!.Title), /^Lisa Expert · \d{4}-\d\d-\d\d \d\d:\d\d \[lc-[0-9a-f]+\]$/);
    assert.equal(notes()[0]!.Body, "needs ATEX version");
    const id = (await h.db.read(ws.tenantId, (q) => q.query("select id from note_entry where lead_id = $1", [a.id])))
      .rows[0].id;
    await editNote(h, ws, id, "needs ATEX version, zone 1");
    await h.until(() => notes()[0]?.Body === "needs ATEX version, zone 1", 45_000); // CRM rate limits (real time) may reschedule a push
    assert.match(String(notes()[0]!.Title), /\(edited\)/);
    await deleteNote(h, ws, id);
    await h.until(() => notes().length === 0, 45_000); // CRM rate limits (real time) may reschedule a push
    assert.equal(sim.list("Task").length, 1);
  });
  // @relation(US-210a-AC5, scope=range_end)
});

// @relation(US-114, scope=range_start)
describe("default mapping", () => {
  // @relation(US-114-AC2, scope=range_start)
  test("rating, contact type, intention and owner are in the default mapping (fake, HubSpot, Salesforce)", async () => {
    const ws = await h.workspace("Wmmap");
    const hs = await h.connectHubSpot(ws, { externalIdProperty: true });
    const doc = (
      await h.call("GET", `/api/integrations/${hs.integrationId}/mappings`, { token: ws.ownerToken })
    ).json.find((m: any) => m.status === "active");
    const full = (
      await h.call("GET", `/api/integrations/${hs.integrationId}/mappings/${doc.version}`, { token: ws.ownerToken })
    ).json;
    const src = (d: any) =>
      Object.fromEntries(d.objects.find((o: any) => o.role === "person").fields.map((f: any) => [f.source, f.target]));
    assert.deepEqual(
      [
        src(full.doc)["lead.rating"],
        src(full.doc)["lead.contactType"],
        src(full.doc)["lead.intention"],
        src(full.doc)["lead.ownerCrmId"],
      ],
      ["leadfair_rating", "leadfair_contact_type", "leadfair_intention", "hubspot_owner_id"],
    );
    assert.ok(
      hs.sim.props.contacts!.some(
        (p) => p.name === "leadfair_rating" && p.options?.map((o) => o.value).join() === "Hot,Warm,Cold,A,B,C",
      ),
      "the properties were created in the portal (both presets' CRM values)",
    );
    const ws2 = await h.workspace("Wmmapsf");
    const sf = await h.connectSalesforce(ws2);
    const sfDoc = (
      await h.call("GET", `/api/integrations/${sf.integrationId}/mappings`, { token: ws2.ownerToken })
    ).json.find((m: any) => m.status === "active");
    const sfFull = (
      await h.call("GET", `/api/integrations/${sf.integrationId}/mappings/${sfDoc.version}`, { token: ws2.ownerToken })
    ).json;
    assert.deepEqual([src(sfFull.doc)["lead.rating"], src(sfFull.doc)["lead.ownerCrmId"]], ["Rating", "OwnerId"]);
    // the push writes them: rating A -> Hot, the conversation's intention in the Task
    const ev = await intentionEvent(h, ws2);
    const a = await conversation(h, ws2, {
      eventId: ev,
      contact: contact({ email: "otto@map.test" }),
      rating: "A",
      followup: "Visit",
    });
    await allSynced(h, ws2, [a.id]);
    assert.equal(sf.sim.list("Lead")[0]!.Rating, "Hot");
    assert.match(String(sf.sim.list("Task")[0]!.Description), /Intention: Visit/);
    // the fake CRM template (dev / tests)
    const ws3 = await h.workspace("Wmmapfake");
    const ev3 = await intentionEvent(h, ws3);
    const f = await conversation(h, ws3, {
      eventId: ev3,
      contact: contact({ email: "fay@map.test" }),
      rating: "B",
      contactType: "press",
      followup: "Call",
    });
    await allSynced(h, ws3, [f.id]);
    const p = [...h.fakeCrm(ws3.tenantId).contacts.values()][0]!;
    assert.deepEqual(
      [p.rating, p.contactType, p.intention],
      ["Warm", "press", "Call"],
      "the level's CRM value (a legacy B = the second level)",
    );
  });
  // @relation(US-114-AC2, scope=range_end)
});
// @relation(US-114, scope=range_end)

// @relation(US-205b, scope=range_start)
describe("corrections never overwrite a CRM edit", () => {
  const correct = async (ws: { tenantId: string }, leadId: string, fields: Record<string, string>) => {
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
      const row = (
        await tx.q(
          "update lead set contact = contact || $3::jsonb, version = version + 1, updated_at = now() where tenant_id = $1 and id = $2 returning *",
          [ws.tenantId, leadId, JSON.stringify(fields)],
        )
      ).rows[0];
      const { toLead } = await import("../../apps/api/src/repo.ts");
      // the device / console correction path (sync apply and the lead edit call requeueAfterEdit)
      await requeueAfterEdit(h.jobs, tx, toLead(row).lead, row.trace_id, Object.keys(fields));
    });
  };

  // @relation(US-205b-AC1, scope=range_start)
  test("a field we wrote is corrected in the CRM while the CRM still holds our value", async () => {
    const ws = await h.workspace("Wmcorr");
    const a = await conversation(h, ws, { contact: contact({ email: "carl@typo.test", jobTitle: "Byuer" }) });
    await allSynced(h, ws, [a.id]);
    await correct(ws, a.id, { jobTitle: "Buyer" });
    await h.until(async () => (await syncOf(h, ws, a.id)).reason === "Correction sent");
    const p = [...h.fakeCrm(ws.tenantId).contacts.values()][0]!;
    assert.equal(p.jobTitle, "Buyer");
    assert.equal((await syncOf(h, ws, a.id)).crm_reason, "Correction sent", "the booth reads it through crm_reason");
  });
  // @relation(US-205b-AC1, scope=range_end)

  // @relation(US-205b-AC2, scope=range_start)
  test("a CRM value changed since we wrote it is kept; a review item lets the CRM admin keep it or use the correction", async () => {
    const ws = await h.workspace("Wmconf");
    const a = await conversation(h, ws, {
      contact: contact({ email: "dora@conflict.test", jobTitle: "Head of Purchasing", city: "Hanover" }),
    });
    await allSynced(h, ws, [a.id]);
    const fake = h.fakeCrm(ws.tenantId);
    // FakeCrm.update replaces the record object: always read the current one
    const rec = () => [...fake.contacts.values()][0]!;
    rec().jobTitle = "VP Procurement"; // a sales rep edited it in the CRM
    await correct(ws, a.id, { jobTitle: "Head of Procurement", city: "Hannover" });
    const item = await h.until(async () =>
      ((await h.call("GET", "/api/review-items?type=crm_changed", { token: ws.ownerToken })).json as any[]).find(
        (x) => x.leadId === a.id,
      ),
    );
    assert.equal(rec().jobTitle, "VP Procurement", "never overwritten");
    assert.equal(rec().city, "Hannover", "a field the CRM still had from us is corrected");
    assert.deepEqual(
      item.proposal.conflicts.map((x: any) => [x.target, x.crmValue, x.correction, x.fields]),
      [["jobTitle", "VP Procurement", "Head of Procurement", ["jobTitle"]]],
    );
    assert.match((await syncOf(h, ws, a.id)).crm_reason, /admin decides/, "the booth sees: your admin will decide");
    const d = await h.call("POST", `/api/review-items/${item.id}/decision`, {
      token: ws.ownerToken,
      body: { decision: "use_correction" },
    });
    assert.equal(d.status, 200, d.text);
    await h.until(() => rec().jobTitle === "Head of Procurement");
    await allSynced(h, ws, [a.id]);
    assert.equal(fake.contacts.size, 1);
    // keep CRM: a second edit in the CRM and a second correction; the admin keeps the CRM value
    rec().jobTitle = "Chief Procurement Officer";
    await correct(ws, a.id, { jobTitle: "Head of Procurement and Logistics" });
    const item2 = await h.until(async () =>
      ((await h.call("GET", "/api/review-items?type=crm_changed", { token: ws.ownerToken })).json as any[]).find(
        (x) => x.leadId === a.id,
      ),
    );
    const k = await h.call("POST", `/api/review-items/${item2.id}/decision`, {
      token: ws.ownerToken,
      body: { decision: "keep_crm" },
    });
    assert.equal(k.status, 200, k.text);
    await quiet(h);
    assert.equal(rec().jobTitle, "Chief Procurement Officer");
    assert.equal(
      ((await h.call("GET", "/api/review-items?type=crm_changed", { token: ws.ownerToken })).json as any[]).length,
      0,
    );
    assert.equal(
      (
        await h.call("POST", `/api/review-items/${item2.id}/decision`, {
          token: ws.ownerToken,
          body: { decision: "use_correction" },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await h.call("POST", `/api/review-items/${item2.id}/decision`, {
          token: ws.deviceKey,
          body: { decision: "use_correction" },
        })
      ).status,
      403,
      "device keys never decide",
    );
  });
  // @relation(US-205b-AC2, scope=range_end)

  // @relation(US-205b-AC3, scope=range_start)
  test("a value overwritten by a concurrent device edit is kept and flagged; the winner reaches the CRM", async () => {
    const ws = await h.workspace("Wmconc");
    const a = new TestDevice();
    const b = new TestDevice(undefined, { now: () => Date.now() - 2_000 });
    const create = a.create(ws.eventId, {
      contact: {
        firstName: "Conny",
        lastName: "Current",
        email: "conny@conc.test",
        company: "Conc AG",
        jobTitle: "Byer",
      },
      answers: { interest: ["Drives"], followup: "Offer", timeline: "< 3 months", budget: true },
      completed: true,
    });
    await a.send(h, ws.deviceKey, [create]);
    await allSynced(h, ws, [create.id]);
    const early = b.edit(create.id, { "contact.jobTitle": "Buyer (b)" });
    const late = a.edit(create.id, { "contact.jobTitle": "Buyer" });
    await a.send(h, ws.deviceKey, [late]);
    const r = await b.send(h, ws.deviceKey, [early]);
    assert.equal(r.json.applied[0].conflicts, 1, "flagged");
    const log = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select field, losing_value from conflict_log where entity_id = $1", [create.id]),
      )
    ).rows;
    assert.deepEqual(log, [{ field: "contact.jobTitle", losing_value: "Buyer (b)" }], "the overwritten value is kept");
    assert.equal(
      (await h.db.read(ws.tenantId, (q) => q.query("select conflicts from lead where id = $1", [create.id]))).rows[0]
        .conflicts,
      1,
    );
    await h.until(() => [...h.fakeCrm(ws.tenantId).contacts.values()][0]?.jobTitle === "Buyer", 30_000);
    await allSynced(h, ws, [create.id]);
    assert.equal(
      [...h.fakeCrm(ws.tenantId).contacts.values()][0]!.jobTitle,
      "Buyer",
      "the winning correction is in the CRM",
    );
    assert.equal(
      ((await h.call("GET", "/api/review-items?type=crm_changed", { token: ws.ownerToken })).json as any[]).length,
      0,
      "our own earlier value: no review",
    );
  });
  // @relation(US-205b-AC3, scope=range_end)
});
// @relation(US-205b, scope=range_end)
