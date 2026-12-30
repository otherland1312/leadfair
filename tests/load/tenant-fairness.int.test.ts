// @relation(REQ-NF-043, scope=file)
// One tenant flooding exports must not starve the shared pool for others.
// A production-like pool (10, bounded wait 5 s), the attacker tenant
// holds 5,000 leads with 1 KB notes and 10 KB card images and sends 150 parallel CSV exports with a
// device key; meanwhile the victim tenant lists its leads. Without the guards, most victim requests
// got 503. The attacker is held to its fair share of connections (Db perTenantMax) and to the
// export rate limit, exports never read card images, and the victim stays at normal latency.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";

const LEADS = 5_000;
const FLOOD = 150;
let h: Harness;
before(async () => {
  h = await harness({ poolMax: 10, poolWaitMs: 5_000, worker: false });
});
after(() => h?.stop());

const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!;

// @relation(REQ-NF-043, scope=range_start)
test(
  `${FLOOD} parallel exports of a ${LEADS}-lead tenant leave another tenant's requests at normal latency`,
  { timeout: 300_000 },
  async () => {
    const atk = await h.workspace("Flood");
    const vic = await h.workspace("Victim");
    const seed = h.lead(atk.eventId, { notes: "n".repeat(1_000) });
    assert.equal((await h.call("PUT", `/api/leads/${seed.id}`, { token: atk.deviceKey, body: seed })).status, 200);
    const v = h.lead(vic.eventId);
    assert.equal((await h.call("PUT", `/api/leads/${v.id}`, { token: vic.deviceKey, body: v })).status, 200);
    // bulk copies of the seed row (same tenant, RLS-checked), each with a 10 KB card image
    await h.db.command({ tenantId: atk.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
      // fixture bulk load (5,000 rows through the row triggers): lift the runtime role's 5 s statement_timeout
      // for this transaction only; the measured requests below keep it
      await tx.q("select set_config('statement_timeout', '0', true)");
      const cols = (
        await tx.q<{ c: string }>(
          "select column_name as c from information_schema.columns where table_schema = 'public' and table_name = 'lead' and column_name not in ('id', 'card_image') order by ordinal_position",
        )
      ).rows.map((r) => r.c);
      await tx.q(
        `insert into lead (id, card_image, ${cols.join(", ")}) select gen_random_uuid(), 'data:image/png;base64,' || repeat('A', 10240), ${cols.map((c) => `l.${c}`).join(", ")} from lead l, generate_series(1, $2) where l.id = $1`,
        [seed.id, LEADS - 1],
      );
    });

    const victimOnce = async () => {
      const t0 = performance.now();
      const r = await h.call("GET", "/api/leads", { token: vic.deviceKey });
      return { status: r.status, ms: performance.now() - t0 };
    };
    const baseline: number[] = [];
    for (let i = 0; i < 10; i++) baseline.push((await victimOnce()).ms);

    let atkPeak = 0;
    const sampler = setInterval(() => (atkPeak = Math.max(atkPeak, h.db.tenantInUse(atk.tenantId))), 5);
    const flood = Promise.all(
      Array.from({ length: FLOOD }, () =>
        h.call("GET", "/api/leads.csv", { token: atk.deviceKey }).then((r) => r.status),
      ),
    );
    await new Promise((r) => setTimeout(r, 50));
    const during: { status: number; ms: number }[] = [];
    for (let i = 0; i < 10; i++) during.push(await victimOnce());
    const atkStatus = await flood;
    clearInterval(sampler);

    const count = (s: number) => atkStatus.filter((x) => x === s).length;
    const stats = {
      baselineP95ms: Math.round(p95(baseline)),
      duringP95ms: Math.round(p95(during.map((d) => d.ms))),
      duringMaxMs: Math.round(Math.max(...during.map((d) => d.ms))),
      victimStatuses: [...new Set(during.map((d) => d.status))],
      attacker: { ok: count(200), rateLimitedOrBusy: count(429), unavailable: count(503) },
      attackerConnectionsPeak: atkPeak,
      perTenantMax: h.db.perTenantMax,
    };
    console.log(JSON.stringify(stats));
    assert.deepEqual(stats.victimStatuses, [200], "every victim request is served");
    assert.ok(
      atkPeak <= h.db.perTenantMax,
      `the attacker never holds more than its share (${atkPeak} > ${h.db.perTenantMax})`,
    );
    assert.equal(count(503), 0, "nobody sees the pool run dry");
    assert.ok(count(429) > 0, "the flood is refused with 429, not served");
    assert.ok(
      stats.duringP95ms <= Math.max(1_000, 20 * stats.baselineP95ms),
      `victim p95 ${stats.duringP95ms} ms (baseline ${stats.baselineP95ms} ms)`,
    );
  },
);
// @relation(REQ-NF-043, scope=range_end)

test("exports never read card images (the export query carries a marker at most)", async () => {
  const ws = await h.workspace("NoImg");
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.alloc(64)]).toString(
    "base64",
  );
  const l = h.lead(ws.eventId, { cardImage: `data:image/png;base64,${png}` });
  assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
  for (const f of ["csv", "vcf"]) {
    const r = await h.call("GET", `/api/leads.${f}`, { token: ws.ownerToken });
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes(png.slice(0, 24)), `${f} holds no image data`);
  }
  // the query itself: pg_stat_statements is not available everywhere, so check the SQL path directly
  const { listLeads } = await import("../../apps/api/src/repo.ts");
  const rows = await h.db.read(ws.tenantId, (q) => listLeads(q, ws.tenantId, { visible: null }));
  assert.equal(rows[0]!.lead.cardImage, "(pending extraction)");
});
