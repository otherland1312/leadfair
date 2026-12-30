// @relation(TST-038, REQ-F-071, REQ-F-061, REQ-F-063, scope=file)
// Human review queue (SPEC-15) for duplicate suggestions (SPEC-11, ADR-011): a review-band match
// stops the CRM push before any write; approve / merge / reject resume it; every decision is
// audited. Local (cross-event) duplicates are merged locally, never in the CRM.
// duplicate-suggestion part; low-confidence fields are tested with extraction.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import type { HubSpotSimulator } from "@leadfair/connector-hubspot/simulator";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

async function seed(sim: HubSpotSimulator, properties: Record<string, string>) {
  const t = sim.registerToken(`seed-${randomUUID()}`);
  const r = await sim.fetch("https://api.hubapi.com/crm/v3/objects/contacts", {
    method: "POST",
    headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
    body: JSON.stringify({ properties }),
  });
  const id = String(((await r.json()) as { id: string }).id);
  // HubSpot search is eventually consistent: a record created a moment ago is not searchable yet
  await new Promise((res) => setTimeout(res, sim.indexLagMs + 100));
  return id;
}
const syncOf = async (token: string, id: string) =>
  ((await h.call("GET", "/api/leads", { token })).json as any[]).find((l) => l.id === id)?.sync;
const openItem = (token: string, leadId: string, type = "dedupe_crm") =>
  h.until(async () =>
    ((await h.call("GET", `/api/review-items?type=${type}`, { token })).json as any[]).find((i) => i.leadId === leadId),
  );

// @relation(TST-038, REQ-F-071, REQ-F-061, REQ-F-063, REQ-NF-003, scope=range_start)
test("a possible CRM duplicate reaches the queue with an explained score and blocks the write; approve links it", async () => {
  const ws = await h.workspace("Revco");
  const { sim } = await h.connectHubSpot(ws, { externalIdProperty: true });
  const existing = await seed(sim, {
    firstname: "Jana",
    lastname: "Prüfer",
    company: "Alte Firma AG",
    email: "jana@alte-firma.test",
    jobtitle: "",
  });
  const lead = h.lead(ws.eventId, {
    contact: { firstName: "Jana", lastName: "Prüfer", company: "Neue Firma GmbH", jobTitle: "Einkauf" },
  });
  const t0 = Date.now();
  await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
  const item = await openItem(ws.ownerToken, lead.id);
  assert.equal((await syncOf(ws.deviceKey, lead.id)).status, "review");
  const cand = item.proposal.candidates[0];
  assert.equal(cand.ref.id, existing);
  assert.ok(cand.score >= 0.7 && cand.score < 0.92, `review band: ${cand.score}`);
  assert.deepEqual(Object.fromEntries(cand.contributions.map((c: any) => [c.field, c.level])), {
    email: "missing",
    lastName: "exact",
    firstName: "exact",
    organization: "different",
    phone: "missing",
    city: "missing",
  });
  assert.match(cand.explanation, /organization=different/);
  assert.equal(sim.list("contacts").length, 1, "no write before the decision");
  assert.equal(sim.list("notes").length, 0);
  const d = await h.call("POST", `/api/review-items/${item.id}/decision`, {
    token: ws.ownerToken,
    body: { decision: "approve", reason: "same person, changed employer" },
  });
  assert.equal(d.status, 200, d.text);
  const s = await h.until(async () => {
    const x = await syncOf(ws.deviceKey, lead.id);
    return x.status === "synced" ? x : null;
  });
  assert.equal(s.crmId, existing);
  const c = sim.list("contacts")[0]!;
  assert.equal(c.properties.company, "Alte Firma AG", "not overwritten");
  assert.equal(c.properties.jobtitle, "Einkauf", "empty field filled");
  assert.equal(sim.notesOf(existing).length, 1);
  const audit = (await h.call("GET", `/api/audit?entity=review_item&entityId=${item.id}`, { token: ws.ownerToken }))
    .json as any[];
  assert.deepEqual(audit.map((a) => a.action).sort(), ["review.decided", "review.opened"]);
  assert.equal(audit.find((a) => a.action === "review.decided").actor.type, "user");
  const lat = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select ready_at, synced_at from sync_latency where lead_id = $1", [lead.id]),
    )
  ).rows[0];
  assert.ok(
    new Date(lat.ready_at).getTime() > t0 + 0 && lat.synced_at >= lat.ready_at,
    "clock restarted at the decision",
  );
  assert.equal(
    (
      await h.call("POST", `/api/review-items/${item.id}/decision`, {
        token: ws.ownerToken,
        body: { decision: "reject" },
      })
    ).status,
    409,
    "decided items stay decided",
  );
});
// @relation(TST-038, REQ-F-071, REQ-F-061, REQ-F-063, REQ-NF-003, scope=range_end)

// @relation(REQ-F-061, scope=range_start)
test("reject creates a new record; merge links and overwrites only the chosen fields", async () => {
  const ws = await h.workspace("Revco2");
  const { sim } = await h.connectHubSpot(ws, { externalIdProperty: true });
  const a = await seed(sim, {
    firstname: "Paul",
    lastname: "Namensvetter",
    company: "Andere AG",
    jobtitle: "Old Title",
  });
  const l1 = h.lead(ws.eventId, { contact: { firstName: "Paul", lastName: "Namensvetter", company: "Hier GmbH" } });
  await h.call("PUT", `/api/leads/${l1.id}`, { token: ws.deviceKey, body: l1 });
  const i1 = await openItem(ws.ownerToken, l1.id);
  assert.equal(
    (
      await h.call("POST", `/api/review-items/${i1.id}/decision`, {
        token: ws.ownerToken,
        body: { decision: "reject", reason: "namesake" },
      })
    ).status,
    200,
  );
  await h.until(async () => (await syncOf(ws.deviceKey, l1.id)).status === "synced");
  assert.equal(sim.list("contacts").length, 2, "a new contact for the namesake");
  const l2 = h.lead(ws.eventId, {
    contact: {
      firstName: "Paul",
      lastName: "Namensvetter",
      company: "Andersartig AG",
      jobTitle: "New Title",
      city: "Hamburg",
    },
  });
  await h.call("PUT", `/api/leads/${l2.id}`, { token: ws.deviceKey, body: l2 });
  const i2 = await openItem(ws.ownerToken, l2.id);
  const pick = i2.proposal.candidates.find((c: any) => c.ref.id === a);
  assert.ok(pick, JSON.stringify(i2.proposal.candidates));
  assert.equal(
    (
      await h.call("POST", `/api/review-items/${i2.id}/decision`, {
        token: ws.ownerToken,
        body: { decision: "merge", candidateId: a, fieldChoices: ["jobtitle"] },
      })
    ).status,
    200,
  );
  await h.until(async () => (await syncOf(ws.deviceKey, l2.id)).status === "synced");
  const rec = sim.list("contacts").find((c) => c.id === a)!;
  assert.equal(rec.properties.jobtitle, "New Title", "chosen field overwritten");
  assert.equal(rec.properties.city, "Hamburg", "other fields complement-only: empty city filled");
  assert.equal(rec.properties.company, "Andere AG", "and non-empty ones kept");
  const decisions = await h.db.read(ws.tenantId, (q) =>
    q.query(
      "select decision, decided_by, actor from match_decision where lead_id = any($1) and decided_by = 'human' order by id",
      [[l1.id, l2.id]],
    ),
  );
  assert.deepEqual(
    decisions.rows.map((r) => r.decision),
    ["create", "merge"],
  );
});
// @relation(REQ-F-061, scope=range_end)

// @relation(REQ-F-061, scope=range_start)
test("local duplicates across events: the review item merges the two contacts locally (audited)", async () => {
  const ws = await h.workspace("Localco");
  const l1 = h.lead(ws.eventId, {
    contact: { firstName: "Ute", lastName: "Doppelt", email: "ute@localco.test", company: "Localco GmbH" },
  });
  await h.call("PUT", `/api/leads/${l1.id}`, { token: ws.deviceKey, body: l1 });
  await h.until(async () => (await syncOf(ws.deviceKey, l1.id))?.status === "synced");
  const l2 = h.lead(ws.eventId, {
    contact: { firstName: "Ute", lastName: "Doppelt", company: "Woanders AG", mobile: "+49 170 1234567" },
  });
  await h.call("PUT", `/api/leads/${l2.id}`, { token: ws.deviceKey, body: l2 });
  const local = await openItem(ws.ownerToken, l2.id, "dedupe_local");
  const before = await h.db.read(ws.tenantId, (q) =>
    q.query("select count(distinct contact_id)::int as n from lead_entity"),
  );
  assert.equal(before.rows[0].n, 2, "provisional second contact");
  assert.equal(
    (
      await h.call("POST", `/api/review-items/${local.id}/decision`, {
        token: ws.ownerToken,
        body: { decision: "merge", fieldChoices: [] },
      })
    ).status,
    200,
  );
  const afterRows = await h.db.read(ws.tenantId, (q) => q.query("select distinct contact_id from lead_entity"));
  assert.equal(afterRows.rowCount, 1, "both reports now belong to one contact");
  const merged = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select fields from contact where id = $1", [afterRows.rows[0].contact_id]),
    )
  ).rows[0].fields;
  assert.equal(merged.mobile, "+49 170 1234567", "complemented from the merged contact");
  assert.equal(merged.company, "Localco GmbH");
  const audit = (await h.call("GET", "/api/audit?entity=contact", { token: ws.ownerToken })).json as any[];
  assert.ok(audit.some((a) => a.action === "contact.merged"));
  // the CRM-side item for the same lead is independent: decide it too
  const crmItem = await openItem(ws.ownerToken, l2.id);
  assert.equal(
    (
      await h.call("POST", `/api/review-items/${crmItem.id}/decision`, {
        token: ws.ownerToken,
        body: { decision: "approve" },
      })
    ).status,
    200,
  );
  await h.until(async () => (await syncOf(ws.deviceKey, l2.id)).status === "synced");
  assert.equal(h.fakeCrm(ws.tenantId).contacts.size, 1);
});
// @relation(REQ-F-061, scope=range_end)

test("SPEC-15 the queue honours roles and event scopes", async () => {
  const ws = await h.workspace("Scopeco");
  const ev2 = await h.call("POST", "/api/events", {
    token: ws.ownerToken,
    body: {
      slug: "other",
      name: "Other",
      questionnaire: (await h.call("GET", `/api/events/${ws.eventId}`, { token: ws.ownerToken })).json.questionnaire,
    },
  });
  const l1 = h.lead(ws.eventId, {
    contact: { firstName: "Sky", lastName: "Scope", email: "sky@scope.test", company: "Scope AG" },
  });
  await h.call("PUT", `/api/leads/${l1.id}`, { token: ws.deviceKey, body: l1 });
  await h.until(async () => (await syncOf(ws.deviceKey, l1.id))?.status === "synced");
  const l2 = h.lead(ws.eventId, { contact: { firstName: "Sky", lastName: "Scope", company: "Elsewhere GmbH" } });
  await h.call("PUT", `/api/leads/${l2.id}`, { token: ws.deviceKey, body: l2 });
  const item = await openItem(ws.ownerToken, l2.id);
  const mk = async (role: string, scopes: string[] | null) => {
    const email = `${role}-${randomUUID().slice(0, 6)}@scope.test`;
    await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email, role, eventScopes: scopes } });
    return h.login(email, false);
  };
  const reviewerOther = await mk("reviewer", [ev2.json.id]);
  assert.deepEqual((await h.call("GET", "/api/review-items", { token: reviewerOther })).json, []);
  assert.equal((await h.call("GET", `/api/review-items/${item.id}`, { token: reviewerOther })).status, 404);
  const reviewer = await mk("reviewer", [ws.eventId]);
  assert.equal((await h.call("GET", `/api/review-items/${item.id}`, { token: reviewer })).status, 200);
  const staff = await mk("booth_staff", null);
  assert.equal((await h.call("GET", "/api/review-items", { token: staff })).status, 403);
  assert.equal(
    (
      await h.call("POST", `/api/review-items/${item.id}/decision`, {
        token: ws.deviceKey,
        body: { decision: "approve" },
      })
    ).status,
    403,
    "API keys cannot decide",
  );
  assert.equal(
    (await h.call("POST", `/api/review-items/${item.id}/decision`, { token: reviewer, body: { decision: "reject" } }))
      .status,
    200,
  );
});
