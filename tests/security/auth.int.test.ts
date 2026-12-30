// @relation(REQ-F-001, REQ-NF-045, REQ-F-097, scope=file)
// SPEC-20 through the HTTP API: sign-up, MFA for admin roles,
// roles + per-event scoping, API key scopes, expiry and revocation.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";

let h: Harness;
let w: Awaited<ReturnType<Harness["workspace"]>>;
let event2: string;
before(async () => {
  h = await harness();
  w = await h.workspace("Roles");
  event2 = (
    await h.call("POST", "/api/events", {
      token: w.ownerToken,
      body: { slug: "second", name: "Second", questionnaire: { id: "q", title: "t", questions: [] } },
    })
  ).json.id;
});
after(() => h.stop());

const member = async (role: string, eventScopes: string[] | null = null, mfa = true) => {
  const email = `${role}-${randomUUID().slice(0, 6)}@roles.test`;
  const r = await h.call("POST", "/api/members", { token: w.ownerToken, body: { email, role, eventScopes } });
  assert.equal(r.status, 201, r.text);
  return h.login(email, mfa);
};

// @relation(TST-001, REQ-F-001, scope=range_start)
test("self-serve sign-up creates an EU workspace usable at once, no vendor step", async () => {
  const t0 = Date.now();
  const token = await h.login(`newuser-${randomUUID().slice(0, 6)}@new.test`);
  const before = await h.call("GET", "/api/tenant", { token });
  assert.equal(before.status, 403, "identity without workspace has no tenant access");
  assert.deepEqual((await h.call("GET", "/api/me", { token })).json.memberships, []);
  const s = await h.call("POST", "/api/tenants", { token, body: { name: "Neu GmbH" } });
  assert.equal(s.status, 201);
  assert.equal(s.json.tenant.residency, "eu");
  const first = await h.call("GET", "/api/tenant", { token });
  assert.equal(first.status, 200);
  assert.equal(first.json.residency, "eu");
  assert.ok(Date.now() - t0 < 120_000, "first login within 120 s");
});
// @relation(TST-001, REQ-F-001, scope=range_end)

// @relation(TST-072, REQ-NF-045, scope=range_start)
test("owner/admin without MFA get 403 mfa_required; MFA login passes", async () => {
  const noMfaOwner = await h.login(w.ownerEmail, false);
  const r = await h.call("GET", "/api/members", { token: noMfaOwner });
  assert.deepEqual([r.status, r.json.error], [403, "mfa_required"]);
  const adminNoMfa = await member("admin", null, false);
  assert.equal((await h.call("GET", "/api/audit", { token: adminNoMfa })).json.error, "mfa_required");
  assert.equal((await h.call("GET", "/api/members", { token: w.ownerToken })).status, 200);
  const staffNoMfa = await member("booth_staff", null, false);
  assert.equal(
    (await h.call("GET", "/api/events", { token: staffNoMfa })).status,
    200,
    "MFA mandatory for admin roles only (MVP)",
  );
});
// @relation(TST-072, REQ-NF-045, scope=range_end)

// @relation(TST-045, REQ-F-097, scope=range_start)
test("booth staff scoped to one event: capture there only, sees only its leads", async () => {
  const staff = await member("booth_staff", [w.eventId]);
  const ok = h.lead(w.eventId);
  assert.equal((await h.call("PUT", `/api/leads/${ok.id}`, { token: staff, body: ok })).status, 200);
  const other = h.lead(event2, { answers: {} });
  const denied = await h.call("PUT", `/api/leads/${other.id}`, { token: staff, body: other });
  assert.deepEqual([denied.status, denied.json.reason], [403, "event_scope"]);
  const inOther = h.lead(event2, { answers: {} });
  await h.call("PUT", `/api/leads/${inOther.id}`, { token: w.ownerToken, body: inOther });
  const seen = (await h.call("GET", "/api/leads", { token: staff })).json as any[];
  assert.ok(seen.every((l) => l.eventId === w.eventId));
  assert.equal(
    (await h.call("GET", `/api/leads/${inOther.id}/log`, { token: staff })).status,
    404,
    "out-of-scope lead is invisible",
  );
  assert.deepEqual(
    ((await h.call("GET", "/api/events", { token: staff })).json as any[]).map((e) => e.id),
    [w.eventId],
  );
  // Re-PUT of an out-of-scope lead id must not overwrite it.
  const hijack = await h.call("PUT", `/api/leads/${inOther.id}`, {
    token: staff,
    body: { ...inOther, eventId: w.eventId, completedAt: undefined },
  });
  assert.equal(hijack.status, 404);
});
// @relation(TST-045, REQ-F-097, scope=range_end)

// @relation(TST-045, REQ-F-097, scope=range_start)
test("role gates through the API", async () => {
  const viewer = await member("viewer");
  const l = h.lead(w.eventId);
  assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: viewer, body: l })).json.reason, "role");
  assert.equal((await h.call("GET", "/api/leads", { token: viewer })).status, 200);
  const staff = await member("booth_staff");
  assert.equal((await h.call("GET", "/api/audit", { token: staff })).status, 403);
  assert.equal(
    (await h.call("POST", "/api/api-keys", { token: staff, body: { name: "x", scopes: ["lead.read"] } })).status,
    403,
  );
  const manager = await member("event_manager");
  assert.equal(
    (
      await h.call("POST", "/api/events", {
        token: manager,
        body: { slug: "mgr", name: "M", questionnaire: { id: "q", title: "t", questions: [] } },
      })
    ).status,
    201,
  );
  assert.equal(
    (await h.call("POST", "/api/members", { token: manager, body: { email: "x@roles.test", role: "viewer" } })).status,
    403,
  );
  const admin = await member("admin");
  assert.equal(
    (await h.call("POST", "/api/members", { token: admin, body: { email: "x2@roles.test", role: "owner" } })).json
      .action,
    "member.manage_owner",
    "only an owner grants owner",
  );
  assert.equal(
    (await h.call("POST", "/api/members", { token: admin, body: { email: w.ownerEmail, role: "viewer" } })).status,
    403,
    "admin cannot demote an owner",
  );
});
// @relation(TST-045, REQ-F-097, scope=range_end)

test("SPEC-20 API keys: scope-limited, revocable, expiring; X-Tenant-Id cannot switch tenants", async () => {
  const k = (
    await h.call("POST", "/api/api-keys", {
      token: w.ownerToken,
      body: { name: "ro", scopes: ["lead.read", "event.read"] },
    })
  ).json;
  assert.equal((await h.call("GET", "/api/leads", { token: k.key })).status, 200);
  const l = h.lead(w.eventId);
  assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: k.key, body: l })).json.reason, "key_scope");
  assert.equal(
    (await h.call("POST", "/api/api-keys", { token: w.ownerToken, body: { name: "bad", scopes: ["audit.read"] } }))
      .status,
    400,
    "keys cannot get admin scopes",
  );
  assert.equal((await h.call("DELETE", `/api/api-keys/${k.id}`, { token: w.ownerToken })).status, 200);
  assert.equal((await h.call("GET", "/api/leads", { token: k.key })).status, 401, "revoked");
  const e = (
    await h.call("POST", "/api/api-keys", { token: w.ownerToken, body: { name: "exp", scopes: ["lead.read"] } })
  ).json;
  await h.db.command({ tenantId: w.tenantId, actor: { type: "system", id: "t" } }, (tx) =>
    tx.q(
      "update api_key set created_at = now() - interval '2 days', expires_at = now() - interval '1 second' where id = $1",
      [e.id],
    ),
  );
  assert.equal((await h.call("GET", "/api/leads", { token: e.key })).status, 401, "expired");
  assert.equal(
    (await h.call("GET", "/api/leads", { token: w.deviceKey, headers: { "x-tenant-id": randomUUID() } })).status,
    403,
  );
  assert.equal(
    (await h.call("GET", "/api/leads", { token: `${w.ownerToken.slice(0, -4)}AAAA` })).status,
    401,
    "tampered token",
  );
  assert.equal((await h.call("GET", "/api/leads")).status, 401, "anonymous");
  const keys = (await h.call("GET", "/api/api-keys", { token: w.ownerToken })).text;
  assert.ok(!keys.includes(k.key) && !keys.includes("secret_hash"), "list never shows secrets or hashes");
});
