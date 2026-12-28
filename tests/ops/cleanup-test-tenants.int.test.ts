// The one-off cleanup of the PowerSync tests' workspaces. Dry run
// deletes nothing; --execute removes the Ps* workspaces with every row and their ps-staff / owner logins, leaves a
// look-alike workspace and its data alone, and refuses to leave any row pointing at a deleted one.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { requireEnv, withDatabase } from "@leadfair/db";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice } from "../helpers/sync.ts";
import { cleanupTestTenants, TENANT_NAME } from "../../tools/ops/cleanup-test-tenants.ts";

const DB = process.env.TEST_DATABASE_NAME ?? "leadfair_test";
const adminUrl = requireEnv("DATABASE_ADMIN_URL");
let h: Harness;
const tag = randomBytes(3).toString("hex");
let target: Awaited<ReturnType<Harness["workspace"]>>;
let keep: Awaited<ReturnType<Harness["workspace"]>>;
const staff = `ps-staff-${tag}@live.test`;

async function count(sql: string, params: unknown[]): Promise<number> {
  const c = new pg.Client({ connectionString: withDatabase(adminUrl, DB) });
  await c.connect();
  try {
    return Number((await c.query(sql, params)).rows[0].n);
  } finally {
    await c.end();
  }
}

before(async () => {
  h = await harness();
  target = await h.workspace(`PsLive${tag}`);
  keep = await h.workspace(`Psychology${tag}`);
  await h.call("POST", "/api/members", {
    token: target.ownerToken,
    body: { email: staff, role: "booth_staff", eventScopes: [target.eventId] },
  });
  const staffToken = await h.login(staff, false);
  const d = new TestDevice();
  assert.equal(
    (await d.send(h, staffToken, [d.create(target.eventId, { contact: { lastName: "PsMine" } })])).json.applied.length,
    1,
  );
  const k = new TestDevice();
  await k.send(h, keep.deviceKey, [k.create(keep.eventId, { contact: { lastName: "Kept" } })]);
});
after(async () => {
  await h?.stop();
});

test("the name pattern takes the PowerSync tests' workspaces only", () => {
  for (const n of ["PsLiveab12cd", "PsOtherab12cd", "PsFresh0a1b2c", "PsFreshOther0a1b2c", "PsWp1abcdef"])
    assert.ok(TENANT_NAME.test(n), n);
  for (const n of ["Psychology", "PsLive", "PS Live GmbH", "PsLiveab12cd extra", "Demo GmbH"])
    assert.ok(!TENANT_NAME.test(n), n);
});

test("dry run lists and deletes nothing; --execute removes the Ps workspaces with all rows and their test logins", async () => {
  const lines: string[] = [];
  const dry = await cleanupTestTenants({ adminUrl, db: DB, execute: false, log: (s) => lines.push(s) });
  assert.equal(dry.executed, false);
  assert.ok(dry.tenants.some((t) => t.id === target.tenantId));
  assert.ok(!dry.tenants.some((t) => t.id === keep.tenantId));
  assert.ok(dry.logins.includes(staff) && dry.logins.includes(target.ownerEmail));
  assert.ok((dry.rows['"public"."lead"'] ?? 0) >= 1);
  assert.equal(
    await count("select count(*) as n from lead where tenant_id = $1", [target.tenantId]),
    1,
    "dry run rolled back",
  );

  const done = await cleanupTestTenants({ adminUrl, db: DB, execute: true, log: () => {} });
  assert.equal(done.executed, true);
  assert.equal(await count("select count(*) as n from tenant where id = $1", [target.tenantId]), 0);
  assert.equal(await count("select count(*) as n from lead where tenant_id = $1", [target.tenantId]), 0);
  assert.equal(await count("select count(*) as n from membership where tenant_id = $1", [target.tenantId]), 0);
  assert.equal(await count("select count(*) as n from app_user where email = $1", [staff]), 0);
  assert.equal(await count("select count(*) as n from auth_session where email = $1", [staff]), 0);
  // the look-alike workspace keeps everything
  assert.equal(await count("select count(*) as n from tenant where id = $1", [keep.tenantId]), 1);
  assert.equal(await count("select count(*) as n from lead where tenant_id = $1", [keep.tenantId]), 1);
  assert.equal(await count("select count(*) as n from app_user where email = $1", [keep.ownerEmail]), 1);
  // the API still works for the remaining workspace
  assert.equal((await h.call("GET", "/api/events", { token: keep.ownerToken })).status, 200);
  const again = await cleanupTestTenants({ adminUrl, db: DB, execute: true, log: () => {} });
  assert.ok(!again.tenants.some((t) => t.id === target.tenantId), "idempotent");
});
