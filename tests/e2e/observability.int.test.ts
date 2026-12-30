// @relation(REQ-NF-070, scope=file)
// / ADR-016 baseline: one trace id per report from capture through the job to the CRM
// write, and structured JSON logs with request id + tenant id and no contact data.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, logLines, type Harness } from "../helpers/harness.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h.stop());

// @relation(TST-085, REQ-NF-070, scope=range_start)
test("a report keeps one trace id from capture to CRM write (incoming traceparent honoured)", async () => {
  const w = await h.workspace("Trace");
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const lead = h.lead(w.eventId);
  const r = await h.call("PUT", `/api/leads/${lead.id}`, {
    token: w.deviceKey,
    body: lead,
    headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01`, "x-request-id": "req-observability-1" },
  });
  assert.equal(r.headers.get("x-request-id"), "req-observability-1");
  await h.until(
    async () =>
      ((await h.call("GET", "/api/leads", { token: w.deviceKey })).json as any[])[0]?.sync.status === "synced",
  );
  const listed = ((await h.call("GET", "/api/leads", { token: w.deviceKey })).json as any[])[0];
  assert.equal(listed.traceId, traceId, "trace id visible per report in the API (support view later)");
  const steps = (await h.call("GET", `/api/leads/${lead.id}/log`, { token: w.deviceKey })).json as any[];
  assert.ok(steps.length >= 1 && steps.every((s) => s.traceId === traceId), "every sync step carries the trace id");
  const jobLog = logLines.map((l) => JSON.parse(l)).find((l) => l.msg === "crm push ok" && l.leadId === lead.id);
  assert.equal(jobLog?.traceId, traceId, "worker log line carries the trace id");
  assert.equal(jobLog?.tenantId, w.tenantId);
});
// @relation(TST-085, REQ-NF-070, scope=range_end)

test("ADR-016 access log: JSON with request id, tenant id, route, status; no PII", async () => {
  const w = await h.workspace("Logs");
  logLines.length = 0;
  const lead = h.lead(w.eventId, {
    contact: { firstName: "Paula", lastName: "Privat", email: "paula.privat@pii.test", company: "Geheim AG" },
  });
  await h.call("PUT", `/api/leads/${lead.id}`, { token: w.deviceKey, body: lead });
  await h.until(() => logLines.some((l) => l.includes("crm push ok")));
  const access = logLines.map((l) => JSON.parse(l)).find((l) => l.msg === "request" && l.route === "/api/leads/:id");
  assert.ok(access, "access log line for the PUT");
  assert.equal(access.tenantId, w.tenantId);
  assert.match(access.requestId, /^[\w-]{8,64}$/);
  assert.match(access.traceId, /^[0-9a-f]{32}$/);
  assert.equal(access.status, 200);
  const all = logLines.join("\n");
  for (const pii of ["Paula", "Privat", "paula.privat@pii.test", "Geheim"])
    assert.ok(!all.includes(pii), `PII in logs: ${pii}`);
});
