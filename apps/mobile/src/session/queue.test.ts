// @relation(US-242-AC2, US-122-AC2, scope=file)
// Unit: the per-person upload queue and the sign-in deadlines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { HttpError, LeadRepo, openDevice, Uploader, type SyncApi } from "@leadfair/capture-core";
import type { MutationBatch } from "@leadfair/sync-core";
import { SqliteLocalDb } from "../../../../packages/capture-core/src/testing/sqlite.ts";
import {
  QueueRouter,
  boundedDb,
  holdLeftovers,
  kvSegmentStore,
  maxCrudId,
  parkedCount,
  pendingLeads,
  releaseHeld,
  type TokenVault,
} from "./queue.ts";
import { Unreachable, abortableSleep, sessionApi, withDeadline } from "./client.ts";

const clock = { now: () => Date.now() };
const random = (n: number) => new Uint8Array(randomBytes(n));
const memVault = () => {
  const m = new Map<string, string>();
  const v: TokenVault = {
    get: async (k) => m.get(k) ?? null,
    set: async (k, x) => void m.set(k, x),
    delete: async (k) => void m.delete(k),
  };
  return { m, v };
};
/** a fake server: records which token and device id sent which lead */
function recorder() {
  const seen: { token: string; device: string; ids: string[] }[] = [];
  const api = (token: string): SyncApi => ({
    async postMutations(b: MutationBatch) {
      seen.push({ token, device: b.device_id, ids: b.mutations.map((m) => m.id) });
      return {
        applied: b.mutations.map((m) => ({ mutation_id: m.mutation_id, id: m.id, conflicts: 0, dropped: [] })),
        rejected: [],
        server_time: Date.now(),
        hlc: b.mutations[0]!.patches[0]!.hlc,
      } as never;
    },
  });
  return { seen, api };
}

// @relation(US-242-AC2, scope=range_start)
test("unit: a signed-out person's part of the queue uploads with their token and device id, the rest with the next person's", async () => {
  const db = new SqliteLocalDb();
  const devA = await openDevice(db, { clock, random });
  const a = new LeadRepo(devA);
  const ids = [
    await a.create({ eventId: "e", source: "manual", capturedBy: "a", contact: { lastName: "A1" } }),
    await a.create({ eventId: "e", source: "manual", capturedBy: "a", contact: { lastName: "A2" } }),
  ];
  const { v, m } = memVault();
  const net = recorder();
  let current: { uploader: Uploader; device: typeof devA } | null = null;
  const done: string[] = [];
  const router = new QueueRouter({
    db,
    segments: kvSegmentStore(db),
    vault: v,
    current: () => current,
    baseDevice: () => devA,
    api: net.api,
    onSegmentDone: async (s) => void done.push(s.label),
  });
  assert.ok(await router.closeSegment({ deviceId: devA.id, token: "tokA", label: "a@x", tokenKey: "k1" }));
  assert.equal(
    await router.closeSegment({ deviceId: devA.id, token: "tokA", label: "a@x", tokenKey: "k2" }),
    null,
    "nothing new queued: no second segment",
  );
  await db.execute("DELETE FROM local_kv WHERE id IN ('device_id', 'hlc')");
  const devB = await openDevice(db, { clock, random });
  current = { uploader: new Uploader(devB, net.api("tokB")), device: devB };
  const idB = await new LeadRepo(devB).create({
    eventId: "e",
    source: "manual",
    capturedBy: "b",
    contact: { lastName: "B1" },
  });
  assert.deepEqual(
    (await router.pendingByPerson()).map((x) => [x.label, x.pending]),
    [
      ["a@x", 2],
      ["", 1],
    ],
  );
  const out = await router.drain();
  assert.equal(out.deferred, null);
  assert.deepEqual(
    net.seen.map((s) => [s.token, s.device]),
    [
      ["tokA", devA.id],
      ["tokB", devB.id],
    ],
  );
  assert.deepEqual(net.seen[0]!.ids.sort(), [...ids].sort());
  assert.deepEqual(net.seen[1]!.ids, [idB]);
  assert.deepEqual(done, ["a@x"]);
  assert.equal(m.size, 0);
  assert.equal(await pendingLeads(db), 0);
  db.close();
});
// @relation(US-242-AC2, scope=range_end)

test("boundedDb: a batch never crosses the segment end, so complete() keeps the next person's entries", async () => {
  const db = new SqliteLocalDb();
  const dev = await openDevice(db, { clock, random });
  const r = new LeadRepo(dev);
  for (let i = 0; i < 3; i++)
    await r.create({ eventId: "e", source: "manual", capturedBy: "a", contact: { lastName: `L${i}` } });
  const end = await maxCrudId(db);
  for (let i = 0; i < 2; i++)
    await r.create({ eventId: "e", source: "manual", capturedBy: "b", contact: { lastName: `M${i}` } });
  const b = await boundedDb(db, end).getCrudBatch(100);
  assert.equal(b!.crud.length, 3);
  assert.equal(b!.haveMore, false);
  await b!.complete();
  assert.equal(db.queueLength(), 2);
  assert.equal(await boundedDb(db, end).getCrudBatch(100), null);
  db.close();
});

// @relation(US-242-AC2, scope=range_start)
test("a kept session that ended (401) holds that person's entries as theirs (not 'refused'); they upload as that person after they sign in again", async () => {
  const db = new SqliteLocalDb();
  const dev = await openDevice(db, { clock, random });
  const id = await new LeadRepo(dev).create({
    eventId: "e",
    source: "manual",
    capturedBy: "a",
    contact: { lastName: "Gone" },
  });
  const { v, m } = memVault();
  const net = recorder();
  const router = new QueueRouter({
    db,
    segments: kvSegmentStore(db),
    vault: v,
    current: () => null,
    baseDevice: () => dev,
    api: (tok) =>
      tok === "dead"
        ? { postMutations: async () => Promise.reject(new HttpError(401, "invalid credentials")) }
        : net.api(tok),
  });
  await router.closeSegment({ deviceId: dev.id, token: "dead", label: "a@x", tokenKey: "k" });
  await router.drain();
  assert.equal(await db.getCrudBatch(10), null, "queue moved on");
  const issues = await db.getAll<{ code: string; reason: string }>("SELECT code, reason FROM sync_issues");
  assert.deepEqual(
    issues.map((i) => [i.code, i.reason]),
    [["held", "a@x"]],
    "held for its author with its payload, never dropped, never a server refusal",
  );
  assert.equal(m.size, 0, "the dead token is gone from the keystore");
  assert.equal(await parkedCount(db, { heldFor: "a@x" }), 1);
  await db.execute("DELETE FROM local_kv WHERE id IN ('device_id', 'hlc')");
  const dev2 = await openDevice(db, { clock, random });
  assert.equal(await releaseHeld(new LeadRepo(dev2), "a@x"), 1);
  const router2 = new QueueRouter({
    db,
    segments: kvSegmentStore(db),
    vault: v,
    current: () => ({ uploader: new Uploader(dev2, net.api("tokA2")), device: dev2 }),
    baseDevice: () => dev2,
    api: net.api,
  });
  await router2.drain();
  assert.deepEqual(
    net.seen.map((s) => [s.token, s.ids]),
    [["tokA2", [id]]],
  );
  db.close();
});
// @relation(US-242-AC2, scope=range_end)

// @relation(US-242, scope=range_start)
test("a kept segment whose token the keystore lost is held for its author, not refused", async () => {
  const db = new SqliteLocalDb();
  const dev = await openDevice(db, { clock, random });
  await new LeadRepo(dev).create({ eventId: "e", source: "manual", capturedBy: "a", contact: { lastName: "Lost" } });
  const { v, m } = memVault();
  const router = new QueueRouter({
    db,
    segments: kvSegmentStore(db),
    vault: v,
    current: () => null,
    baseDevice: () => dev,
    api: recorder().api,
  });
  await router.closeSegment({ deviceId: dev.id, token: "tok", label: "a@x", tokenKey: "k" });
  m.clear();
  await router.drain();
  assert.deepEqual(
    (await db.getAll<{ code: string; reason: string }>("SELECT code, reason FROM sync_issues")).map((i) => [
      i.code,
      i.reason,
    ]),
    [["held", "a@x"]],
  );
  db.close();
});
// @relation(US-242, scope=range_end)

// @relation(US-122-AC2, scope=range_start)
test("unit: a call that does not answer fails within its deadline as Unreachable; a sign-out cuts a backoff sleep short", async () => {
  const hang = sessionApi("http://x", null, {
    timeoutMs: 50,
    fetch: (_u, i) => new Promise((_, rej) => i.signal?.addEventListener("abort", () => rej(new Error("aborted")))),
  });
  const t0 = Date.now();
  await assert.rejects(hang.get("/api/auth/session"), (e) => e instanceof Unreachable && !e.offline);
  assert.ok(Date.now() - t0 < 1000);
  const offline = sessionApi("http://x", null, {
    fetch: async () => Promise.reject(new TypeError("Network request failed")),
  });
  await assert.rejects(offline.get("/x"), (e) => e instanceof Unreachable && e.offline);
  await assert.rejects(withDeadline(new Promise(() => {}), 30, "sign-in"), /sign-in took longer/);
  const ctl = new AbortController();
  const t1 = Date.now();
  const p = abortableSleep(60_000, ctl.signal);
  ctl.abort();
  await p;
  assert.ok(Date.now() - t1 < 500);
  const err = sessionApi("http://x", null, {
    fetch: async () => ({
      ok: false,
      status: 410,
      headers: { get: () => null },
      text: async () => '{"error":"invite_expired","inviter":"Anna"}',
    }),
  });
  await assert.rejects(
    err.post("/x"),
    (e) => e instanceof HttpError && (e as HttpError & { body: { inviter: string } }).body.inviter === "Anna",
  );
});
// @relation(US-122-AC2, scope=range_end)

// @relation(US-242, scope=range_start)
test("a person whose session ended keeps their queue: held as theirs, never sent as the next person; back in the queue when they sign in again", async () => {
  const db = new SqliteLocalDb();
  const devA = await openDevice(db, { clock, random });
  const a = new LeadRepo(devA);
  const id = await a.create({ eventId: "e", source: "manual", capturedBy: "a", contact: { lastName: "Held" } });
  const { v } = memVault();
  const net = recorder();
  let current: { uploader: Uploader; device: typeof devA } | null = null;
  const router = new QueueRouter({
    db,
    segments: kvSegmentStore(db),
    vault: v,
    current: () => current,
    baseDevice: () => devA,
    api: net.api,
  });
  await router.closeSegment({ deviceId: devA.id, token: null, label: "a@x", tokenKey: "held", held: true });
  await db.execute("DELETE FROM local_kv WHERE id IN ('device_id', 'hlc')");
  const devB = await openDevice(db, { clock, random });
  current = { uploader: new Uploader(devB, net.api("tokB")), device: devB };
  await router.drain();
  assert.deepEqual(net.seen, [], "nothing sent as B");
  assert.equal(await parkedCount(db, { heldFor: "a@x" }), 1, "held for A, counted as not sent");
  assert.equal(await parkedCount(db, { excludeHeld: true }), 0);
  // A signs in again (new device identity): the held lead uploads as A
  await db.execute("DELETE FROM local_kv WHERE id IN ('device_id', 'hlc')");
  const devA2 = await openDevice(db, { clock, random });
  assert.equal(await releaseHeld(new LeadRepo(devA2), "a@x"), 1);
  current = { uploader: new Uploader(devA2, net.api("tokA2")), device: devA2 };
  await router.drain();
  assert.deepEqual(
    net.seen.map((s) => [s.token, s.ids]),
    [["tokA2", [id]]],
  );
  db.close();
});
// @relation(US-242, scope=range_end)

// @relation(US-242, scope=range_start)
test("writes the old identity made after its sign-out (a delete, a late OCR update) are held for that person at the next sign-in, never sent with the new device", async () => {
  const db = new SqliteLocalDb();
  const devA = await openDevice(db, { clock, random });
  const a = new LeadRepo(devA);
  const id = await a.create({ eventId: "e", source: "manual", capturedBy: "a", contact: { lastName: "Late" } });
  const { v } = memVault();
  const net = recorder();
  let current: { uploader: Uploader; device: typeof devA } | null = null;
  const router = new QueueRouter({
    db,
    segments: kvSegmentStore(db),
    vault: v,
    current: () => current,
    baseDevice: () => devA,
    api: net.api,
  });
  // A's session ended (401): held segment; then the phone still writes as A (e.g. a delete committed later)
  await router.closeSegment({ deviceId: devA.id, token: null, label: "a@x", tokenKey: "held", held: true });
  await a.discard(id);
  // B signs in on the same phone: what A's identity wrote is closed for A before B's identity takes over
  assert.ok(await holdLeftovers(router, { deviceId: devA.id, label: "a@x" }));
  await db.execute("DELETE FROM local_kv WHERE id IN ('device_id', 'hlc')");
  const devB = await openDevice(db, { clock, random });
  current = { uploader: new Uploader(devB, net.api("tokB")), device: devB };
  await router.drain();
  assert.deepEqual(
    net.seen,
    [],
    "nothing of A's sent with B's device (the server would refuse A's clocks: 'every HLC must carry this device's id')",
  );
  assert.equal(await parkedCount(db, { heldFor: "a@x" }), 1);
  assert.equal(
    await holdLeftovers(router, { deviceId: devB.id, label: "b@x" }),
    null,
    "nothing left over: no empty segment",
  );
  db.close();
});
// @relation(US-242, scope=range_end)
