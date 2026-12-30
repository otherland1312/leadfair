// @relation(TST-076, REQ-NF-050, scope=file)
// Audit log query p95 <= 2 s over 1 M entries, through the API.
// Rows are bulk-generated for one dedicated tenant (their hashes are not a valid chain; the chain
// itself has a test case of its own). AUDIT_LOAD_ROWS lowers the volume for quick local runs.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";

const ROWS = Number(process.env.AUDIT_LOAD_ROWS ?? 1_000_000);
let h: Harness;
let w: Awaited<ReturnType<Harness["workspace"]>>;
before(async () => {
  h = await harness({ worker: false });
  w = await h.workspace("AuditLoad");
  // fixture bulk load: lift the runtime role's 5 s statement_timeout for this transaction only
  await h.db.command({ tenantId: w.tenantId, actor: { type: "system", id: "load" } }, async (tx) => {
    await tx.q("select set_config('statement_timeout', '0', true)");
    return tx.q(
      `insert into audit_log (tenant_id, seq, ts, actor, action, entity, entity_id, diff, prev_hash, hash)
       select $1, 1000 + g, now() - make_interval(secs => $2 - g), '{"type":"system","id":"load"}', 'lead.updated', 'lead',
              'lead-' || (g % 50000), jsonb_build_object('fields', jsonb_build_array('contact'), 'n', g), md5(g::text), md5((g + 1)::text)
       from generate_series(1, $2) g`,
      [w.tenantId, ROWS],
    );
  });
  await h.owner.query("analyze audit_log");
});
after(() => h.stop());

// @relation(TST-076, REQ-NF-050, scope=range_start)
test(`audit query p95 <= 2 s over ${ROWS.toLocaleString("en")} entries`, async () => {
  const ms: number[] = [];
  for (let i = 0; i < 40; i++) {
    const path = i % 2 ? `/api/audit?entity=lead&entityId=lead-${(i * 997) % 50000}&limit=200` : "/api/audit?limit=200";
    const t0 = performance.now();
    const r = await h.call("GET", path, { token: w.ownerToken });
    ms.push(performance.now() - t0);
    assert.equal(r.status, 200);
    assert.ok((r.json as any[]).length > 0);
  }
  ms.sort((a, b) => a - b);
  const p95 = ms[Math.ceil(ms.length * 0.95) - 1]!;
  console.log(`audit query over ${ROWS} rows: p50 ${ms[19]!.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`);
  assert.ok(p95 <= 2000, `p95 ${p95} ms`);
});
// @relation(TST-076, REQ-NF-050, scope=range_end)
