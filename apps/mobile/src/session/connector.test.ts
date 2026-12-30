// @relation(US-242, scope=file)
// After a backend change the phone's session got 401 on every sync, every 5 s, and the app
// showed nothing. Now a 401 on the sync token, an upload or any API call of the signed-in person ends the session
// once (the app shows "Signed out — sign in again" and holds the unsent leads for that person, semantics),
// and other token failures back off instead of a fixed 5 s loop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { HttpError, UploadDeferred, openDevice } from "@leadfair/capture-core";
import { SqliteLocalDb } from "../../../../packages/capture-core/src/testing/sqlite.ts";
import { sessionApi, Unreachable } from "./client.ts";
import { SyncConnector, credentialDelay } from "./connector.ts";

const clock = { now: () => Date.now() };
const random = (n: number) => new Uint8Array(randomBytes(n));
type R = { ok: boolean; status: number; headers: { get(n: string): string | null }; text(): Promise<string> };
const reply = (status: number, body: unknown): R => ({
  ok: status < 300,
  status,
  headers: { get: () => null },
  text: async () => JSON.stringify(body),
});

async function setup(o: { fetch: (path: string) => Promise<R>; upload?: () => Promise<unknown> }) {
  const db = new SqliteLocalDb();
  const device = await openDevice(db, { clock, random });
  const lost: string[] = [];
  const slept: number[] = [];
  const api = sessionApi("http://x", "lfs_dead", { fetch: (u) => o.fetch(u), onUnauthorized: () => lost.push("api") });
  const conn = new SyncConnector({
    api,
    device,
    router: { uploadOnce: async () => (o.upload ? ((await o.upload()) as never) : null) },
    onWipe: () => {},
    afterUpload: () => {},
    onAuthLost: () => lost.push("connector"),
    sleep: async (ms) => void slept.push(ms),
  });
  return { conn, lost, slept, db };
}

// @relation(US-242, scope=range_start)
test("a 401 on the sync token ends the session once (no silent 5 s retry loop)", async () => {
  const { conn, lost } = await setup({ fetch: async () => reply(401, { error: "unauthorized" }) });
  assert.equal(await conn.fetchCredentials(), null, "no credentials: PowerSync stops asking with this session");
  assert.ok(lost.length >= 1, "the session is reported lost");
  assert.equal(await conn.fetchCredentials(), null);
});
// @relation(US-242, scope=range_end)

// @relation(US-242, scope=range_start)
test("a 401 on an upload ends the session instead of retrying it", async () => {
  const { conn, lost } = await setup({
    fetch: async () => reply(200, {}),
    upload: async () =>
      Promise.reject(new UploadDeferred("upload failed: unauthorized", 1000, new HttpError(401, "unauthorized"))),
  });
  await conn.uploadData();
  assert.deepEqual(lost, ["connector"]);
});
// @relation(US-242, scope=range_end)

// @relation(US-242, scope=range_start)
test("a 401 on any API call of the signed-in person reports the session lost", async () => {
  const lost: number[] = [];
  const api = sessionApi("http://x", "lfs_dead", {
    fetch: async () => reply(401, { error: "unauthorized" }),
    onUnauthorized: () => lost.push(1),
  });
  await assert.rejects(api.get("/api/conversations/lookup"), (e) => e instanceof HttpError && e.status === 401);
  assert.equal(lost.length, 1);
  const pub = sessionApi("http://x", null, { fetch: async () => reply(401, {}), onUnauthorized: () => lost.push(2) });
  await assert.rejects(pub.post("/api/auth/link/redeem", {}));
  assert.deepEqual(lost, [1], "a call without a session never signs anybody out");
});
// @relation(US-242, scope=range_end)

test("sync-token failures back off (server errors and no answer); without any network PowerSync's own retry stays", async () => {
  let n = 0;
  const { conn, slept, lost } = await setup({
    fetch: async () =>
      n++ < 3
        ? reply(503, {})
        : reply(200, {
            token: "t",
            endpoint: "http://localhost:8901",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            serverTime: Date.now(),
          }),
  });
  for (let i = 0; i < 3; i++) await assert.rejects(conn.fetchCredentials());
  const ok = await conn.fetchCredentials();
  assert.equal(ok?.endpoint, "http://x:8901");
  assert.deepEqual(lost, []);
  assert.equal(slept.length, 3);
  assert.ok(slept[2]! > slept[0]!, `growing delays: ${slept.join(", ")}`);
  assert.equal(credentialDelay(0, new Unreachable("no network", true)), 0, "offline: nothing to back off from");
  assert.ok(credentialDelay(20, new HttpError(503, "x")) <= 60_000, "capped at a minute");
});

// @relation(US-122-AC5, scope=range_start)
test("when the network comes back, a running token backoff ends at once (no minute-long wait after airplane mode)", async () => {
  const db = new SqliteLocalDb();
  const device = await openDevice(db, { clock, random });
  const api = sessionApi("http://x", "lfs_ok", {
    timeoutMs: 10,
    fetch: (_u, i) => new Promise((_r, rej) => i.signal?.addEventListener("abort", () => rej(new Error("aborted")))),
  });
  const conn = new SyncConnector({
    api,
    device,
    router: { uploadOnce: async () => null },
    onWipe: () => {},
    afterUpload: () => {},
    onAuthLost: () => {},
  });
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    const p = conn.fetchCredentials().catch((e) => e);
    setTimeout(() => conn.wake(), 50);
    assert.ok((await p) instanceof Unreachable);
    assert.ok(Date.now() - t0 < 1500, `attempt ${i}: woken after ${Date.now() - t0} ms`);
  }
});
// @relation(US-122-AC5, scope=range_end)
