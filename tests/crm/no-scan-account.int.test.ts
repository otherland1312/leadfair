// @relation(US-206-AC2, scope=file)
// "A conversation without a person syncs as an activity on the matching account,
// or stays CSV-only if no account matches; it has no consent or notice step." Through the app: the phone's no-scan
// upload (company + interest, completed without a consent payload) -> CRM push job -> fake CRM, HubSpot and
// Salesforce simulators. Complement-only (the account is linked, never written, never created), idempotent (a re-run
// and a retry after a lost response write nothing twice), consent (no record, no DOI mail, the activity says "no").
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { StaticToken } from "@leadfair/connector-sdk";
import { HubSpotConnector } from "@leadfair/connector-hubspot";
import { SalesforceConnector } from "@leadfair/connector-salesforce";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice } from "../helpers/sync.ts";
import { addNote, allSynced, quiet, syncOf } from "./crm-helpers.ts";
import { JOB_CRM_PUSH } from "../../apps/api/src/jobs/pipeline.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const noSleep = { now: () => Date.now(), sleep: async () => {} };

/** the phone's "No scan" save: company + interest chip, completed; no name, e-mail, phone, consent or image */
async function noScan(ws: Ws, company: string | null, d = new TestDevice()) {
  const m = d.create(ws.eventId, {
    ...(company ? { contact: { company } } : {}),
    answers: { interest: ["Drives"] },
    completed: true,
  });
  const r = await d.send(h, ws.deviceKey, [m]);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.results?.[0]?.error ?? null, null, r.text);
  return { id: m.id, d };
}
const settled = (ws: Ws, id: string, status: string) =>
  h.until(async () => ((await syncOf(h, ws, id))?.status === status ? syncOf(h, ws, id) : null), 30_000);
/** consent given / refused / shown (the step the phone skips); the automatic Art. 6(1)(f) `lead_capture` basis row of every lead is not a step */
const consentRows = async (ws: Ws, id: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select 'record' as t, purpose, null as change from consent_record where tenant_id = $1 and lead_id = $2 and purpose <> 'lead_capture' union all select 'history', purpose, change from consent_history where tenant_id = $1 and lead_id = $2",
        [ws.tenantId, id],
      ),
    )
  ).rows;

// @relation(US-206-AC2, scope=range_start)
describe("a conversation without a person", () => {
  // @relation(US-206-AC2, scope=range_start)
  test("fake CRM: an activity on the matching account; no contact, no account created; re-run writes nothing; no consent step", async () => {
    const ws = await h.workspace("NsAcc");
    const fake = h.fakeCrm(ws.tenantId);
    fake.companies.set("acc-k", { name: "Kessler Antriebe GmbH", domain: "kessler.example" });
    const before = JSON.stringify([...fake.companies]);
    const { id } = await noScan(ws, "Kessler Antriebe GmbH");
    await addNote(h, ws, id, "wants the brochure");
    const s = await settled(ws, id, "synced");
    assert.equal(s.crm_status, "synced", "the device sees it as in the CRM");
    assert.equal(s.crm_id, null, "no person record id: consent and erasure jobs never touch the account");
    await quiet(h);
    assert.equal(fake.contacts.size, 0, "no person record");
    assert.equal(JSON.stringify([...fake.companies]), before, "the account is linked, never written or created");
    assert.equal(fake.activities.length, 1);
    assert.deepEqual([fake.activities[0]!.companyId, fake.activities[0]!.contactId], ["acc-k", undefined]);
    assert.match(fake.activities[0]!.body, /interest: Drives/i);
    assert.match(fake.activities[0]!.body, /Marketing email consent: no/);
    await h.until(() => fake.entryNotes.some((n) => n.body === "wants the brochure"));
    assert.equal(fake.entryNotes.find((n) => n.body === "wants the brochure")!.companyId, "acc-k");
    // idempotent: the push job again (a duplicate job, a retry after a crash)
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
      await tx.q("update lead_sync set status = 'pending' where tenant_id = $1 and lead_id = $2", [ws.tenantId, id]);
      await h.jobs.enqueue(
        tx.client,
        JOB_CRM_PUSH,
        { tenantId: ws.tenantId, leadId: id, traceId: "t" },
        { jobKey: `lead:${ws.tenantId}:${id}`, queue: `lead:${ws.tenantId}:${id}` },
      );
    });
    await allSynced(h, ws, [id]);
    await quiet(h);
    assert.equal(fake.activities.length, 1, "0 duplicates");
    assert.equal(fake.entryNotes.filter((n) => n.body === "wants the brochure").length, 1);
    // no consent or notice step: nothing recorded, no double opt-in mail
    assert.deepEqual(await consentRows(ws, id), []);
    assert.equal(
      (await h.db.read(ws.tenantId, (q) => q.query("select consent from lead where id = $1", [id]))).rows[0].consent,
      null,
    );
    assert.ok(!h.mail.sent.some((m: any) => JSON.stringify(m).includes(id)), "no mail for this conversation");
  });
  // @relation(US-206-AC2, scope=range_end)

  // @relation(US-206-AC2, scope=range_start)
  test("no matching account: CSV-only (final, not an error), in the CSV export, visible to the device; nothing in the CRM", async () => {
    const ws = await h.workspace("NsCsv");
    const fake = h.fakeCrm(ws.tenantId);
    fake.companies.set("acc-k", { name: "Kessler Antriebe GmbH" });
    const { id, d } = await noScan(ws, "Nordwind Logistik KG");
    const { id: blank } = await noScan(ws, null, d);
    const s = await settled(ws, id, "csv_only");
    assert.equal(s.crm_status, "csv_only", "the device sees csv_only (contract 1.3)");
    assert.match(
      s.reason,
      /^Not in the CRM: no matching account in the CRM\. The conversation is in the CSV export\.$/,
    );
    assert.equal((await settled(ws, blank, "csv_only")).status, "csv_only", "no company at all: CSV-only too");
    await quiet(h);
    assert.equal(fake.activities.length + fake.contacts.size, 0);
    assert.equal(fake.companies.size, 1, "never a created account");
    assert.equal(
      ((await h.call("GET", "/api/sync-errors", { token: ws.ownerToken })).json as any[]).filter(
        (e) => e.leadId === id || e.leadId === blank,
      ).length,
      0,
      "not in the CRM error queue",
    );
    const csv = await h.call("GET", "/api/leads.csv", { token: ws.ownerToken });
    assert.equal(csv.status, 200);
    assert.match(csv.text, /Nordwind Logistik KG/, "the conversation is in the CSV export");
    const api = (await h.call("GET", "/api/leads", { token: ws.ownerToken })).json.find((l: any) => l.id === id);
    assert.equal(api.sync.status, "csv_only");
    assert.deepEqual(await consentRows(ws, id), [], "no consent step");
    // the visitor's e-mail added later makes it a person (a sales conversation again: its answers count): pushed again
    const r = await d.send(h, ws.deviceKey, [
      d.edit(id, { "contact.lastName": "Wind", "contact.email": "nils@nordwind.test", "answers.followup": "Call" }),
    ]);
    assert.equal(r.status, 200, r.text);
    await allSynced(h, ws, [id]);
    assert.equal(fake.contacts.size, 1);
  });
  // @relation(US-206-AC2, scope=range_end)

  // @relation(US-206-AC2, scope=range_start)
  test("HubSpot: the note on the matching company only; a lost response and the retry give one note", async () => {
    const ws = await h.workspace("NsHub");
    const { sim } = await h.connectHubSpot(ws, { externalIdProperty: true });
    sim.indexLagMs = 0; // the company existed long before the fair
    const admin = new HubSpotConnector({
      tokens: new StaticToken(sim.registerToken("pat-seed")),
      fetch: sim.fetch,
      clock: noSleep,
    });
    const co = await admin.create("companies", { name: "Kessler Antriebe GmbH" });
    let lose = true;
    sim.chaos = (op) => (op === "POST /crm/v3/objects/notes" && lose ? ((lose = false), "lost") : undefined);
    const { id } = await noScan(ws, "Kessler Antriebe GmbH");
    await allSynced(h, ws, [id], 45_000);
    await quiet(h);
    const notes = [...(sim.assoc.get(`companies:${co.id}`) ?? [])].filter((x) => x.startsWith("notes:"));
    assert.equal(notes.length, 1, "0 duplicates after the lost response");
    assert.equal(sim.list("contacts").length, 0);
    assert.equal(sim.list("companies").length, 1);
    assert.equal(lose, false, "the lost response happened");
  });
  // @relation(US-206-AC2, scope=range_end)

  // @relation(US-206-AC2, scope=range_start)
  test("Salesforce (Lead mode): a Task on the matching Account (WhatId, no WhoId); no Lead; no match -> CSV-only", async () => {
    const ws = await h.workspace("NsSf");
    const { sim } = await h.connectSalesforce(ws);
    const admin = new SalesforceConnector({
      tokens: new StaticToken(sim.registerToken("sess-seed")),
      instanceUrl: sim.instanceUrl,
      fetch: sim.fetch,
      clock: noSleep,
    });
    const acc = await admin.create("Account", { Name: "Kessler Antriebe GmbH" });
    const { id, d } = await noScan(ws, "Kessler Antriebe GmbH");
    const { id: other } = await noScan(ws, "Nordwind Logistik KG", d);
    await allSynced(h, ws, [id], 45_000);
    assert.equal((await settled(ws, other, "csv_only")).status, "csv_only");
    await quiet(h);
    const tasks = sim.list("Task");
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.WhatId, acc.id);
    assert.equal(tasks[0]!.WhoId ?? null, null);
    assert.deepEqual([sim.list("Lead").length, sim.list("Contact").length, sim.list("Account").length], [0, 0, 1]);
  });
  // @relation(US-206-AC2, scope=range_end)
});
// @relation(US-206-AC2, scope=range_end)
