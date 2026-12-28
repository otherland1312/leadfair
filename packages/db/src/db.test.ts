// pool exhaustion is a bounded wait with a clear error, never a hang. Runs the real pg-pool
// against an in-memory client class (no server needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { Db, DbUnavailableError, POOL_WAIT_MS } from "./db.ts";

const TENANT = "00000000-0000-4000-8000-000000000001";

/** Minimal client for pg-pool: connects at once, answers every query with no rows. */
class MemClient {
  connection = null;
  isConnected = () => true;
  connect(cb: (e: Error | null) => void) {
    setImmediate(() => cb(null));
  }
  query(_sql: string, _params?: unknown) {
    return Promise.resolve({ rows: [], rowCount: 0 });
  }
  on() {
    return this;
  }
  removeListener() {
    return this;
  }
  end(cb?: () => void) {
    cb?.();
    return Promise.resolve();
  }
  release() {}
}

const memPool = (o: { max: number; wait?: number }) =>
  new pg.Pool({ Client: MemClient as never, max: o.max, ...(o.wait ? { connectionTimeoutMillis: o.wait } : {}) });

test("a full pool fails after the bounded wait with DbUnavailableError(pool_timeout), not a hang", async () => {
  const db = new Db(memPool({ max: 1, wait: 150 }));
  const held = await db.pool.connect();
  const t0 = Date.now();
  await assert.rejects(
    db.read(TENANT, (q) => q.query("select 1")),
    (e: unknown) =>
      e instanceof DbUnavailableError && e.reason === "pool_timeout" && /within 150 ms \(pool max 1/.test(e.message),
  );
  const waited = Date.now() - t0;
  assert.ok(waited >= 140 && waited < 1_000, `waited ${waited} ms`);
  held.release();
  // the pool recovers once a connection is free again
  assert.deepEqual(await db.read(TENANT, async (q) => (await q.query("select 1")).rows), []);
  await db.end();
});

test("a pool without a wait bound gets the default (pg's own default is to wait forever)", async () => {
  const db = new Db(memPool({ max: 1 }));
  assert.equal(db.pool.options.connectionTimeoutMillis, POOL_WAIT_MS);
  const explicit = new Db(memPool({ max: 1, wait: 42 }));
  assert.equal(explicit.pool.options.connectionTimeoutMillis, 42);
  await db.end();
  await explicit.end();
});

test("a server without free slots (53300) becomes DbUnavailableError(server_full)", async () => {
  const refusing = {
    options: { max: 5, connectionTimeoutMillis: 100 },
    waitingCount: 0,
    connect: () => Promise.reject(Object.assign(new Error("sorry, too many clients already"), { code: "53300" })),
  };
  const db = new Db(refusing as unknown as pg.Pool);
  await assert.rejects(
    db.command({ tenantId: TENANT, actor: { type: "system", id: "t" } }, async () => 1),
    (e: unknown) => e instanceof DbUnavailableError && e.reason === "server_full" && /53300/.test(e.message),
  );
  // other connect errors pass through unchanged
  const broken = {
    ...refusing,
    connect: () => Promise.reject(Object.assign(new Error("password authentication failed"), { code: "28P01" })),
  };
  await assert.rejects(
    new Db(broken as unknown as pg.Pool).read(TENANT, async () => 1),
    (e: Error) => !(e instanceof DbUnavailableError) && /password/.test(e.message),
  );
});

test("one tenant holds at most its fair share; its next transaction waits, then TenantBusyError; another tenant is not held up", async () => {
  const { TenantBusyError, tenantShare } = await import("./db.ts");
  const OTHER = "00000000-0000-4000-8000-000000000002";
  assert.equal(tenantShare(10), 4);
  assert.equal(tenantShare(2), 2);
  const db = new Db(memPool({ max: 10, wait: 1_000 }), { perTenantMax: 2, tenantWaitMs: 100, tenantQueueMax: 1 });
  const release: Array<() => void> = [];
  const hold = () => db.read(TENANT, () => new Promise<void>((r) => release.push(r)));
  const a1 = hold();
  const a2 = hold();
  await new Promise((r) => setImmediate(r));
  assert.equal(db.tenantInUse(TENANT), 2);
  const t0 = Date.now();
  const queued = db.read(TENANT, async () => 1);
  // queue full (1): the next one fails at once
  await assert.rejects(
    db.read(TENANT, async () => 1),
    (e: unknown) => e instanceof TenantBusyError && /queued/.test((e as Error).message),
  );
  // the other tenant goes straight through
  assert.equal(await db.read(OTHER, async () => 7), 7);
  await assert.rejects(
    queued,
    (e: unknown) => e instanceof TenantBusyError && /no turn within 100 ms/.test((e as Error).message),
  );
  assert.ok(Date.now() - t0 >= 90);
  // a freed slot passes to the next waiter of the same tenant
  const next = db.read(TENANT, async () => "next");
  release.shift()!();
  assert.equal(await next, "next");
  release.shift()!();
  await Promise.all([a1, a2]);
  assert.equal(db.tenantInUse(TENANT), 0);
  await db.end();
});
