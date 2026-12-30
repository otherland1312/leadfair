// @relation(US-206-AC2, scope=file)
// A conversation without a person becomes an activity on the MATCHING account
// (never a created one), or stays CSV-only. Unit level on the FakeCrm: match, no match, review band, a human
// "not this account", idempotency after a lost response, note entries on the account, complement-only.
// The int test (tests/crm/no-scan-account.int.test.ts) gates the AC through the app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MappingDoc } from "@leadfair/domain";
import { FAKE_TEMPLATE, FakeCrm } from "./fake.ts";
import { MemoryJournal, accountObjectOf, syncAccount, type SyncRequest } from "./sync.ts";
import { activityMarker, type CanonicalLead } from "./mapping.ts";

const mapping = MappingDoc.parse(FAKE_TEMPLATE);
const noScan = (company: string | undefined, id = "0d0d0d0d-0000-4000-8000-000000000001"): CanonicalLead => ({
  id,
  contact: company ? { company } : {},
  answers: { interest: ["Drives"] },
  questions: [{ id: "interest", label: "Interest", type: "multi", options: ["Drives", "Sensors"] }],
  lead: {
    source: "manual",
    score: 10,
    capturedAt: "2026-11-29T09:00:00.000Z",
    capturedBy: "booth-1",
    completedAt: "2026-11-29T09:01:00.000Z",
  },
  event: { id: "ev-1", name: "Hannover Messe" },
  answerSummary: "Interest: Drives",
  activityBody: "Lead captured at Hannover Messe\nInterest: Drives",
});
const req = (l: CanonicalLead, over: Partial<SyncRequest> = {}): SyncRequest => ({ key: l.id, lead: l, ...over });
const seeded = () => {
  const crm = new FakeCrm();
  crm.companies.set("acc-1", { name: "Kessler Antriebe GmbH", domain: "kessler.example", website: "" });
  return crm;
};

// @relation(US-206-AC2, scope=range_start)
test("unit: a conversation without a person -> one activity on the matching account, no contact, no account created", async () => {
  const crm = seeded();
  const out = await syncAccount(
    { connector: crm, journal: new MemoryJournal(), mapping },
    req(noScan("Kessler Antriebe GmbH")),
  );
  assert.equal(out.status, "account", JSON.stringify(out));
  assert.equal(out.status === "account" && out.organization.ref.id, "acc-1");
  assert.equal(crm.contacts.size, 0, "no person record");
  assert.equal(crm.companies.size, 1, "no account created");
  assert.equal(crm.activities.length, 1);
  assert.equal(crm.activities[0]!.companyId, "acc-1");
  assert.equal(crm.activities[0]!.contactId, undefined, "the activity lies on the account only");
  assert.match(crm.activities[0]!.body, /Interest: Drives/);
});
// @relation(US-206-AC2, scope=range_end)

// @relation(US-206-AC2, scope=range_start)
test("unit: no matching account (or no company) -> unmatched (CSV-only), nothing written", async () => {
  const crm = seeded();
  const ctx = { connector: crm, journal: new MemoryJournal(), mapping };
  const a = await syncAccount(ctx, req(noScan("Völlig Unbekannt AG")));
  assert.deepEqual(a, { status: "unmatched", reason: "no matching account in the CRM" });
  const b = await syncAccount(ctx, req(noScan(undefined, "0d0d0d0d-0000-4000-8000-000000000002")));
  assert.equal(b.status, "unmatched");
  assert.equal(crm.activities.length + crm.contacts.size, 0);
  assert.equal(crm.companies.size, 1, "never a created account");
});
// @relation(US-206-AC2, scope=range_end)

// @relation(US-206-AC2, scope=range_start)
test("unit: idempotent: a lost activity response and a retry give exactly one activity; a replay writes nothing", async () => {
  const crm = seeded();
  const journal = new MemoryJournal();
  const ctx = { connector: crm, journal, mapping };
  crm.faults = (op) => (op === "createActivity" && crm.activities.length === 0 ? "after" : undefined);
  await assert.rejects(syncAccount(ctx, req(noScan("Kessler Antriebe GmbH"))));
  crm.faults = undefined;
  await journal.release();
  const again = await syncAccount(ctx, req(noScan("Kessler Antriebe GmbH")));
  assert.equal(again.status, "account");
  assert.equal(crm.activities.length, 1, "found by its marker, not written twice");
  const replay = await syncAccount(ctx, req(noScan("Kessler Antriebe GmbH")));
  assert.equal(replay.status === "account" && replay.replayed, true);
  assert.equal(crm.activities.length, 1);
});
// @relation(US-206-AC2, scope=range_end)

// @relation(US-206-AC2, scope=range_start)
test("unit: note entries of the conversation become notes on the account (one per entry, retried without duplicates)", async () => {
  const crm = seeded();
  const ctx = { connector: crm, journal: new MemoryJournal(), mapping };
  const notes = [
    {
      id: "n1",
      version: 1,
      deleted: false,
      input: {
        body: "wants the brochure",
        author: "Lisa",
        at: "2026-11-29T09:02:00.000Z",
        marker: activityMarker("note:n1"),
      },
    },
  ];
  await syncAccount(ctx, req(noScan("Kessler Antriebe GmbH"), { notes }));
  await syncAccount(ctx, req(noScan("Kessler Antriebe GmbH"), { notes }));
  assert.equal(crm.entryNotes.length, 1);
  assert.equal(crm.entryNotes[0]!.companyId, "acc-1");
  assert.equal(crm.entryNotes[0]!.contactId, undefined);
});
// @relation(US-206-AC2, scope=range_end)

// @relation(US-206-AC2, scope=range_start)
test("unit: complement-only: the matched account record is linked, never written (the conversation is the activity)", async () => {
  const crm = seeded();
  const before = JSON.stringify([...crm.companies]);
  const l = noScan("Kessler Antriebe GmbH");
  l.contact.website = "https://www.kessler.example";
  await syncAccount({ connector: crm, journal: new MemoryJournal(), mapping }, req(l));
  assert.equal(JSON.stringify([...crm.companies]), before, "no field of the account changed, not even an empty one");
  assert.equal(crm.activities.length, 1);
});
// @relation(US-206-AC2, scope=range_end)

// @relation(US-206-AC2, scope=range_start)
test("unit: two possible accounts -> review; a reviewer's 'not this account' -> CSV-only; 'link' -> activity on it", async () => {
  const crm = new FakeCrm();
  crm.companies.set("acc-1", { name: "Kessler Antriebe GmbH" });
  crm.companies.set("acc-2", { name: "Kessler Antriebe AG" });
  const ctx = { connector: crm, journal: new MemoryJournal(), mapping };
  const l = noScan("Kessler Antriebe");
  const r = await syncAccount(ctx, req(l));
  assert.equal(r.status, "review", JSON.stringify(r));
  const no = await syncAccount(ctx, req(l, { decisions: { organization: { action: "create" } } }));
  assert.deepEqual(no, { status: "unmatched", reason: "a reviewer decided that no CRM account matches" });
  const yes = await syncAccount(
    ctx,
    req(l, { decisions: { organization: { action: "link", ref: { object: "company", id: "acc-2" } } } }),
  );
  assert.equal(yes.status === "account" && yes.organization.ref.id, "acc-2");
  assert.equal(crm.activities[0]!.companyId, "acc-2");
  assert.equal(crm.companies.size, 2);
});
// @relation(US-206-AC2, scope=range_end)

// @relation(US-206-AC2, scope=range_start)
test("unit: without an organization object in the mapping the connector's account lookup is used (Salesforce Lead mode)", () => {
  const personOnly = MappingDoc.parse({
    ...FAKE_TEMPLATE,
    mode: "lead",
    objects: FAKE_TEMPLATE.objects.filter((o) => o.role === "person"),
  });
  const conn = Object.assign(new FakeCrm(), {
    accountLookup: () => ({
      object: "company",
      fields: [{ target: "name", source: "contact.company", required: true }],
    }),
  });
  assert.equal(accountObjectOf({ mapping: personOnly, connector: conn })?.object, "company");
  assert.equal(accountObjectOf({ mapping: personOnly, connector: new FakeCrm() }), null);
});
// @relation(US-206-AC2, scope=range_end)
