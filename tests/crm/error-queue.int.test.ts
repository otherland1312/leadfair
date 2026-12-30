// @relation(REQ-F-064, TST-034, scope=file)
// Sync error queue: a CRM validation error shows up for the CRM admin within
// 60 s with the CRM's error text and per-field detail; edit-and-retry and retry-all work.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

const errorsOf = async (token: string) => (await h.call("GET", "/api/sync-errors", { token })).json as any[];

// @relation(TST-034, REQ-F-064, scope=range_start)
test("a Salesforce validation error is in the queue within 60 s with the CRM text; edit and retry syncs it", async () => {
  const ws = await h.workspace("Errco");
  const { sim } = await h.connectSalesforce(ws);
  const lead = h.lead(ws.eventId, {
    contact: { firstName: "Eva", lastName: "Fehler", email: "eva(at)errco.test", company: "Errco GmbH" },
  });
  const t0 = Date.now();
  await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
  const item = await h.until(async () => (await errorsOf(ws.ownerToken)).find((e) => e.leadId === lead.id));
  assert.ok(Date.now() - t0 <= 60_000, "visible within 60 s");
  assert.match(
    item.reason,
    /INVALID_EMAIL_ADDRESS: Email: invalid email address: eva\(at\)errco\.test/,
    "the CRM's own error text",
  );
  assert.equal(item.code, "INVALID_EMAIL_ADDRESS");
  assert.deepEqual(item.detail.details[0].fields, ["Email"]);
  assert.equal(item.detail.retryable, false);
  assert.equal(item.attempts, 6, "not retryable: terminal at once");
  assert.equal(item.contact.lastName, "Fehler");
  assert.ok(item.log.length >= 1);
  assert.equal(
    (await h.call("GET", "/api/sync-errors", { token: ws.deviceKey })).status,
    403,
    "device keys do not see the queue",
  );
  const r = await h.call("POST", `/api/sync-errors/${lead.id}/retry`, {
    token: ws.ownerToken,
    body: { contact: { email: "eva@errco.test" } },
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.edited, ["email"]);
  await h.until(
    async () =>
      ((await h.call("GET", "/api/leads", { token: ws.deviceKey })).json as any[]).find((l) => l.id === lead.id)?.sync
        .status === "synced",
  );
  assert.equal(sim.list("Lead")[0]!.Email, "eva@errco.test");
  assert.equal((await errorsOf(ws.ownerToken)).length, 0);
  const audit = (await h.call("GET", `/api/audit?entity=lead&entityId=${lead.id}`, { token: ws.ownerToken }))
    .json as any[];
  assert.ok(
    audit.some(
      (a) => a.action === "lead.edited" && a.diff.via === "sync-error-queue" && a.diff.fields.includes("email"),
    ),
  );
  assert.equal(
    (await h.call("POST", `/api/sync-errors/${lead.id}/retry`, { token: ws.ownerToken, body: {} })).status,
    409,
    "only leads in the queue",
  );
});
// @relation(TST-034, REQ-F-064, scope=range_end)

// @relation(REQ-F-064, scope=range_start)
test("fix in the CRM, then retry all: a restricted picklist without our value blocks every push until the admin adds it", async () => {
  const ws = await h.workspace("Pickco");
  const { sim } = await h.connectSalesforce(ws);
  const ls = sim.schema.Lead!.fields.find((f) => f.name === "LeadSource")!;
  ls.restricted = true;
  ls.picklist = ["Web", "Other"];
  const leads = ["Anna Albers", "Bernd Brandt", "Carla Claasen"].map((n, i) =>
    h.lead(ws.eventId, {
      contact: {
        firstName: n.split(" ")[0],
        lastName: n.split(" ")[1],
        email: `p${i}@pickco.test`,
        company: "Pickco AG",
      },
    }),
  );
  for (const l of leads) await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
  const errs = await h.until(async () => {
    const e = await errorsOf(ws.ownerToken);
    return e.length === 3 ? e : null;
  });
  assert.ok(errs!.every((e) => e.code === "INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST"));
  ls.picklist.push("Trade Show");
  const r = await h.call("POST", "/api/sync-errors/retry-all", { token: ws.ownerToken, body: {} });
  assert.equal(r.status, 202);
  assert.equal(r.json.queued, 3);
  await h.until(async () =>
    ((await h.call("GET", "/api/leads", { token: ws.deviceKey })).json as any[]).every(
      (l) => l.sync.status === "synced",
    ),
  );
  assert.equal(sim.list("Lead").length, 3);
  assert.ok(
    sim.log.some((x) => x.method === "POST" && x.path.endsWith("/composite/sobjects")),
    "retried as one sObject Collections insert (never an upsert)",
  );
});
// @relation(REQ-F-064, scope=range_end)

// @relation(REQ-F-064, scope=range_start)
test("transient errors retry with backoff; rate limits reschedule without using attempts and are excluded from latency", async () => {
  const ws = await h.workspace("Limitco");
  const { sim } = await h.connectHubSpot(ws, { externalIdProperty: true });
  sim.failNext(429, { retryAfterSec: 2, times: 3 });
  const lead = h.lead(ws.eventId, {
    contact: { firstName: "Lim", lastName: "It", email: "lim@limitco.test", company: "Limitco" },
  });
  await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
  await h.until(
    async () =>
      ((await h.call("GET", "/api/leads", { token: ws.deviceKey })).json as any[]).find((l) => l.id === lead.id)?.sync
        .status === "synced",
    30_000,
  );
  const lat = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select rate_limited_ms, attempts from sync_latency where lead_id = $1", [lead.id]),
    )
  ).rows[0];
  assert.ok(lat.rate_limited_ms >= 2000, `rate-limited time logged: ${lat.rate_limited_ms}`);
  const log = (await h.call("GET", `/api/leads/${lead.id}/log`, { token: ws.ownerToken })).json as any[];
  assert.ok(
    log.some((x) => /CRM rate limit/.test(x.msg)),
    JSON.stringify(log),
  );
  assert.ok(!log.some((x) => x.outcome === "error"), "a rate limit is not an error");
});
// @relation(REQ-F-064, scope=range_end)
