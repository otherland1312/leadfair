// The basic capture flow through the HTTP API on Postgres + RLS + graphile-worker,
// tenant-scoped.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";

let h: Harness;
let ws: Awaited<ReturnType<Harness["workspace"]>>;
const PNG = "data:image/png;base64,iVBORw0KGgo=";

before(async () => {
  h = await harness();
  ws = await h.workspace("Flow");
});
after(() => h.stop());

const put = (lead: Record<string, unknown>, token = ws.deviceKey) =>
  h.call("PUT", `/api/leads/${lead.id}`, { token, body: lead });
const syncOf = async (id: string) =>
  ((await h.call("GET", "/api/leads", { token: ws.deviceKey })).json as any[]).find((l) => l.id === id)?.sync;

// @relation(REQ-F-026, REQ-F-060, scope=range_start)
test("manual lead completes and lands in the CRM with a note", async () => {
  const lead = h.lead(ws.eventId);
  const r = await put(lead);
  assert.equal(r.status, 200, r.text);
  const crm = h.fakeCrm(ws.tenantId);
  await h.until(async () => (await syncOf(lead.id))?.status === "synced");
  assert.equal(crm.contacts.size, 1);
  assert.match(crm.notes[0]!.body, /Lead score: 90\/100/);
  // the CRM sees the derived permission: a booth tick waits for the DOI click
  assert.match(crm.notes[0]!.body, /Marketing email consent: not yet/);
});
// @relation(REQ-F-026, REQ-F-060, scope=range_end)

// @relation(REQ-F-012, scope=range_start)
test("completion with missing required answers is rejected", async () => {
  const r = await put({ ...h.lead(ws.eventId), answers: { interest: ["Drives"] } });
  assert.equal(r.status, 422);
  assert.deepEqual(r.json.missing, ["followup"]);
});
// @relation(REQ-F-012, scope=range_end)

// @relation(REQ-F-062, scope=range_start)
test("re-sending the same lead (client retry) never duplicates", async () => {
  const w = await h.workspace("Idem");
  const lead = h.lead(w.eventId);
  await put(lead, w.deviceKey);
  await put(lead, w.deviceKey);
  await h.until(
    async () =>
      ((await h.call("GET", "/api/leads", { token: w.deviceKey })).json as any[])[0]?.sync.status === "synced",
  );
  const again = await put(lead, w.deviceKey);
  assert.match(again.json.note, /already synced/);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.fakeCrm(w.tenantId).contacts.size, 1);
  assert.equal(h.fakeCrm(w.tenantId).notes.length, 1);
  const audit = (await h.call("GET", `/api/audit?entity=lead&entityId=${lead.id}`, { token: w.ownerToken }))
    .json as any[];
  assert.deepEqual(
    audit.map((a) => a.action).sort(),
    ["lead.captured", "lead.synced"],
    "identical PUTs write no extra audit entries",
  );
});
// @relation(REQ-F-062, scope=range_end)

// @relation(REQ-F-035, scope=range_start)
test("offline card scan: image-only lead is extracted on sync, then pushed", async () => {
  const w = await h.workspace("Card");
  const lead = h.lead(w.eventId, { source: "card", contact: {}, cardImage: PNG });
  assert.equal((await put(lead, w.deviceKey)).status, 200);
  const crm = h.fakeCrm(w.tenantId);
  await h.until(() => crm.contacts.size === 1);
  assert.equal([...crm.contacts.values()][0]!.lastName, "Mustermann");
  // the card image stays after the push (the office shows it; retention removes it), the OCR text goes;
  await h.until(
    async () =>
      (await h.db.read(w.tenantId, (q) => q.query("select status from lead where id = $1", [lead.id]))).rows[0]
        .status === "synced",
  );
  // from the push on, sealed with the tenant key (no plaintext copy left)
  const row = (
    await h.db.read(w.tenantId, (q) =>
      q.query("select card_image, card_image_sealed, ocr_text from lead where id = $1", [lead.id]),
    )
  ).rows[0];
  assert.equal(row.card_image, null);
  assert.ok(
    row.card_image_sealed && !Buffer.from(row.card_image_sealed).toString("latin1").includes("iVBOR"),
    "sealed, not plaintext",
  );
  assert.equal(row.ocr_text, null);
  const log = (await h.call("GET", `/api/leads/${lead.id}/log`, { token: w.deviceKey })).json as any[];
  assert.match(log[0].msg, /backfill extraction via mock/);
});
// @relation(REQ-F-035, scope=range_end)

// @relation(REQ-F-064, US-337, scope=range_start)
// A transient 5xx is an outage signal: retried quietly, never a red row
test("transient CRM errors are retried quietly with backoff, outside the error queue", async () => {
  const w = await h.workspace("Retry");
  const crm = h.fakeCrm(w.tenantId);
  crm.failNext = 1;
  const lead = h.lead(w.eventId);
  await put(lead, w.deviceKey);
  await h.until(
    async () => (await h.call("GET", "/api/leads", { token: w.deviceKey })).json[0]?.sync.status === "synced",
    20_000,
  );
  const log = (await h.call("GET", `/api/leads/${lead.id}/log`, { token: w.ownerToken })).json as any[];
  assert.ok(
    log.some((x) => /not reachable .*retrying/.test(x.msg)),
    JSON.stringify(log),
  );
  assert.ok(!log.some((x) => x.outcome === "error"), "no error row");
  assert.equal(crm.contacts.size, 1);
});
// @relation(REQ-F-064, US-337, scope=range_end)

// @relation(REQ-F-064, scope=range_start)
test("non-retryable error is terminal; manual retry after fixing works", async () => {
  const w = await h.workspace("Terminal");
  const lead = h.lead(w.eventId, { contact: { firstName: "No", lastName: "Email" } });
  await put(lead, w.deviceKey);
  const err = await h.until(async () => {
    const x = (await h.call("GET", "/api/leads", { token: w.ownerToken })).json[0]?.sync;
    return x?.status === "error" ? x : null;
  });
  assert.match(err.reason, /need email/);
  assert.equal(err.attempts, 6, "not retryable -> attempts exhausted");
  const r = await h.call("POST", `/api/leads/${lead.id}/retry`, { token: w.ownerToken });
  assert.equal(r.status, 200);
  assert.equal(r.json.sync.status, "pending");
});
// @relation(REQ-F-064, scope=range_end)

// @relation(REQ-F-066, scope=range_start)
test("CSV export contains the lead", async () => {
  const r = await h.call("GET", "/api/leads.csv", { token: ws.deviceKey });
  assert.equal(r.status, 200);
  assert.match(r.text.split("\n")[1]!, /"Muster"/);
});
// @relation(REQ-F-066, scope=range_end)

// @relation(REQ-F-066, scope=range_start)
test("CSV export neutralises formula injection", async () => {
  const w = await h.workspace("Csv");
  await put(
    h.lead(w.eventId, { contact: { firstName: "=HYPERLINK(1)", lastName: "X", email: "x@y.de" } }),
    w.deviceKey,
  );
  const r = await h.call("GET", "/api/leads.csv", { token: w.deviceKey });
  assert.match(r.text, /"'=HYPERLINK\(1\)"/);
});
// @relation(REQ-F-066, scope=range_end)

test("capture app boot: /api/config returns the event and the capture label", async () => {
  const r = await h.call("GET", "/api/config", { token: ws.deviceKey });
  assert.equal(r.status, 200);
  assert.equal(r.json.event.id, ws.eventId);
  assert.equal(r.json.event.questionnaire.questions.length, 6);
  assert.equal(r.json.capturedBy, "device");
});
