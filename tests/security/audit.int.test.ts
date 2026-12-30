// @relation(REQ-NF-050, scope=file)
// SPEC-16 / on Postgres: every command writes audit in the same transaction, the
// chain verifies through the API, the runtime role cannot alter it, and owner-level tampering
// (trigger disabled) is detected by the verifier.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { verifyTenantChain } from "@leadfair/db";
import { harness, type Harness } from "../helpers/harness.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h.stop());

// @relation(TST-075, REQ-NF-050, scope=range_start)
test("each command writes audit in its transaction; a failed command writes none", async () => {
  const w = await h.workspace("Audit");
  const lead = h.lead(w.eventId);
  await h.call("PUT", `/api/leads/${lead.id}`, { token: w.deviceKey, body: lead });
  await h.until(async () =>
    ((await h.call("GET", "/api/audit", { token: w.ownerToken })).json as any[]).some(
      (a) => a.action === "lead.synced",
    ),
  );
  await h.call("POST", "/api/members", { token: w.ownerToken, body: { email: "s@audit.test", role: "booth_staff" } });
  await h.call("GET", "/api/leads.csv", { token: w.ownerToken });
  const actions = ((await h.call("GET", "/api/audit", { token: w.ownerToken })).json as any[]).map((a) => a.action);
  for (const a of [
    "tenant.created",
    "member.upserted",
    "event.created",
    "apikey.created",
    "lead.captured",
    "lead.synced",
    "lead.exported",
  ])
    assert.ok(actions.includes(a), `missing audit ${a}`);
  const n = actions.length;
  const bad = await h.call("PUT", `/api/leads/${lead.id}`, {
    token: w.deviceKey,
    body: { ...lead, eventId: "00000000-0000-4000-8000-000000000000" },
  });
  assert.equal(bad.status, 400);
  assert.equal(
    ((await h.call("GET", "/api/audit", { token: w.ownerToken })).json as any[]).length,
    n,
    "rolled back command left no audit entry",
  );
  const audit = (await h.call("GET", "/api/audit", { token: w.ownerToken })).json as any[];
  const captured = audit.find((a) => a.action === "lead.captured");
  assert.equal(captured.actor.type, "apikey");
  assert.ok(captured.requestId, "request id recorded");
  assert.ok(!JSON.stringify(audit).includes("max@muster.de"), "audit diff carries no contact values (PII-minimised)");
  const v = await h.call("GET", "/api/audit/verify", { token: w.ownerToken });
  assert.deepEqual([v.json.ok, v.json.count], [true, n]);
});
// @relation(TST-075, REQ-NF-050, scope=range_end)

// @relation(TST-075, REQ-NF-050, scope=range_start)
test("concurrent commands of one tenant keep a single unforked chain", async () => {
  const w = await h.workspace("Concurrent");
  await Promise.all(
    Array.from({ length: 20 }, () => {
      const l = h.lead(w.eventId, { completedAt: undefined });
      return h.call("PUT", `/api/leads/${l.id}`, { token: w.deviceKey, body: l });
    }),
  );
  const v = await h.call("GET", "/api/audit/verify", { token: w.ownerToken });
  assert.equal(v.json.ok, true, JSON.stringify(v.json));
});
// @relation(TST-075, REQ-NF-050, scope=range_end)

// @relation(TST-075, REQ-NF-050, scope=range_start)
test("tampering in the database is detected by the verifier", async () => {
  const w = await h.workspace("Tamper");
  for (let i = 0; i < 3; i++) {
    const l = h.lead(w.eventId, { completedAt: undefined });
    await h.call("PUT", `/api/leads/${l.id}`, { token: w.deviceKey, body: l });
  }
  const ok = await h.call("GET", "/api/audit/verify", { token: w.ownerToken });
  assert.equal(ok.json.ok, true);
  // The app role has no UPDATE right; the owner is stopped by the append-only trigger.
  await assert.rejects(
    h.db.command({ tenantId: w.tenantId, actor: { type: "system", id: "t" } }, (tx) =>
      tx.q("update audit_log set action = 'x' where seq = 2"),
    ),
    /permission denied/,
  );
  const asOwner = async (sql: string) => {
    const c = await h.owner.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [w.tenantId]);
      await c.query(sql);
      await c.query("commit");
    } catch (e) {
      await c.query("rollback");
      throw e;
    } finally {
      c.release();
    }
  };
  await assert.rejects(asOwner("update audit_log set action = 'x' where seq = 2"), /append-only/);
  // A privileged attacker disables the trigger and rewrites history.
  await asOwner(
    'alter table audit_log disable trigger audit_log_append_only; update audit_log set diff = \'{"fields":["forged"]}\' where seq = 4; alter table audit_log enable trigger audit_log_append_only',
  );
  const broken = await h.call("GET", "/api/audit/verify", { token: w.ownerToken });
  assert.deepEqual([broken.json.ok, broken.json.brokenAt], [false, 4]);
  // Deleting the last entry is detected via the head.
  await asOwner(
    "alter table audit_log disable trigger audit_log_append_only; delete from audit_log where seq = (select max(seq) from audit_log); alter table audit_log enable trigger audit_log_append_only",
  );
  const r = await h.db.read(w.tenantId, (q) => verifyTenantChain(q, w.tenantId));
  assert.equal(r.ok, false);
});
// @relation(TST-075, REQ-NF-050, scope=range_end)
