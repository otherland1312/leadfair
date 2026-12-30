// @relation(US-205b, scope=file)
// Write model in the SDK: one contact per person, one activity per
// conversation (a change is appended as an update note), one CRM note per note entry with edits and deletes, one deal
// per person and intention, the correction guard. Unit level; the int tests in tests/crm/ gate the ACs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MappingDoc } from "@leadfair/domain";
import { FAKE_TEMPLATE, FakeCrm } from "./fake.ts";
import {
  MemoryJournal,
  guardOverwrite,
  syncLead,
  writtenHash,
  type NoteEntryRequest,
  type SyncRequest,
} from "./sync.ts";
import { activityMarker, type CanonicalLead } from "./mapping.ts";
import { canonicalLead } from "./testing/contract.ts";

const base = MappingDoc.parse(FAKE_TEMPLATE);
const withDeals = { ...base, deal: { ...base.deal!, enabled: true } };
const conv = (n: number, over: Partial<CanonicalLead["lead"]> = {}): CanonicalLead => {
  const l = canonicalLead("abcdef12", "2026-11-28T09:00:00.000Z", 1);
  return {
    ...l,
    id: `${l.id.slice(0, -2)}${String(n).padStart(2, "0")}`,
    lead: { ...l.lead, ...over },
    activityBody: `conversation ${n}: rating ${over.rating ?? "-"}`,
  };
};
const note = (id: string, body: string, version = 1, deleted = false): NoteEntryRequest => ({
  id,
  version,
  deleted,
  input: {
    body,
    author: "jonas@kessler.test",
    at: "2026-11-28T09:05:00.000Z",
    marker: activityMarker(`note:${id}`),
    ...(version > 1 ? { edited: true } : {}),
  },
});
const req = (l: CanonicalLead, over: Partial<SyncRequest> = {}): SyncRequest => ({
  key: l.id,
  lead: l,
  entityKeys: { person: "person-1", organization: "org-1" },
  ...over,
});

test("two conversations of one person -> 1 contact, 2 activities, 1 deal per intention", async () => {
  const crm = new FakeCrm();
  const j = new MemoryJournal();
  const ctx = { connector: crm, journal: j, mapping: withDeals };
  const a = conv(1, { rating: "A", intention: "Offer" });
  const b = conv(2, { rating: "C", intention: "Offer" });
  const c = conv(3, { rating: "B", intention: "Demo" });
  const deal = (l: CanonicalLead) => ({
    key: `person-1:${l.lead.intention}`,
    input: {
      name: `${l.lead.intention}: x`,
      fields: {},
      marker: activityMarker(`deal:person-1:${l.lead.intention}`),
      at: l.lead.capturedAt,
    },
  });
  for (const l of [a, b, c]) {
    const out = await syncLead(ctx, req(l, { deal: deal(l) }));
    assert.equal(out.status, "synced");
  }
  assert.equal(crm.contacts.size, 1, "one contact per person");
  assert.equal(crm.activities.length, 3, "one activity per conversation");
  assert.deepEqual(
    crm.activities.map((x) => x.body.split(":")[0]),
    ["conversation 1", "conversation 2", "conversation 3"],
  );
  assert.deepEqual(crm.deals.map((d) => d.name).sort(), ["Demo: x", "Offer: x"], "one deal per intention");
  assert.equal(
    [...crm.contacts.values()][0]!.rating,
    "A",
    "complement only: the first conversation's rating stays on the person",
  );
});

// @relation(US-205b, scope=range_start)
test("the activity is never rewritten: a CRM user's edit survives; a changed conversation is appended once as an update note", async () => {
  const crm = new FakeCrm();
  const ctx = { connector: crm, journal: new MemoryJournal(), mapping: base };
  const l = conv(1, { rating: "B" });
  await syncLead(ctx, req(l));
  crm.activities[0]!.body += "\nSALES REP: called, wants offer by Friday";
  const again = await syncLead(ctx, req(l));
  assert.equal(again.status === "synced" && again.replayed, true, "unchanged: nothing written");
  const changed = await syncLead(ctx, req({ ...l, activityBody: "conversation 1: rating A" }));
  assert.equal(changed.status === "synced" && changed.activity?.updated, true);
  await syncLead(ctx, req({ ...l, activityBody: "conversation 1: rating A" }));
  assert.equal(crm.activities.length, 1);
  assert.match(crm.activities[0]!.body, /SALES REP: called/, "the rep's edit stays");
  assert.match(crm.activities[0]!.body, /rating B/, "the activity keeps what was written first");
  const upd = crm.entryNotes.filter((n) => n.author === "leadfair");
  assert.equal(upd.length, 1, "one update note per new content, not repeated");
  assert.match(upd[0]!.body, /Conversation updated[\s\S]*rating A/);
});
// @relation(US-205b, scope=range_end)

test("a note deleted in the CRM by a user: the next edit does not fail the push and the note is not written again", async () => {
  const crm = new FakeCrm();
  const ctx = { connector: crm, journal: new MemoryJournal(), mapping: base };
  const l = conv(1);
  await syncLead(ctx, req(l, { notes: [note("n1", "first")] }));
  crm.entryNotes.splice(0, 1); // the rep deleted it
  const out = await syncLead(ctx, req(l, { notes: [note("n1", "first, edited", 2)] }));
  assert.equal(out.status, "synced");
  assert.deepEqual(out.status === "synced" ? out.notes?.map((n) => n.action) : null, ["removed_in_crm"]);
  const later = await syncLead(ctx, req(l, { notes: [note("n1", "first, edited again", 3)] }));
  assert.deepEqual(later.status === "synced" ? later.notes?.map((n) => n.action) : null, ["unchanged"]);
  assert.equal(crm.entryNotes.length, 0, "the user's deletion wins");
});

test("a deal the CRM refuses does not fail the conversation", async () => {
  const crm = new FakeCrm();
  crm.faults = (op) => (op === "createDeal" ? "before" : undefined);
  const { ConnectorError } = await import("./errors.ts");
  crm.createDeal = async () => {
    throw new ConnectorError("403 MISSING_SCOPES deals", false, 403, { code: "MISSING_SCOPES" });
  };
  const ctx = { connector: crm, journal: new MemoryJournal(), mapping: withDeals };
  const l = conv(1, { intention: "Offer" });
  const out = await syncLead(
    ctx,
    req(l, { deal: { key: "p:o", input: { name: "x", fields: {}, marker: "lc-1", at: l.lead.capturedAt } } }),
  );
  assert.equal(out.status, "synced");
  assert.match(out.status === "synced" ? (out.dealError ?? "") : "", /MISSING_SCOPES/);
  assert.equal(crm.activities.length, 1);
});

test("one CRM note per entry with author and time; edit updates, delete removes, a lost create is found again", async () => {
  const crm = new FakeCrm();
  const ctx = { connector: crm, journal: new MemoryJournal(), mapping: base };
  const l = conv(1);
  await syncLead(ctx, req(l, { notes: [note("n1", "wants a quote"), note("n2", "call back Monday")] }));
  assert.deepEqual(
    crm.entryNotes.map((n) => [n.author, n.body]),
    [
      ["jonas@kessler.test", "wants a quote"],
      ["jonas@kessler.test", "call back Monday"],
    ],
  );
  // n1 edited, n2 deleted, n3 new but its create response is lost once
  let lose = true;
  crm.faults = (op) => (op === "createNote" && lose ? ((lose = false), "after") : undefined);
  await assert.rejects(
    syncLead(
      ctx,
      req(l, {
        notes: [note("n1", "wants a quote for 3 drives", 2), note("n2", "", 2, true), note("n3", "expert: Lisa")],
      }),
    ),
  );
  const out = await syncLead(
    ctx,
    req(l, {
      notes: [note("n1", "wants a quote for 3 drives", 2), note("n2", "", 2, true), note("n3", "expert: Lisa")],
    }),
  );
  assert.equal(out.status, "synced");
  assert.deepEqual(
    crm.entryNotes.map((n) => n.body).sort(),
    ["expert: Lisa", "wants a quote for 3 drives"],
    "edited, deleted, the lost create not repeated",
  );
  assert.equal(crm.entryNotes.find((n) => n.body.startsWith("wants"))!.edited, true);
  // an entry deleted before it ever reached the CRM is never written
  await syncLead(ctx, req(l, { notes: [note("n4", "typo", 2, true)] }));
  assert.equal(crm.entryNotes.length, 2);
});

// @relation(US-205b, scope=range_start)
test("guard: overwrite only what THIS conversation wrote and the CRM still holds; no provenance = conflict", () => {
  const ref = { object: "contact", id: "c1" };
  const m = { fields: { email: "max@muster.example", phone: "+49 511 2", city: "Hannover", title: "Intern" } };
  const cur = { email: "max@muster.example.typo", phone: "+49 511 999", city: "", title: "Head of Engineering" };
  const g = guardOverwrite(
    "person",
    ref,
    cur,
    m,
    ["email", "phone", "city", "title"],
    {
      byTarget: {
        email: { hash: writtenHash("max@muster.example.typo"), lead: "B" },
        phone: { hash: writtenHash("+49 511 1"), lead: "B" },
        title: { hash: writtenHash("Head of Engineering"), lead: "A" },
      },
      createdBy: "A",
    },
    "B",
  );
  assert.deepEqual([...g.overwrite], ["email"], "B wrote the email and the CRM still holds it");
  assert.deepEqual(
    g.conflicts.map((c) => c.target),
    ["phone", "title"],
    "phone changed in the CRM; title was written by conversation A",
  );
  const none = guardOverwrite(
    "person",
    ref,
    { email: "x" },
    { fields: { email: "y" } },
    ["email"],
    { byTarget: {}, createdBy: null },
    "B",
  );
  assert.deepEqual(
    none.conflicts.map((c) => c.target),
    ["email"],
    "no provenance -> conflict, never a blind overwrite",
  );
  const legacy = guardOverwrite(
    "person",
    ref,
    { email: "x" },
    { fields: { email: "y" } },
    ["email"],
    { byTarget: {}, createdBy: "B" },
    "B",
  );
  assert.deepEqual([...legacy.overwrite], ["email"], "a record this conversation created before hashes existed");
});
// @relation(US-205b, scope=range_end)

// @relation(US-205b, scope=range_start)
test("without any hint the guard still applies to the record found; a correction against a changed CRM value comes back as a conflict", async () => {
  const crm = new FakeCrm();
  const journal = new MemoryJournal();
  const ctx = { connector: crm, journal, mapping: base };
  const l = conv(1);
  const first = await syncLead(ctx, req(l));
  journal.map.delete(`${l.id}:person`); // the app forgets the person step of an edited conversation (requeueAfterEdit)
  assert.equal(first.status, "synced");
  const id = first.status === "synced" ? first.person.ref.id : "";
  crm.contacts.get(id)!.jobTitle = "CTO (edited by sales)";
  const corrected = { ...l, contact: { ...l.contact, jobTitle: "Head of R&D", city: "Berlin" } };
  const written = async () => ({
    byTarget: {
      jobTitle: { hash: writtenHash(l.contact.jobTitle), lead: l.id },
      city: { hash: writtenHash(l.contact.city), lead: l.id },
    },
    createdBy: l.id,
  });
  const out = await syncLead(
    ctx,
    req(corrected, {
      hints: { person: { object: "contact", id } },
      overwrite: { person: ["jobTitle", "city"] },
      written,
    }),
  );
  assert.equal(out.status, "synced");
  assert.deepEqual(out.status === "synced" ? out.conflicts?.map((c) => c.target) : null, ["jobTitle"]);
  assert.equal(crm.contacts.get(id)!.jobTitle, "CTO (edited by sales)", "the sales rep's value stays");
  assert.equal(crm.contacts.get(id)!.city, "Berlin", "our own value is corrected");
});
// @relation(US-205b, scope=range_end)

test("a conversation pushed before content hashes (activity without hash) does not get its legacy notes text a second time", async () => {
  const crm = new FakeCrm();
  const journal = new MemoryJournal();
  const ctx = { connector: crm, journal, mapping: base };
  const l = conv(1);
  await syncLead(ctx, req(l));
  const k = `${l.id}:activity`;
  journal.map.set(k, { ...journal.map.get(k)!, patched: [] }); // as an older version committed it
  const legacy = { ...note("legacy-1", "the old single notes text"), legacy: true };
  await syncLead(ctx, req(l, { notes: [legacy, note("n2", "a new entry")] }));
  assert.deepEqual(
    crm.entryNotes.map((n) => n.body),
    ["a new entry"],
  );
});

// @relation(US-114, scope=range_start)
test("the dry-run refuses a value map that drops answers and lists them", async () => {
  const { dryRun } = await import("./mapping.ts");
  const fc = new FakeCrm();
  const schema = await fc.describe(["contact", "company", "note"]);
  const doc = MappingDoc.parse({
    ...FAKE_TEMPLATE,
    objects: FAKE_TEMPLATE.objects.map((o) =>
      o.role === "person"
        ? {
            ...o,
            fields: [
              ...o.fields,
              {
                target: "jobTitle",
                source: "answers.timeline",
                transforms: [{ op: "map", values: { "< 3 months": "soon" } }],
              },
            ]
              .filter((f, i, a) => a.findIndex((x) => x.target === f.target) === i || f.source === "answers.timeline")
              .filter((f) => !(f.target === "jobTitle" && f.source === "contact.jobTitle")),
          }
        : o,
    ),
  });
  const questions = [
    { id: "timeline", label: "When", type: "single" as const, options: ["< 3 months", "3-12 months", "unknown"] },
  ];
  const r = dryRun(doc, schema, undefined, { questions });
  const issue = r.issues.find((i) => i.code === "values_untranslated");
  assert.equal(r.ok, false, "activation blocked");
  assert.deepEqual(issue?.values, ["3-12 months", "unknown"]);
  const withFallback = MappingDoc.parse({
    ...doc,
    objects: doc.objects.map((o) => ({
      ...o,
      fields: o.fields.map((f) =>
        f.source === "answers.timeline"
          ? { ...f, transforms: [{ op: "map", values: { "< 3 months": "soon" }, fallback: "later" }] }
          : f,
      ),
    })),
  });
  assert.ok(
    !dryRun(withFallback, schema, undefined, { questions }).issues.some((i) => i.code === "values_untranslated"),
  );
});
// @relation(US-114, scope=range_end)
