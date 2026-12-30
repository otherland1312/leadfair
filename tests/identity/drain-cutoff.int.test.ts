// Drain cut-off: an ending login drains the phone's queue, but a conversation the
// phone created after the access ended is refused (`access_ended`, kept on the phone, not remembered).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { LeadRepo, openDevice, Uploader } from "@leadfair/capture-core";
import { SqliteLocalDb } from "../../packages/capture-core/src/testing/sqlite.ts";
import { harness, type Harness } from "../helpers/harness.ts";
import { httpSyncApi } from "../helpers/device.ts";
import { MemoryMailProvider } from "../../apps/api/src/followup/mail.ts";

process.env.AUTH_PUBLIC_RATE_PER_MIN = "100000";
const mail = new MemoryMailProvider();
let h: Harness;
before(async () => {
  h = await harness({ service: { mail, consoleUrl: "https://app.leadfair.test/console" } });
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const HOUR = 3_600_000;
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const addr = (p: string) => `${p}-${randomUUID().slice(0, 8)}@agency.example`;
const device = () => `d${randomBytes(7).toString("hex")}`;
async function member(ws: Ws, prefix: string) {
  const email = addr(prefix);
  assert.equal(
    (
      await h.call("POST", "/api/auth/invites", {
        token: ws.ownerToken,
        body: { invitees: [{ email }], role: "booth_staff", eventId: ws.eventId },
      })
    ).status,
    201,
  );
  const link = new RegExp("lfi_[0-9a-f]{32}_[A-Za-z0-9_-]{43}").exec(
    mail.sent.filter((m) => m.to === email).at(-1)!.text,
  )![0];
  const dev = device();
  const r = await h.call("POST", "/api/auth/invite/redeem", { body: { token: link, device: dev } });
  assert.equal(r.status, 200, r.text);
  const uid = ((await h.call("GET", "/api/members", { token: ws.ownerToken })).json as any[]).find(
    (m) => m.email === email,
  ).userId as string;
  return { token: r.json.token as string, device: dev, uid };
}
/** one phone: captures `names` at the given times, then uploads once */
async function phone(ws: Ws, s: { token: string; device: string }, captures: { name: string; at: number }[]) {
  const db = new SqliteLocalDb();
  await db.execute("INSERT INTO local_kv (id, value) VALUES ('device_id', ?)", [s.device]);
  let now = captures[0]!.at;
  const dev = await openDevice(db, { clock: { now: () => now }, random: (n) => new Uint8Array(randomBytes(n)) });
  const repo = new LeadRepo(dev);
  for (const c of captures) {
    now = c.at;
    await repo.create({
      eventId: ws.eventId,
      source: "manual",
      capturedBy: "x",
      contact: { lastName: c.name, email: `${c.name.toLowerCase()}@visitor.example` },
    });
  }
  now = Date.now();
  const r = await new Uploader(dev, httpSyncApi(h, s.token)).uploadOnce();
  db.close();
  return r;
}
const names = async (ws: Ws) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select contact ->> 'lastName' as n from lead where tenant_id = $1 order by 1", [ws.tenantId]),
    )
  ).rows.map((r) => r.n);

describe("drain cut-off", () => {
  // @relation(US-242, scope=range_start)
  test("after 'Sign out anyway' the queue drains; a capture made after the sign-out is refused and stays on the phone", async () => {
    const ws = await h.workspace("Cutkept");
    const s = await member(ws, "kept");
    assert.equal(
      (await h.call("POST", "/api/auth/sign-out", { token: s.token, body: { keepForUpload: true } })).status,
      200,
    );
    // the sign-out was an hour ago
    await h.owner.query("update auth_session set upload_only_since = now() - interval '1 hour' where device_id = $1", [
      s.device,
    ]);
    const r = await phone(ws, s, [
      { name: "Before", at: Date.now() - 2 * HOUR },
      { name: "After", at: Date.now() - 5 * 60_000 },
    ]);
    assert.deepEqual(await names(ws), ["Before"]);
    assert.equal(r?.applied, 1);
  });
  // @relation(US-242, scope=range_end)

  // @relation(US-413, scope=range_start)
  test("a removed member's phone drains what it held; nothing captured after the removal is accepted", async () => {
    const ws = await h.workspace("Cutremoved");
    const s = await member(ws, "rm");
    assert.equal((await h.call("DELETE", `/api/members/${s.uid}`, { token: ws.ownerToken })).status, 200);
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "update member_offboarding set removed_at = now() - interval '1 hour' where tenant_id = $1 and user_id = $2",
        [ws.tenantId, s.uid],
      ),
    );
    await phone(ws, s, [
      { name: "Held", at: Date.now() - 3 * HOUR },
      { name: "Later", at: Date.now() - 60_000 },
    ]);
    assert.deepEqual(await names(ws), ["Held"]);
  });
  // @relation(US-413, scope=range_end)

  test("an active member is never cut off", async () => {
    const ws = await h.workspace("Cutactive");
    const s = await member(ws, "ok");
    await phone(ws, s, [{ name: "Now", at: Date.now() }]);
    assert.deepEqual(await names(ws), ["Now"]);
  });
});
