// @relation(US-301-AC3, US-302-AC2, US-311-AC2, US-315-AC2, US-335-AC1, US-218-AC3, US-405-AC2, scope=file)
// Console office, API + DB level: the CRM view columns, the AI hold rule,
// "same person" decisions keep every conversation, the console delete cases, exports
// with the conversation columns on every plan, AI provenance in the API,
// the nav counts, and the grid filters.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { activityMarker } from "@leadfair/connector-sdk";
import { MockExtractor, type CardInput, type ExtractionResult } from "@leadfair/extraction";
import { harness, type Harness } from "../helpers/harness.ts";
import { xlsxText } from "../helpers/zip.ts";
import { allSynced, conversation, intentionEvent, member, quiet } from "../crm/crm-helpers.ts";

const PNG = "data:image/png;base64,iVBORw0KGgo=";

/** the mock card, but unsure about the job title (a backfill run: nobody looked at it yet) */
class UnsureExtractor extends MockExtractor {
  constructor() {
    super(20);
  }
  override async extract(input: CardInput): Promise<ExtractionResult> {
    const r = await super.extract(input);
    const prov = {
      model: "claude-haiku-4-5",
      route: "bedrock-eu-central-1",
      region: "eu-central-1",
      promptVersion: "card-v7",
    };
    const detail = Object.fromEntries(
      Object.entries(r.detail).map(([k, v]) => [
        k,
        { ...v!, provenance: prov, confidence: k === "jobTitle" ? 0.55 : 0.97 },
      ]),
    );
    return { ...r, model: prov.model, provenance: prov, detail, needsReview: ["jobTitle"] };
  }
}

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
before(async () => {
  h = await harness({ extractor: new UnsureExtractor() });
});
after(() => h?.stop());

const sql = (ws: Ws, q: string, p: unknown[] = []) => h.db.read(ws.tenantId, (c) => c.query(q, p));
const leadSync = async (ws: Ws, id: string) =>
  (await sql(ws, "select status, crm_id from lead_sync where lead_id = $1", [id])).rows[0];

describe("office API", () => {
  // @relation(US-301-AC3, scope=range_start)
  test("rating, owner and intention reach CRM fields: the grid's columns are a CRM view", async () => {
    const ws = await h.workspace("CrmView");
    const eventId = await intentionEvent(h, ws);
    const ownerEmail = `mia.schulz-${randomUUID().slice(0, 4)}@crmview.test`;
    const mia = await member(h, ws, ownerEmail, "event_manager");
    h.fakeCrm(ws.tenantId).owners.set(ownerEmail, "crm-user-mia");
    const r = await h.call("PUT", "/api/routing-rules", {
      token: ws.ownerToken,
      body: { eventId, rules: [{ kind: "country", countries: ["DE"], ownerUserId: mia }] },
    });
    assert.equal(r.status, 200, r.text);
    const l = await conversation(h, ws, {
      eventId,
      contact: { firstName: "Clara", lastName: "View", email: "clara@crmview.test", company: "View AG", country: "DE" },
      rating: "A",
      contactType: "customer",
      followup: "Visit",
    });
    await allSynced(h, ws, [l.id]);
    const grid = await h.call("GET", `/api/office/leads?event=${eventId}`, { token: ws.ownerToken });
    assert.equal(grid.status, 200, grid.text);
    const row = grid.json.items.find((x: any) => x.id === l.id);
    assert.equal(row.rating, "A");
    assert.deepEqual(
      [row.ratingLevel.key, row.ratingLevel.label.en, row.ratingLevel.index],
      ["hot", "Hot", 0],
      "a stored A is the first level of the default scale",
    );
    assert.equal(row.contactType, "customer");
    assert.equal(row.intention, "Visit");
    assert.equal(row.owner.userId, mia);
    const s = await leadSync(ws, l.id);
    const c = h.fakeCrm(ws.tenantId).contacts.get(s.crm_id)!;
    assert.equal(c.rating, "Hot", "rating is a CRM field (the level's CRM value)");
    assert.equal(c.contactType, "customer");
    assert.equal(c.intention, "Visit", "intention is a CRM field");
    assert.equal(c.ownerId, "crm-user-mia", "the owner is the CRM owner");
  });
  // @relation(US-301-AC3, scope=range_end)

  // @relation(US-302-AC2, scope=range_start)
  test("by default no AI-filled value reaches the CRM before a person confirms it; the rule in force is shown", async () => {
    const ws = await h.workspace("Hold");
    const id = randomUUID();
    const put = await h.call("PUT", `/api/leads/${id}`, {
      token: ws.deviceKey,
      body: h.lead(ws.eventId, { id, source: "card", contact: {}, cardImage: PNG }),
    });
    assert.equal(put.status, 200, put.text);
    await h.until(
      async () => (await sql(ws, "select status from lead where id = $1", [id])).rows[0]?.status === "needs_review",
      20_000,
    );
    await quiet(h);
    assert.equal(h.fakeCrm(ws.tenantId).contacts.size, 0, "nothing in the CRM while the AI value waits");
    const low = await h.call("GET", "/api/office/review/low-confidence", { token: ws.ownerToken });
    assert.equal(low.status, 200, low.text);
    assert.deepEqual(low.json.rule, { autoApply: false }, "the rule in force: no auto-apply");
    const it = low.json.items.find((x: any) => x.leadId === id);
    const jt = it.fields.find((f: any) => f.field === "jobTitle");
    assert.equal(jt.needsCheck, true);
    assert.equal(jt.confidenceWord, "unsure");
    assert.equal(it.fields[0].field, "jobTitle", "the unsure field first");
    assert.equal(it.hasCard, true);
    // The reviewer corrects the unsure value and releases the lead
    const ap = await h.call("POST", `/api/leads/${id}/review`, {
      token: ws.ownerToken,
      body: { action: "approve", contact: { ...it.contact, jobTitle: "Head of Purchasing" } },
    });
    assert.equal(ap.status, 200, ap.text);
    await allSynced(h, ws, [id]);
    const c = [...h.fakeCrm(ws.tenantId).contacts.values()][0]!;
    assert.equal(c.jobTitle, "Head of Purchasing", "the confirmed value reached the CRM");
    const audit = (
      await sql(ws, "select action from audit_log where entity_id = $1 and action like 'lead.review%'", [id])
    ).rows.map((r) => r.action);
    assert.deepEqual(audit, ["lead.review_approved"]);
  });
  // @relation(US-302-AC2, scope=range_end)

  // @relation(US-405-AC2, scope=range_start)
  test("the 5 provenance fields of an AI-filled value are in the API", async () => {
    const ws = await h.workspace("Prov");
    const id = randomUUID();
    await h.call("PUT", `/api/leads/${id}`, {
      token: ws.deviceKey,
      body: h.lead(ws.eventId, { id, source: "card", contact: {}, cardImage: PNG }),
    });
    await h.until(
      async () => (await sql(ws, "select status from lead where id = $1", [id])).rows[0]?.status === "needs_review",
      20_000,
    );
    const ex = await h.call("GET", `/api/leads/${id}/extraction`, { token: ws.ownerToken });
    assert.equal(ex.status, 200, ex.text);
    const f = ex.json[0].fields.lastName;
    for (const k of ["model", "route", "region", "promptVersion", "confidence"])
      assert.ok(f[k] !== undefined && f[k] !== null, `extraction run: ${k}`);
    const o = await h.call("GET", `/api/office/leads/${id}`, { token: ws.ownerToken });
    assert.equal(o.status, 200, o.text);
    const ln = o.json.ai.find((a: any) => a.field === "lastName");
    assert.deepEqual(
      {
        model: ln.model,
        provider: ln.provider,
        region: ln.region,
        promptVersion: ln.promptVersion,
        confidence: ln.confidence,
        confirmed: ln.confirmed,
      },
      {
        model: "claude-haiku-4-5",
        provider: "bedrock-eu-central-1",
        region: "eu-central-1",
        promptVersion: "card-v7",
        confidence: 0.97,
        confirmed: false,
      },
    );
    // a person's edit makes it a person's value
    const v = await h.call("GET", `/v1/leads/${id}`, { token: ws.ownerToken });
    const p = await h.call("PATCH", `/v1/leads/${id}`, {
      token: ws.ownerToken,
      headers: { "if-match": v.headers.get("etag")! },
      body: { policy: "overwrite", contact: { lastName: "Musterfrau" } },
    });
    assert.equal(p.status, 200, p.text);
    const o2 = await h.call("GET", `/api/office/leads/${id}`, { token: ws.ownerToken });
    assert.equal(o2.json.ai.find((a: any) => a.field === "lastName").confirmed, true);
  });
  // @relation(US-405-AC2, scope=range_end)

  // @relation(US-311-AC2, scope=range_start)
  test("whatever is chosen for a same-person suggestion, every conversation is written as its own activity", async () => {
    const ws = await h.workspace("Same");
    const fake = () => h.fakeCrm(ws.tenantId);
    // pair 1: same name, other company, no e-mail -> a match suggestion; decided "link"
    const a1 = await conversation(h, ws, {
      contact: { firstName: "Rita", lastName: "Reimann", email: "rita@reimann-gmbh.test", company: "Reimann GmbH" },
    });
    const b1 = await conversation(h, ws, {
      contact: { firstName: "Bernd", lastName: "Brockmann", email: "bernd@brockmann-ag.test", company: "Brockmann AG" },
    });
    await allSynced(h, ws, [a1.id, b1.id]);
    const a2 = await conversation(h, ws, {
      contact: { firstName: "Rita", lastName: "Reimann", company: "Nordwind Logistik" },
    });
    // pair 2: decided "different person"
    const b2 = await conversation(h, ws, {
      contact: { firstName: "Bernd", lastName: "Brockmann", company: "Brockmann Logistik" },
    });
    const list = (await h.until(async () => {
      const r = await h.call("GET", "/api/office/review/same-person", { token: ws.ownerToken });
      const items = r.json.items as any[];
      return items.some((s) => s.leadId === a2.id) && items.some((s) => s.leadId === b2.id) ? items : null;
    }, 20_000))!;
    const pa = list.find((s: any) => s.leadId === a2.id);
    const pb = list.find((s: any) => s.leadId === b2.id);
    assert.equal(list.filter((s: any) => s.leadId === a2.id).length, 1, "one suggestion per pair");
    // The nav count is one per conversation waiting, although each pair has a local and a CRM item
    const items = (await h.call("GET", "/api/review-items", { token: ws.ownerToken })).json as any[];
    assert.ok(items.filter((x) => x.leadId === a2.id).length >= 2, "the pair has two review items");
    assert.equal(
      (await h.call("GET", "/api/console/counts", { token: ws.ownerToken })).json.review,
      2,
      "two conversations wait",
    );
    assert.deepEqual(pa.reason, { same: ["name"], different: ["company"] }, "same name, different company");
    assert.equal(pa.rows.find((r: any) => r.field === "company").match, "different");
    assert.equal(
      (
        await h.call("POST", "/api/office/review/same-person/decide", {
          token: ws.ownerToken,
          body: { key: pa.key, decision: "link" },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await h.call("POST", "/api/office/review/same-person/decide", {
          token: ws.ownerToken,
          body: { key: pb.key, decision: "different" },
        })
      ).status,
      200,
    );
    await allSynced(h, ws, [a1.id, a2.id, b1.id, b2.id], 40_000);
    const actFor = (id: string) => fake().activities.filter((x) => x.marker === activityMarker(id));
    for (const l of [a1, a2, b1, b2])
      assert.equal(actFor(l.id).length, 1, `one activity for ${l.contact.firstName} ${l.id}`);
    assert.equal(
      (await leadSync(ws, a2.id)).crm_id,
      (await leadSync(ws, a1.id)).crm_id,
      "linked: one contact, two activities",
    );
    // "same person" leaves ONE person in leadfair too (a recorded person merge), not only one CRM contact
    const persons = async (ids: string[]) =>
      (await sql(ws, "select count(distinct person_id)::int as n from lead where id = any($1)", [ids])).rows[0].n;
    assert.equal(await persons([a1.id, a2.id]), 1, "linked pair: one person");
    assert.equal(await persons([b1.id, b2.id]), 2, "different person: two persons");
    assert.equal(
      (
        await sql(ws, "select count(*)::int as n from person_merge where bridging_lead = $1 and undone_at is null", [
          a2.id,
        ])
      ).rows[0].n,
      1,
      "the merge is recorded (reversible)",
    );
    assert.notEqual(
      (await leadSync(ws, b2.id)).crm_id,
      (await leadSync(ws, b1.id)).crm_id,
      "different person: own contact",
    );
    assert.equal(
      (
        await sql(
          ws,
          "select count(*)::int as n from lead where id = any($1) and deleted_at is null and status <> 'discarded'",
          [[a1.id, a2.id, b1.id, b2.id]],
        )
      ).rows[0].n,
      4,
      "no conversation discarded",
    );
    assert.equal(
      (await h.call("GET", "/api/office/review/same-person", { token: ws.ownerToken })).json.items.length,
      0,
    );
  });
  // @relation(US-311-AC2, scope=range_end)

  // @relation(US-311-AC2, US-311-AC3, scope=range_start)
  test("a person-matching suggestion and the CRM match of the same pair are one suggestion; link keeps both conversations", async () => {
    const ws = await h.workspace("Person");
    const p1 = await conversation(h, ws, {
      contact: { firstName: "Paula", lastName: "Peters", email: "info.pp@peters-kg.test", company: "Peters KG" },
    });
    await allSynced(h, ws, [p1.id]);
    const p2 = await conversation(h, ws, {
      contact: { firstName: "Peter", lastName: "Paulsen", email: "info.pp@peters-kg.test", company: "Peters KG" },
    });
    const s = (await h.until(async () => {
      const items = (await h.call("GET", "/api/office/review/same-person", { token: ws.ownerToken })).json
        .items as any[];
      const mine = items.filter((x) => x.leadId === p2.id);
      return mine.length && mine[0].sources.length === 2 ? mine : null;
    }, 20_000))!;
    assert.equal(s.length, 1, "leadfair and CRM evidence combined, not shown twice");
    assert.deepEqual([...s[0].sources].sort(), ["crm", "leadfair"]);
    assert.ok(
      s[0].reason.different.includes("name") && s[0].reason.same.includes("email"),
      JSON.stringify(s[0].reason),
    );
    const d = await h.call("POST", "/api/office/review/same-person/decide", {
      token: ws.ownerToken,
      body: { key: s[0].key, decision: "link" },
    });
    assert.equal(d.status, 200, d.text);
    await allSynced(h, ws, [p1.id, p2.id], 30_000);
    assert.equal(
      (await sql(ws, "select count(distinct person_id)::int as n from lead where id = any($1)", [[p1.id, p2.id]]))
        .rows[0].n,
      1,
      "one person",
    );
    assert.equal(
      (await sql(ws, "select count(*)::int as n from lead where id = any($1) and deleted_at is null", [[p1.id, p2.id]]))
        .rows[0].n,
      2,
    );
    for (const l of [p1, p2])
      assert.equal(h.fakeCrm(ws.tenantId).activities.filter((x) => x.marker === activityMarker(l.id)).length, 1);
  });
  // @relation(US-311-AC2, US-311-AC3, scope=range_end)

  // @relation(US-315-AC2, scope=range_start)
  test("console delete: the activity we wrote goes; the contact only when no other conversation and no CRM data from before refer to it; the dialog names the case", async () => {
    const ws = await h.workspace("Del");
    const fake = () => h.fakeCrm(ws.tenantId);
    const lone = await conversation(h, ws, {
      contact: { firstName: "Tess", lastName: "Test", email: "tess@del.test", company: "Test GmbH" },
    });
    const s1 = await conversation(h, ws, {
      contact: { firstName: "Sam", lastName: "Shared", email: "sam@shared.test", company: "Shared AG" },
    });
    await allSynced(h, ws, [lone.id, s1.id]);
    const s2 = await conversation(h, ws, {
      contact: { firstName: "Sam", lastName: "Shared", email: "sam@shared.test", company: "Shared AG" },
    });
    // a record that was in the CRM before leadfair: leadfair links to it
    fake().contacts.set("pre-1", {
      firstName: "Olga",
      lastName: "Old",
      email: "olga@before.test",
      company: "Before SE",
    } as never);
    const old = await conversation(h, ws, {
      contact: { firstName: "Olga", lastName: "Old", email: "olga@before.test", company: "Before SE" },
    });
    const draft = await conversation(h, ws, {
      contact: { firstName: "Nina", lastName: "Notyet", email: "nina@del.test" },
      complete: false,
    });
    await allSynced(h, ws, [s2.id, old.id], 30_000);
    assert.equal((await leadSync(ws, old.id)).crm_id, "pre-1", "linked to the existing record");
    const ids = [lone.id, s1.id, old.id, draft.id];
    const pv = await h.call("GET", `/api/office/leads/delete-preview?ids=${ids.join(",")}`, { token: ws.ownerToken });
    assert.equal(pv.status, 200, pv.text);
    const caseOf = (id: string) => pv.json.items.find((x: any) => x.leadId === id).case;
    assert.equal(caseOf(lone.id), "contact_ours");
    assert.equal(caseOf(s1.id), "contact_shared");
    assert.equal(caseOf(old.id), "contact_existing");
    assert.equal(caseOf(draft.id), "not_in_crm");
    assert.equal(pv.json.canDeleteCrm, true);
    // event managers may delete conversations, but only the CRM admin deletes CRM records
    const emEmail = `em-${randomUUID().slice(0, 4)}@del.test`;
    await member(h, ws, emEmail, "event_manager");
    const emToken = await h.login(emEmail);
    assert.equal(
      (
        await h.call("POST", "/api/office/leads/delete", {
          token: emToken,
          headers: { "x-tenant-id": ws.tenantId },
          body: { ids, crm: "delete_written" },
        })
      ).status,
      403,
    );
    const before = { contacts: new Set(fake().contacts.keys()), acts: fake().activities.length };
    const del = await h.call("POST", "/api/office/leads/delete", {
      token: ws.ownerToken,
      body: { ids, crm: "delete_written" },
    });
    assert.equal(del.status, 200, del.text);
    assert.equal(del.json.deleted, 4);
    await quiet(h);
    await h.until(
      async () =>
        (await sql(ws, "select count(*)::int as n from crm_erasure where status = 'pending'")).rows[0].n === 0,
      20_000,
    );
    const sLone = lone.id;
    assert.equal(
      fake().activities.filter((a) => a.marker === activityMarker(sLone)).length,
      0,
      "the activity of the lone conversation is gone",
    );
    assert.equal(
      fake().activities.filter((a) => a.marker === activityMarker(s1.id)).length,
      0,
      "the shared conversation's activity is gone",
    );
    assert.equal(
      fake().activities.filter((a) => a.marker === activityMarker(s2.id)).length,
      1,
      "the other conversation keeps its activity",
    );
    assert.equal(fake().activities.filter((a) => a.marker === activityMarker(old.id)).length, 0);
    const gone = [...before.contacts].filter((k) => !fake().contacts.has(k));
    assert.equal(gone.length, 1, `only the lone contact goes: ${gone}`);
    assert.ok(fake().contacts.has("pre-1"), "a record from before stays");
    assert.ok(fake().contacts.has((await leadSync(ws, s2.id)).crm_id), "the shared contact stays");
    // removed from grid, phones (projection) and analytics
    const grid = await h.call("GET", "/api/office/leads", { token: ws.ownerToken });
    assert.deepEqual(grid.json.items.map((x: any) => x.id).sort(), [s2.id].sort());
    assert.equal(
      (await h.owner.query("select count(*)::int as n from sync.lead_v where id = any($1)", [ids])).rows[0].n,
      0,
      "gone from the phones (the sync projection)",
    );
    assert.equal(
      (await h.owner.query("select count(*)::int as n from sync.lead_v where id = $1", [s2.id])).rows[0].n,
      1,
    );
    const an = await h.call("GET", "/api/dashboard/analytics", { token: ws.ownerToken });
    assert.equal(an.json.total, 1);
    // no suppression: a deleted test lead's address may get mail again
    assert.equal((await sql(ws, "select count(*)::int as n from suppression")).rows[0].n, 0);
    assert.ok(
      (await sql(ws, "select 1 from audit_log where action = 'lead.deleted' and entity_id = $1", [lone.id])).rowCount,
    );
  });
  // @relation(US-315-AC2, scope=range_end)

  // @relation(US-315-AC2, scope=range_start)
  test("'keep' leaves every CRM record; booth staff and other workspaces cannot delete", async () => {
    const ws = await h.workspace("Keep");
    const l = await conversation(h, ws, {
      contact: { firstName: "Kai", lastName: "Keep", email: "kai@keep.test", company: "Keep AG" },
    });
    await allSynced(h, ws, [l.id]);
    const other = await h.workspace("KeepOther");
    assert.equal(
      (await h.call("POST", "/api/office/leads/delete", { token: other.ownerToken, body: { ids: [l.id] } })).status,
      404,
    );
    const boothEmail = `booth-${randomUUID().slice(0, 4)}@keep.test`;
    await member(h, ws, boothEmail, "booth_staff");
    assert.equal(
      (
        await h.call("POST", "/api/office/leads/delete", {
          token: await h.login(boothEmail),
          headers: { "x-tenant-id": ws.tenantId },
          body: { ids: [l.id] },
        })
      ).status,
      403,
    );
    const acts = h.fakeCrm(ws.tenantId).activities.length;
    const r = await h.call("POST", "/api/office/leads/delete", {
      token: ws.ownerToken,
      body: { ids: [l.id], crm: "keep" },
    });
    assert.equal(r.status, 200, r.text);
    await quiet(h);
    assert.equal(h.fakeCrm(ws.tenantId).activities.length, acts);
    assert.equal(h.fakeCrm(ws.tenantId).contacts.size, 1);
  });
  // @relation(US-315-AC2, scope=range_end)

  // @relation(US-335-AC1, US-218-AC3, scope=range_start)
  test("exports on the free plan carry every lead with rating, contact type, topic, owner and notes; the grid filters by type", async () => {
    const ws = await h.workspace("Exp7b");
    const eventId = await intentionEvent(h, ws);
    const ownerEmail = `olaf.owner-${randomUUID().slice(0, 4)}@exp.test`;
    const olaf = await member(h, ws, ownerEmail, "event_manager");
    await h.call("PUT", "/api/routing-rules", {
      token: ws.ownerToken,
      body: { eventId, rules: [{ kind: "country", countries: ["AT"], ownerUserId: olaf }] },
    });
    const a = await conversation(h, ws, {
      eventId,
      contact: { firstName: "Anja", lastName: "Alpha", email: "anja@exp.test", company: "Alpha AG", country: "AT" },
      rating: "A",
      contactType: "customer",
      followup: "Offer",
      notes: ["Wants the 2027 price list"],
    });
    const b = await conversation(h, ws, {
      eventId,
      contact: { firstName: "Bea", lastName: "Press", email: "bea@exp.test", company: "Messe-Zeitung" },
      rating: "C",
      contactType: "press",
      followup: "None",
    });
    const plan = await h.call("GET", "/api/billing", { token: ws.ownerToken });
    assert.equal(plan.status, 200);
    assert.ok(!(plan.json.licences ?? []).some((x: any) => x.status === "active"), "no paid pass");
    const csv = await h.call("GET", `/api/leads.csv?event=${eventId}`, { token: ws.ownerToken });
    assert.equal(csv.status, 200, csv.text);
    const lines = csv.text.slice(1).split("\r\n");
    const header = lines[0]!.split(",").map((x) => JSON.parse(x));
    for (const c of ["rating", "contactType", "intention", "owner", "noteLog"]) assert.ok(header.includes(c), c);
    assert.equal(lines.length, 3, "both leads");
    const rowOf = (id: string) =>
      Object.fromEntries(
        lines
          .find((l) => l.includes(id))!
          .split(/,(?=")/)
          .map((v, i) => [header[i], JSON.parse(v)]),
      );
    const ra = rowOf(a.id);
    assert.equal(ra.rating, "Hot", "the export carries the level's CRM value");
    assert.equal(ra.contactType, "customer");
    assert.equal(ra.intention, "Offer");
    assert.match(ra.owner, /olaf/i);
    assert.match(ra.noteLog, /Wants the 2027 price list/);
    assert.equal(rowOf(b.id).contactType, "press");
    const x = await h.call("GET", `/api/leads.xlsx?event=${eventId}`, { token: ws.ownerToken });
    assert.equal(x.status, 200);
    const text = xlsxText(x.buf);
    for (const s of ["contactType", "customer", "press", "Offer", "Wants the 2027 price list"])
      assert.ok(text.includes(s), `xlsx: ${s}`);
    const v = await h.call("GET", `/api/leads.vcf?event=${eventId}`, { token: ws.ownerToken });
    assert.match(v.text.replace(/\r\n /g, ""), /Rating: Hot/, "vCard lines are folded at 75 octets");
    assert.match(v.text, /Contact type: press/);
    assert.match(v.text, /Intention: Offer/);
    assert.match(v.text, /Owner: /);
    // The grid filters by type (unset = prospect)
    const g = await h.call("GET", `/api/office/leads?event=${eventId}&type=press`, { token: ws.ownerToken });
    assert.deepEqual(
      g.json.items.map((r: any) => r.id),
      [b.id],
    );
    const g2 = await h.call("GET", `/api/office/leads?event=${eventId}&type=customer,prospect&rating=A&sort=rating`, {
      token: ws.ownerToken,
    });
    assert.deepEqual(
      g2.json.items.map((r: any) => r.id),
      [a.id],
    );
    const g3 = await h.call("GET", `/api/office/leads?event=${eventId}&type=customer,prospect&rating=top&sort=rating`, {
      token: ws.ownerToken,
    });
    assert.deepEqual(
      g3.json.items.map((r: any) => r.id),
      [a.id],
      "'top' = the best level of the event's scale",
    );
  });
  // @relation(US-335-AC1, US-218-AC3, scope=range_end)

  // @relation(US-315-AC2, scope=range_start)
  test("a contact leadfair created stays 'ours' after a re-push (inline edit): the case and the CRM delete follow the first create", async () => {
    const ws = await h.workspace("Repush");
    const l = await conversation(h, ws, {
      contact: { firstName: "Ingrid", lastName: "Krause", email: "ingrid@repush.test", company: "Krause GmbH" },
    });
    await allSynced(h, ws, [l.id]);
    const crmId = (await leadSync(ws, l.id)).crm_id;
    const v = await h.call("GET", `/v1/leads/${l.id}`, { token: ws.ownerToken });
    const p = await h.call("PATCH", `/v1/leads/${l.id}`, {
      token: ws.ownerToken,
      headers: { "if-match": v.headers.get("etag")! },
      body: { policy: "overwrite", contact: { jobTitle: "CFO" } },
    });
    assert.equal(p.status, 200, p.text);
    await h.until(async () => h.fakeCrm(ws.tenantId).contacts.get(crmId)?.jobTitle === "CFO", 20_000);
    await quiet(h);
    const st = (await sql(ws, "select action from lead_sync where lead_id = $1", [l.id])).rows[0].action;
    const decisions = (
      await sql(
        ws,
        "select decision from match_decision where lead_id = $1 and source = 'crm' and role = 'person' order by id",
        [l.id],
      )
    ).rows.map((r) => r.decision);
    assert.equal(decisions[0], "create");
    // The scenario: neither the last action nor the latest decision says "created" any more
    assert.ok(st !== "created" && decisions.at(-1) !== "create", `re-pushed (action ${st}, decisions ${decisions})`);
    const pv = await h.call("GET", `/api/office/leads/delete-preview?ids=${l.id}`, { token: ws.ownerToken });
    assert.equal(pv.json.items[0].case, "contact_ours", "leadfair created it: the first decision counts");
    assert.equal(
      (
        await h.call("POST", "/api/office/leads/delete", {
          token: ws.ownerToken,
          body: { ids: [l.id], crm: "delete_written" },
        })
      ).status,
      200,
    );
    await h.until(
      async () =>
        (await sql(ws, "select count(*)::int as n from crm_erasure where status = 'pending'")).rows[0].n === 0,
      20_000,
    );
    assert.equal(
      h.fakeCrm(ws.tenantId).contacts.has(crmId),
      false,
      "the contact leadfair created is deleted in the CRM",
    );
    assert.equal(
      (await sql(ws, "select count(*)::int as n from crm_erasure where status = 'skipped_existing'")).rows[0].n,
      0,
    );
  });
  // @relation(US-315-AC2, scope=range_end)

  test("a reviewer cannot delete conversations; booth staff get no office API", async () => {
    const ws = await h.workspace("Roles7b");
    const l = await conversation(h, ws, {
      contact: { firstName: "Rolf", lastName: "Role", email: "rolf@roles.test", company: "Role AG" },
    });
    const rev = `lena.koch-${randomUUID().slice(0, 4)}@roles.test`;
    await member(h, ws, rev, "reviewer");
    const rt = await h.login(rev);
    const hdr = { "x-tenant-id": ws.tenantId };
    assert.equal(
      (await h.call("GET", `/api/office/leads/delete-preview?ids=${l.id}`, { token: rt, headers: hdr })).status,
      403,
    );
    assert.equal(
      (await h.call("POST", "/api/office/leads/delete", { token: rt, headers: hdr, body: { ids: [l.id] } })).status,
      403,
    );
    assert.equal(
      (await h.call("GET", `/api/office/leads/${l.id}`, { token: rt, headers: hdr })).json.can.delete,
      false,
    );
    const booth = `jonas-${randomUUID().slice(0, 4)}@roles.test`;
    await member(h, ws, booth, "booth_staff");
    const bt = await h.login(booth);
    assert.equal((await h.call("GET", "/api/office/leads", { token: bt, headers: hdr })).status, 403);
    assert.equal((await h.call("GET", `/api/office/leads/${l.id}`, { token: bt, headers: hdr })).status, 403);
  });

  test("nav counts: review, CRM errors and needs owner per event; out-of-scope events are 404", async () => {
    const ws = await h.workspace("Counts");
    const eventId = await intentionEvent(h, ws);
    await conversation(h, ws, {
      eventId,
      contact: { firstName: "Una", lastName: "Routed", email: "una@counts.test", company: "Una AG" },
    });
    const mia = await member(h, ws, `mia-${randomUUID().slice(0, 4)}@counts.test`, "event_manager");
    await h.call("PUT", "/api/routing-rules", {
      token: ws.ownerToken,
      body: { eventId, rules: [{ kind: "country", countries: ["FR"], ownerUserId: mia }] },
    });
    const c = await h.call("GET", `/api/console/counts?eventId=${eventId}`, { token: ws.ownerToken });
    assert.equal(c.status, 200, c.text);
    assert.equal(c.json.needsOwner, 1);
    assert.equal(typeof c.json.review, "number");
    assert.equal(typeof c.json.syncErrors, "number");
    const other = await h.workspace("CountsOther");
    assert.equal(
      (await h.call("GET", `/api/console/counts?eventId=${eventId}`, { token: other.ownerToken })).status,
      404,
      "another workspace's event",
    );
    assert.equal(
      (await h.call("GET", "/api/console/counts", { token: ws.deviceKey })).status,
      403,
      "API keys have no console",
    );
  });

  // @relation(US-261-AC8, scope=range_start)
  test("nav count: paused Teams channels, the same set as the Teams page banner", async () => {
    const ws = await h.workspace("TeamsCount");
    const eventId = await intentionEvent(h, ws);
    const ch = (event: string | null, status: string) =>
      h.db.command({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } }, (tx) =>
        tx.q(
          "insert into teams_channel (tenant_id, event_id, name, url_sealed, url_tail, status, created_by) values ($1, $2, 'Booth', '\\x00', 'abc', $3, 'test')",
          [ws.tenantId, event, status],
        ),
      );
    assert.equal((await h.call("GET", "/api/console/counts", { token: ws.ownerToken })).json.teamsBroken, 0);
    await ch(null, "broken");
    await ch(eventId, "broken");
    await ch(eventId, "working");
    const c = (await h.call("GET", `/api/console/counts?eventId=${eventId}`, { token: ws.ownerToken })).json;
    assert.equal(c.teamsBroken, 2);
    assert.equal(
      (await h.call("GET", "/api/teams/channels", { token: ws.ownerToken })).json.broken,
      2,
      "equals the page banner",
    );
    // an event manager scoped to the event: only that event's channel (the page shows no workspace-wide ones)
    const mia = `mia-${randomUUID().slice(0, 4)}@teamscount.test`;
    await member(h, ws, mia, "event_manager", [eventId]);
    const mt = await h.login(mia);
    assert.equal(
      (await h.call("GET", "/api/console/counts", { token: mt })).json.teamsBroken,
      (await h.call("GET", "/api/teams/channels", { token: mt })).json.broken,
    );
  });
  // @relation(US-261-AC8, scope=range_end)
});
