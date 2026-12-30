// @relation(REQ-F-061, REQ-F-062, REQ-F-063, scope=file)
// Edge cases of matching and journal fencing in the SDK:
// Legal form / name-only org links; shared phone and role mailboxes; journal fencing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MappingDoc } from "@leadfair/domain";
import { ConnectorError } from "./errors.ts";
import { band, scoreOrg, scorePerson } from "./er.ts";
import { FAKE_TEMPLATE, FakeCrm } from "./fake.ts";
import { MemoryJournal, syncLead } from "./sync.ts";
import { canonicalLead } from "./testing/contract.ts";

// @relation(REQ-F-061, scope=range_start)
test("different legal forms are different entities; a bare name is no auto-link anchor", () => {
  assert.notEqual(band(scoreOrg({ name: "Müller GmbH" }, { name: "Müller AG" })), "auto");
  assert.notEqual(band(scoreOrg({ name: "Schmidt GmbH" }, { name: "Schmidt GmbH" })), "auto", "name alone: review");
  assert.equal(
    band(scoreOrg({ name: "Schmidt GmbH", city: "Hannover" }, { name: "Schmidt GmbH", city: "Hannover" })),
    "auto",
    "name + city",
  );
  assert.equal(
    band(scoreOrg({ name: "Schmidt GmbH", domain: "schmidt.example" }, { name: "Schmidt", domain: "schmidt.example" })),
    "auto",
    "domain",
  );
  const p = scorePerson(
    { firstName: "Eva", lastName: "Kurz", company: "Müller GmbH" },
    { firstName: "Eva", lastName: "Kurz", company: "Müller AG" },
  );
  assert.notEqual(band(p), "auto", "person at a company with another legal form");
});
// @relation(REQ-F-061, scope=range_end)

// @relation(REQ-F-061, scope=range_start)
test("a shared switchboard phone or a role mailbox never auto-links a different person", () => {
  const p = scorePerson(
    {
      firstName: "Anna",
      lastName: "Schmidt",
      company: "Acme GmbH",
      phone: "0511 123450",
      email: "anna.schmidt@acme.example",
    },
    { lastName: "Weber", company: "Acme GmbH", phone: "+49511123450", email: "info@acme.example" },
  );
  assert.notEqual(band(p), "auto");
  const q = scorePerson(
    { firstName: "Anna", lastName: "Schmidt", email: "info@acme.example" },
    { firstName: "Bernd", lastName: "Weber", email: "info@acme.example", company: "Acme" },
  );
  assert.notEqual(band(q), "auto");
  assert.ok(!q.anchor, "role mailbox is no anchor");
  const same = scorePerson(
    { firstName: "Anna", lastName: "Schmidt", phone: "0511 123450" },
    { firstName: "Anna", lastName: "Schmidt", phone: "+49511123450" },
  );
  assert.equal(band(same), "auto", "same name + same phone still links");
});
// @relation(REQ-F-061, scope=range_end)

// @relation(REQ-F-062, scope=range_start)
test("journal steps are fenced: a live begun step of another owner blocks; an expired one is taken over; a stale owner cannot commit", async () => {
  let now = 1_000_000;
  const j = new MemoryJournal({ now: () => now, leaseMs: 5_000 });
  const a = j.as("worker-a");
  const b = j.as("worker-b");
  await a.begin("k:person");
  await assert.rejects(
    b.begin("k:person"),
    (e: unknown) => e instanceof ConnectorError && e.retryable && (e.deferMs ?? 0) > 0,
  );
  now += 6_000;
  await b.begin("k:person");
  await assert.rejects(
    a.commit("k:person", { ref: { object: "contact", id: "1" }, action: "created" }),
    /another worker/,
  );
  await b.commit("k:person", { ref: { object: "contact", id: "1" }, action: "created" });
  assert.equal((await j.get("k:person"))?.state, "committed");
});
// @relation(REQ-F-062, scope=range_end)

// @relation(REQ-F-062, scope=range_start)
test("two workers on one lead (expired lease): exactly one contact and one note", async () => {
  const crm = new FakeCrm();
  const mapping = MappingDoc.parse(FAKE_TEMPLATE);
  const l = canonicalLead("f0f0f0f0", "2026-11-27T10:00:00.000Z", 1);
  const j = new MemoryJournal();
  const results = await Promise.allSettled([
    syncLead({ connector: crm, journal: j.as("a"), mapping }, { key: l.id, lead: l }),
    syncLead({ connector: crm, journal: j.as("b"), mapping }, { key: l.id, lead: l }),
  ]);
  for (const r of results)
    if (r.status === "rejected") assert.ok(r.reason instanceof ConnectorError && r.reason.retryable, String(r.reason));
  const again = await syncLead({ connector: crm, journal: j.as("c"), mapping }, { key: l.id, lead: l });
  assert.equal(again.status, "synced");
  assert.deepEqual([crm.contacts.size, crm.companies.size, crm.notes.length], [1, 1, 1]);
});
// @relation(REQ-F-062, scope=range_end)
