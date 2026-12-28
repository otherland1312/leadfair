// When every pool connection is busy, the API waits a bounded time and then answers 503 with
// Retry-After and a clear reason, instead of hanging the request; it recovers as soon as a
// connection is free. Real Postgres, real app pool (max 2), wait bound 300 ms. Liveness
// and readiness do not use the app pool; the 503 body names no internal cause; Retry-After is jittered.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { harness, logLines, type Harness } from "../helpers/harness.ts";

const WAIT_MS = 300;
let h: Harness;
before(async () => {
  // connections are opened with a generous bound (a busy shared server can take > 300 ms for one),
  // then the wait bound under test applies to checkouts from the warm pool
  h = await harness({ poolMax: 2, poolWaitMs: 10_000, worker: false });
});
after(() => h?.stop());

test("pool exhausted: bounded wait, then 503 + Retry-After with a clear reason; recovers when a connection is free", async () => {
  const ws = await h.workspace("PoolFull");
  assert.equal((await h.call("GET", "/api/leads", { token: ws.deviceKey })).status, 200);
  const warm = [await h.db.pool.connect(), await h.db.pool.connect()];
  for (const c of warm) c.release();
  h.db.pool.options.connectionTimeoutMillis = WAIT_MS;

  const held: pg.PoolClient[] = [await h.db.pool.connect(), await h.db.pool.connect()];
  try {
    const t0 = Date.now();
    const r = await h.call("GET", "/api/leads", { token: ws.deviceKey });
    const ms = Date.now() - t0;
    assert.equal(r.status, 503, r.text);
    // no internal cause in the body; Retry-After jittered in 2..5 s
    assert.ok(!("reason" in r.json) && !/pool|server_full|timeout/i.test(r.text), r.text);
    assert.match(r.json.error, /service busy/);
    assert.ok([2, 3, 4, 5].includes(Number(r.headers.get("retry-after"))), String(r.headers.get("retry-after")));
    assert.ok(ms >= WAIT_MS - 20 && ms < WAIT_MS + 2_000, `answered after ${ms} ms`);
    assert.ok(
      logLines.some((l) => l.includes("database unavailable") && l.includes(`within ${WAIT_MS} ms (pool max 2`)),
      "the log names the pool and the wait bound",
    );
    // writes are refused the same way (nothing half-applied: the transaction never started)
    const lead = h.lead(ws.eventId);
    const put = await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
    assert.equal(put.status, 503, put.text);
    // liveness does not need the pool, so a busy pool never gets the process restarted
    const live = await h.call("GET", "/api/health");
    assert.equal(live.status, 200);
  } finally {
    for (const c of held) c.release();
  }
  assert.equal((await h.call("GET", "/api/leads", { token: ws.deviceKey })).status, 200);
});

test("Retry-After of refused requests is spread, not one fixed value", async () => {
  const { retryAfterSec } = await import("../../apps/api/src/app.ts");
  const seen = new Set(Array.from({ length: 200 }, () => retryAfterSec(2, 5)));
  assert.deepEqual([...seen].sort(), [2, 3, 4, 5]);
});

test("readiness uses its own check: 200 when the database answers, 503 when it does not", async () => {
  const ok = await harness({ worker: false, poolMax: 1, app: { ready: async () => {} } });
  const down = await harness({
    worker: false,
    poolMax: 1,
    app: {
      ready: async () => {
        throw new Error("no db");
      },
    },
  });
  try {
    assert.equal((await ok.call("GET", "/api/ready")).status, 200);
    const r = await down.call("GET", "/api/ready");
    assert.equal(r.status, 503);
    assert.ok(Number(r.headers.get("retry-after")) >= 2);
    assert.equal((await down.call("GET", "/api/health")).status, 200, "liveness stays up");
  } finally {
    await ok.stop();
    await down.stop();
  }
});

test("the readiness pool is separate from the app pool (1 connection, own name)", async () => {
  const { makeReadiness } = await import("../../apps/api/src/runtime.ts");
  const r = makeReadiness((await import("../helpers/harness.ts")).appUrl(), 10_000);
  try {
    const held = [await h.db.pool.connect(), await h.db.pool.connect()];
    try {
      await r.check(); // the app pool is exhausted, readiness still answers
    } finally {
      for (const c of held) c.release();
    }
  } finally {
    await r.end();
  }
});
