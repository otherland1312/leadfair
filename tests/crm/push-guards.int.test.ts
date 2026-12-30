// CRM push guards: user edits in the CRM win, shared contacts, person splits, owner changes, notes added or
// deleted while a push runs, a lead the CRM keeps refusing, erasure in the CRM, minimum leads. Tagged by story.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { requeueAfterEdit } from "../../apps/api/src/jobs/pipeline.ts";
import { toLead } from "../../apps/api/src/repo.ts";
import { eraseLead } from "../../apps/api/src/privacy/erasure.ts";
import { runDigest } from "../../apps/api/src/routing/digest.ts";
import { ConnectorError } from "@leadfair/connector-sdk";
import {
  addNote,
  allSynced,
  conversation,
  editNote,
  enableDeals,
  intentionEvent,
  member,
  quiet,
  syncOf,
} from "./crm-helpers.ts";

let h: Harness;
before(async () => {
  h = await harness({ incident: { thresholdMs: 1_500, probeMs: 400, retryMs: 300, giveUpMs: 2_000 } });
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const correct = (ws: Ws, leadId: string, fields: Record<string, string>) =>
  h.db.command(sys(ws), async (tx) => {
    const row = (
      await tx.q(
        "update lead set contact = contact || $3::jsonb, version = version + 1, updated_at = now() where tenant_id = $1 and id = $2 returning *",
        [ws.tenantId, leadId, JSON.stringify(fields)],
      )
    ).rows[0];
    await requeueAfterEdit(h.jobs, tx, toLead(row).lead, row.trace_id, Object.keys(fields));
  });
const crmChanged = async (ws: Ws, leadId: string) =>
  ((await h.call("GET", "/api/review-items?type=crm_changed", { token: ws.ownerToken })).json as any[]).find(
    (x) => x.leadId === leadId,
  );

// @relation(US-205b, scope=range_start)
test("a CRM user's edit of the activity survives a later change of the conversation; the change is appended once", async () => {
  const ws = await h.workspace("RvAct");
  const a = await conversation(h, ws, {
    contact: { firstName: "Ada", lastName: "Act", email: "ada@act.test", company: "Act AG" },
    rating: "B",
  });
  await allSynced(h, ws, [a.id]);
  const fake = h.fakeCrm(ws.tenantId);
  fake.activities[0]!.body += "\nSALES REP: wants an offer by Friday";
  await addNote(h, ws, a.id, "a colleague's note");
  await h.until(() => fake.entryNotes.some((n) => n.body === "a colleague's note"));
  await allSynced(h, ws, [a.id]);
  assert.equal(
    fake.entryNotes.filter((n) => n.author === "leadfair").length,
    0,
    "a note entry never touches the activity",
  );
  await h.db.command(sys(ws), (tx) => tx.q("update lead set rating = 'A' where id = $1", [a.id]));
  await correct(ws, a.id, {});
  await h.until(() => fake.entryNotes.some((n) => n.author === "leadfair"));
  await quiet(h);
  assert.equal(fake.activities.length, 1);
  assert.match(fake.activities[0]!.body, /SALES REP: wants an offer by Friday/, "the rep's edit stays");
  assert.match(fake.entryNotes.find((n) => n.author === "leadfair")!.body, /Conversation updated[\s\S]*Rating: Hot/);
});
// @relation(US-205b, scope=range_end)

// @relation(US-210a, scope=range_start)
test("a note deleted in the CRM does not break later pushes; the user's deletion wins", async () => {
  const ws = await h.workspace("RvGone");
  const a = await conversation(h, ws, {
    contact: { firstName: "Gus", lastName: "Gone", email: "gus@gone.test", company: "Gone AG" },
    notes: ["to be deleted in the CRM"],
  });
  await allSynced(h, ws, [a.id]);
  const fake = h.fakeCrm(ws.tenantId);
  fake.entryNotes.splice(0, 1);
  const id = (await h.db.read(ws.tenantId, (q) => q.query("select id from note_entry where lead_id = $1", [a.id])))
    .rows[0].id;
  await editNote(h, ws, id, "edited after the CRM deletion");
  await addNote(h, ws, a.id, "a new entry still goes out");
  await h.until(() => fake.entryNotes.some((n) => n.body === "a new entry still goes out"));
  await allSynced(h, ws, [a.id]);
  assert.equal((await syncOf(h, ws, a.id)).status, "synced", "never the error queue");
  assert.ok(!fake.entryNotes.some((n) => n.body.startsWith("edited after")), "not written again");
});
// @relation(US-210a, scope=range_end)

// @relation(US-208b, US-205b, scope=range_start)
test("a correction from conversation B never overwrites what conversation A wrote on the shared contact", async () => {
  const ws = await h.workspace("RvShare");
  const a = await conversation(h, ws, {
    contact: {
      firstName: "Paula",
      lastName: "Person",
      email: "paula@share.test",
      company: "Share AG",
      jobTitle: "Head of Engineering",
    },
  });
  await allSynced(h, ws, [a.id]);
  const b = await conversation(h, ws, {
    contact: {
      firstName: "Paula",
      lastName: "Person",
      email: "paula@share.test",
      company: "Share AG",
      jobTitle: "Head of Engineering",
    },
  });
  await allSynced(h, ws, [b.id]);
  const fake = h.fakeCrm(ws.tenantId);
  assert.equal(fake.contacts.size, 1);
  await correct(ws, b.id, { jobTitle: "Intern" });
  const item = await h.until(() => crmChanged(ws, b.id));
  assert.equal([...fake.contacts.values()][0]!.jobTitle, "Head of Engineering", "A's value stays");
  assert.deepEqual(
    item.proposal.conflicts.map((c: any) => [c.target, c.crmValue, c.correction]),
    [["jobTitle", "Head of Engineering", "Intern"]],
  );
  // m8: the stored hash is keyed per workspace (never the plain sha-256 of the value)
  const { writtenHash } = await import("@leadfair/connector-sdk");
  const hashes = (
    await h.db.read(ws.tenantId, (q) => q.query("select value_hash from crm_written where target = 'email'"))
  ).rows.map((r) => r.value_hash);
  assert.ok(hashes.length && !hashes.includes(writtenHash("paula@share.test")), "m8 keyed hash");
});
// @relation(US-208b, US-205b, scope=range_end)

// @relation(US-205b, scope=range_start)
test("no entity hint: the guard still applies to the record found; a rep's existing value is never overwritten", async () => {
  const ws = await h.workspace("RvHint");
  const fake = h.fakeCrm(ws.tenantId);
  // the rep's own contact, in the CRM before leadfair
  await fake.create("contact", {
    firstName: "Rita",
    lastName: "Rep",
    email: "rita@hint.test",
    company: "Hint AG",
    jobTitle: "CEO",
  });
  const a = await conversation(h, ws, {
    contact: { firstName: "Rita", lastName: "Rep", email: "rita@hint.test", company: "Hint AG", jobTitle: "CEO" },
  });
  await allSynced(h, ws, [a.id]);
  await h.db.command(sys(ws), (tx) => tx.q("delete from crm_entity_link where tenant_id = $1", [ws.tenantId])); // no hint
  await correct(ws, a.id, { jobTitle: "Chief Executive" });
  await h.until(() => crmChanged(ws, a.id), 30_000); // like the wait above: the guarded re-push is a queued job (slow under a full serial run)
  assert.equal(
    [...fake.contacts.values()][0]!.jobTitle,
    "CEO",
    "a value we never wrote is a conflict, never a blind overwrite",
  );
});
// @relation(US-205b, scope=range_end)

test("a person split: the conversation leaves the other person's CRM contact", async () => {
  const ws = await h.workspace("RvSplit");
  const a = await conversation(h, ws, {
    contact: { firstName: "Sam", lastName: "Split", email: "sam@split.test", company: "Split AG" },
  });
  await allSynced(h, ws, [a.id]);
  const b = await conversation(h, ws, {
    contact: { firstName: "Sam", lastName: "Split", email: "sam@split.test", company: "Split AG" },
    rating: "A",
  });
  await allSynced(h, ws, [b.id]);
  const fake = h.fakeCrm(ws.tenantId);
  assert.equal(fake.contacts.size, 1);
  // the visitor was someone else: B's keys change (another address and name), person matching gives it its own person
  await h.db.command(sys(ws), (tx) =>
    tx.q("update lead set contact = $2 where id = $1", [
      b.id,
      { firstName: "Sina", lastName: "Other", email: "sina@other.test", company: "Other GmbH" },
    ]),
  );
  const persons = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select count(distinct person_id)::int as n from lead where id = any($1)", [[a.id, b.id]]),
    )
  ).rows[0].n;
  assert.equal(persons, 2, "person matching split the person");
  await correct(ws, b.id, {});
  await h.until(() => fake.contacts.size === 2, 30_000);
  await allSynced(h, ws, [b.id]);
  const audit = (await h.call("GET", `/api/audit?entity=lead&entityId=${b.id}`, { token: ws.ownerToken }))
    .json as any[];
  assert.ok(audit.some((x) => x.action === "contact.split"));
});

// @relation(US-344, scope=range_start)
test("a manual assignment after the push updates the CRM owner (guarded: only an owner we wrote)", async () => {
  const ws = await h.workspace("RvOwner");
  const e1 = `o1-${Date.now()}@owner.test`;
  const e2 = `o2-${Date.now()}@owner.test`;
  const u1 = await member(h, ws, e1, "booth_staff", [ws.eventId]);
  const u2 = await member(h, ws, e2, "booth_staff", [ws.eventId]);
  const fake = h.fakeCrm(ws.tenantId);
  fake.owners.set(e1, "crm-1");
  fake.owners.set(e2, "crm-2");
  await h.call("PUT", "/api/routing-rules", {
    token: ws.ownerToken,
    body: { eventId: ws.eventId, rules: [{ kind: "country", countries: ["DE"], ownerUserId: u1 }] },
  });
  const a = await conversation(h, ws, {
    contact: { firstName: "Otto", lastName: "Owner", email: "otto@owner.test", company: "Owner AG", country: "DE" },
  });
  await allSynced(h, ws, [a.id]);
  assert.equal([...fake.contacts.values()][0]!.ownerId, "crm-1");
  assert.equal(
    (await h.call("POST", `/api/leads/${a.id}/owner`, { token: ws.ownerToken, body: { ownerUserId: u2 } })).status,
    200,
  );
  await h.until(() => [...fake.contacts.values()][0]!.ownerId === "crm-2", 30_000);
  // a rep changes the owner in the CRM; a later reassignment goes to review instead
  [...fake.contacts.values()][0]!.ownerId = "crm-rep";
  assert.equal(
    (await h.call("POST", `/api/leads/${a.id}/owner`, { token: ws.ownerToken, body: { ownerUserId: u1 } })).status,
    200,
  );
  await h.until(() => crmChanged(ws, a.id), 30_000); // like the wait above: the guarded re-push is a queued job (slow under a full serial run)
  assert.equal([...fake.contacts.values()][0]!.ownerId, "crm-rep");
});
// @relation(US-344, scope=range_end)

// @relation(US-344, scope=range_start)
test("a workspace rule never makes a member owner of an event they cannot see; the digest shows only their events", async () => {
  const ws = await h.workspace("RvScope");
  const other = await intentionEvent(h, ws);
  const email = `scoped-${Date.now()}@scope.test`;
  const scoped = await member(h, ws, email, "booth_staff", [ws.eventId]);
  await h.call("PUT", "/api/routing-rules", {
    token: ws.ownerToken,
    body: { eventId: null, rules: [{ kind: "country", countries: ["AT"], ownerUserId: scoped }] },
  });
  const inScope = await conversation(h, ws, {
    contact: { firstName: "In", lastName: "Scope", email: "in@scope.test", company: "In AG", country: "AT" },
    rating: "A",
    complete: false,
  });
  const outside = await conversation(h, ws, {
    eventId: other,
    contact: { firstName: "Out", lastName: "Side", email: "out@scope.test", company: "Out AG", country: "AT" },
    rating: "A",
    complete: false,
  });
  const owner = async (id: string) =>
    (await h.db.read(ws.tenantId, (q) => q.query("select owner_user_id, owner_source from lead where id = $1", [id])))
      .rows[0];
  assert.equal((await owner(inScope.id)).owner_user_id, scoped);
  assert.notEqual((await owner(outside.id)).owner_user_id, scoped);
  assert.equal((await owner(outside.id)).owner_source, "unrouted");
  // even if an owner is set directly, the digest leaves out events outside the recipient's scope
  await h.db.command(sys(ws), (tx) => tx.q("update lead set owner_user_id = $2 where id = $1", [outside.id, scoped]));
  await runDigest({ db: h.db, jobs: h.jobs, mail: h.mail }, ws.tenantId, new Date(Date.now() + 60_000));
  const m = h.mail.sent.find((x) => x.to === email)!;
  assert.match(m.text, /In Scope/);
  assert.doesNotMatch(m.text, /Out Side/);
  const viewerEmail = `viewer-${Date.now()}@scope.test`;
  const viewer = await member(h, ws, viewerEmail, "viewer");
  assert.equal(
    (
      await h.call("PUT", "/api/routing-rules", {
        token: ws.ownerToken,
        body: { eventId: ws.eventId, rules: [{ kind: "country", countries: ["CH"], ownerUserId: viewer }] },
      })
    ).status,
    422,
    "m11: read-only roles own nothing",
  );
});
// @relation(US-344, scope=range_end)

// @relation(US-210a, scope=range_start)
test("a note entry added while the push runs is not lost", async () => {
  const ws = await h.workspace("RvRace");
  const fake = h.fakeCrm(ws.tenantId);
  fake.latency = (op) => (op === "createActivity" ? 600 : 0);
  const a = await conversation(h, ws, {
    contact: { firstName: "Rae", lastName: "Race", email: "rae@race.test", company: "Race AG" },
  });
  await h.until(async () => fake.calls > 0);
  await new Promise((r) => setTimeout(r, 150));
  await addNote(h, ws, a.id, "written during the push");
  fake.latency = undefined;
  await h.until(() => fake.entryNotes.some((n) => n.body === "written during the push"), 30_000);
  await allSynced(h, ws, [a.id]);
});
// @relation(US-210a, scope=range_end)

// @relation(US-337, scope=range_start)
test("one lead the CRM keeps refusing with 5xx while others go through ends in the error queue with a clear reason", async () => {
  const ws = await h.workspace("RvPoison");
  const fake = h.fakeCrm(ws.tenantId);
  const create = fake.create.bind(fake);
  fake.create = async (object, fields, opts) => {
    if (fields.email === "poison@poison.test")
      throw new ConnectorError("fake create: 500 internal error", true, 500, { code: "INTERNAL_ERROR" });
    return create(object, fields, opts);
  };
  const bad = await conversation(h, ws, {
    contact: { firstName: "Po", lastName: "Ison", email: "poison@poison.test", company: "Poison AG" },
  });
  const goods: string[] = [];
  const t0 = Date.now();
  while (Date.now() - t0 < 2_500) {
    goods.push(
      (
        await conversation(h, ws, {
          contact: {
            firstName: "Go",
            lastName: ["Albers", "Brandt", "Claasen", "Dietz", "Ebert", "Fuchs", "Grote", "Haas"][goods.length % 8]!,
            email: `g${goods.length}@good${goods.length}.test`,
            company: `Good ${goods.length} AG`,
          },
        })
      ).id,
    );
    await new Promise((r) => setTimeout(r, 400));
  }
  await allSynced(h, ws, goods);
  const err = await h.until(
    async () =>
      ((await h.call("GET", "/api/sync-errors", { token: ws.ownerToken })).json as any[]).find(
        (e) => e.leadId === bad.id,
      ),
    30_000,
  );
  assert.match(err.reason, /keeps failing for this lead/);
  assert.equal(
    ((await h.call("GET", "/api/crm/incidents", { token: ws.ownerToken })).json as any[]).filter((i) => !i.closedAt)
      .length,
    0,
  );
});
// @relation(US-337, scope=range_end)

// @relation(US-401, scope=range_start)
test("DSAR erasure queues the notes, activity and deal leadfair created and deletes them in the CRM", async () => {
  const ws = await h.workspace("RvErase");
  const ev = await intentionEvent(h, ws);
  await enableDeals(h, ws);
  const a = await conversation(h, ws, {
    eventId: ev,
    contact: { firstName: "Mia", lastName: "Becker", email: "mia@erase.test", company: "Erase AG" },
    followup: "Offer",
    notes: ["private remark"],
  });
  await allSynced(h, ws, [a.id]);
  const fake = h.fakeCrm(ws.tenantId);
  assert.deepEqual([fake.activities.length, fake.entryNotes.length, fake.deals.length], [1, 1, 1]);
  await h.db.command(sys(ws), (tx) => eraseLead(tx, h.jobs, a.id, { propagate: true, reason: "dsar", hashKey: "x" }));
  await h.until(() => fake.activities.length + fake.entryNotes.length + fake.deals.length === 0, 30_000);
  const rows = (
    await h.db.read(ws.tenantId, (q) => q.query("select remote_object, status from crm_erasure order by remote_object"))
  ).rows;
  assert.ok(
    ["deal", "entry", "note"].every((o) => rows.some((r) => r.remote_object === o)),
    JSON.stringify(rows),
  );
});
// @relation(US-401, scope=range_end)

// @relation(US-211, US-218, scope=range_start)
test("minimum leads skip the required-answers check: non-sales type, no person, organiser export", async () => {
  const ws = await h.workspace("RvMin");
  const { TestDevice } = await import("../helpers/sync.ts");
  const d = new TestDevice();
  // the device path completes a conversation without answers (the phone's minimum lead); PUT /api/leads refuses it
  const make = async (contact: Record<string, string>, over: { type?: string; capturedBy?: string } = {}) => {
    const m = d.create(ws.eventId, { contact });
    if (over.type) m.patches.push({ path: "contactType", value: over.type, hlc: d.hlc.now(), base: null });
    if (over.capturedBy) {
      // the organiser import writes its captured_by on the server; here: set it before completing
      assert.equal((await d.send(h, ws.deviceKey, [m])).status, 200);
      await h.db.command(sys(ws), (tx) =>
        tx.q("update lead set captured_by = $2 where id = $1", [m.id, over.capturedBy]),
      );
      assert.equal(
        (await d.send(h, ws.deviceKey, [d.edit(m.id, { completedAt: new Date().toISOString() })])).status,
        200,
      );
      return m.id;
    }
    m.patches.push({ path: "completedAt", value: new Date().toISOString(), hlc: d.hlc.now(), base: null });
    const r = await d.send(h, ws.deviceKey, [m]);
    assert.equal(r.status, 200, r.text);
    return m.id;
  };
  const press = await make(
    { firstName: "Pia", lastName: "Press", email: "pia@press.test", company: "Messe-Zeitung" },
    { type: "press" },
  );
  const noScan = await make({ lastName: "Typed", company: "Typed GmbH" });
  const imported = await make(
    { firstName: "Ima", lastName: "Port", email: "ima@import.test", company: "Import AG" },
    { capturedBy: "Organiser export · Hannover Messe" },
  );
  const sales = await make({ firstName: "Sal", lastName: "Es", email: "sal@sales.test", company: "Sales AG" });
  const types = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select id, contact_type, person_id is null as no_person, captured_by from lead where id = any($1)", [
        [press, noScan, imported, sales],
      ]),
    )
  ).rows;
  assert.equal(types.find((t) => t.id === press)?.contact_type, "press", JSON.stringify(types));
  assert.match(types.find((t) => t.id === imported)?.captured_by ?? "", /^Organiser export/, JSON.stringify(types));
  await allSynced(h, ws, [press, noScan, imported]);
  const err = await h.until(async () =>
    ((await h.call("GET", "/api/sync-errors", { token: ws.ownerToken })).json as any[]).find((e) => e.leadId === sales),
  );
  assert.match(
    err.reason,
    /required answers missing/,
    "a sales conversation still needs its answers (a data error, never 'paused')",
  );
  assert.equal((await syncOf(h, ws, sales)).crm_status, "error");
});
// @relation(US-211, US-218, scope=range_end)
