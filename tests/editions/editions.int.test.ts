// EDITION=selfhosted|hosted: the self-hosted edition has no licence, pass or seat check and no billing
// API; every feature works without a licence. The hosted edition keeps all of them.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { syncTokenFor } from "../helpers/sync.ts";
import { workspaceBlock } from "../../apps/api/src/mail/gate.ts";

let self: Harness;
let hosted: Harness;

before(async () => {
  self = await harness({ edition: "selfhosted" });
  hosted = await harness({ edition: "hosted", worker: false });
});
after(async () => {
  await self?.stop();
  await hosted?.stop();
});

/** an active seat pool with one seat (the hosted edition sells these; the self-hosted one ignores them) */
const seatPool = (h: Harness, tenantId: string) =>
  h.db.command({ tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q(
      "insert into licence (tenant_id, kind, plan_key, status, seats, amount_cents, currency, created_by, activated_at) values ($1, 'seat_pool', 'seats', 'active', 1, 0, 'eur', 'test', now())",
      [tenantId],
    ),
  );

async function capturingMember(h: Harness, ws: { ownerToken: string }) {
  const email = `staff-${randomUUID().slice(0, 6)}@edition.test`;
  assert.equal(
    (await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email, role: "booth_staff" } })).status,
    201,
  );
  return h.login(email, false);
}

// @relation(REQ-F-090, scope=range_start)
describe("self-hosted edition: every feature, no licence", () => {
  test("the console learns the edition from the public sign-in config", async () => {
    assert.equal((await self.call("GET", "/api/auth/config")).json.edition, "selfhosted");
    assert.equal((await hosted.call("GET", "/api/auth/config")).json.edition, "hosted");
  });

  test("no billing API; every event is licensed without limits", async () => {
    const ws = await self.workspace("SelfCo");
    for (const [m, p] of [
      ["GET", "/api/billing"],
      ["GET", "/api/billing/catalogue"],
      ["POST", "/api/billing/checkout"],
      ["POST", "/api/billing/portal"],
    ] as const) {
      assert.equal(
        (await self.call(m, p, { token: ws.ownerToken, body: m === "POST" ? {} : undefined })).status,
        404,
        `${m} ${p}`,
      );
    }
    assert.equal((await self.app.request("/api/billing/webhook", { method: "POST", body: "{}" })).status, 404);
    // the public API neither lists nor routes the billing operations; the hosted edition keeps them
    const billingPaths = async (h: Harness) =>
      Object.keys((await h.call("GET", "/v1/openapi.json")).json.paths).filter((p) => p.startsWith("/v1/billing"));
    assert.deepEqual(await billingPaths(self), []);
    assert.ok((await billingPaths(hosted)).includes("/v1/billing/checkout"));
    assert.equal((await self.call("POST", "/v1/billing/portal", { token: ws.ownerToken, body: {} })).status, 404);
    const ent = (await self.call("GET", `/api/entitlements?event=${ws.eventId}`, { token: ws.deviceKey })).json;
    assert.deepEqual(
      [ent.licensed, ent.via, ent.staffLimit, ent.deviceLimit, ent.validUntil],
      [true, "self_hosted", null, null, null],
    );
    assert.equal(
      (await self.call("GET", `/api/entitlements?event=${randomUUID()}`, { token: ws.deviceKey })).status,
      404,
      "unknown events stay unknown",
    );
  });

  test("leads reach the CRM without any licence or trial allowance", async () => {
    const ws = await self.workspace("PushCo");
    const leads = Array.from({ length: 12 }, () => self.lead(ws.eventId));
    for (const l of leads)
      assert.equal((await self.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
    const synced = async () =>
      ((await self.call("GET", "/api/leads", { token: ws.ownerToken })).json as { sync: { status: string } }[]).filter(
        (l) => l.sync.status === "synced",
      ).length;
    await self.until(async () => (await synced()) === leads.length);
  });

  test("no seat gate: even with a full seat pool in the database, a capturing member gets a sync token", async () => {
    const a = await self.workspace("SeatSelf");
    const b = await hosted.workspace("SeatHosted");
    for (const [h, ws] of [
      [self, a],
      [hosted, b],
    ] as const) {
      await seatPool(h, ws.tenantId);
      // the first member takes the only seat when hosted
      assert.equal((await syncTokenFor(h, await capturingMember(h, ws))).status, 200);
    }
    assert.equal((await syncTokenFor(self, await capturingMember(self, a))).status, 200, "self-hosted: never refused");
    const refused = await syncTokenFor(hosted, await capturingMember(hosted, b));
    assert.deepEqual([refused.status, refused.json.error], [402, "no_seat"], "hosted: the pool is full");
  });

  test("follow-up and visitor mail need a paid licence only when hosted", async () => {
    const ws = await self.workspace("MailCo");
    const block = (requirePaidLicence: boolean) =>
      self.db.read(ws.tenantId, (q) =>
        workspaceBlock(q, ws.tenantId, ws.eventId, { requirePaidLicence, newWorkspaceDays: 0 }),
      );
    assert.equal(await block(true), "no_paid_licence");
    assert.equal(await block(false), "domain_unverified", "the next rule applies: a verified sending domain");
  });
});
// @relation(REQ-F-090, scope=range_end)
