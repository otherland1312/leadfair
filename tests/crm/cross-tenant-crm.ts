// @relation(TST-070, scope=file)
// Part for the CRM push: fixture rows in the 0750 / 0751 tables for both tenants and a cross-tenant
// probe per new route (used by tests/security/cross-tenant.int.test.ts).
import assert from "node:assert/strict";
import type { Harness } from "../helpers/harness.ts";

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Probe = (ctx: { route: string }) => Promise<void>;
export type CrmFixture = { incidentId: string; ruleId: string; leadId: string; ownerUserId: string };

/** one row in every CRM push table: an (open) incident, health, a written-value hash, a routing rule, a digest */
export async function crmFixture(h: Harness, ws: Ws, leadId: string, who: string): Promise<CrmFixture> {
  return h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
    const owner = (
      await tx.q("select user_id from membership where tenant_id = $1 and role = 'owner' limit 1", [ws.tenantId])
    ).rows[0].user_id as string;
    const incidentId = (
      await tx.q(
        "insert into crm_incident (tenant_id, integration_key, cause, error_code, started_at, closed_at) values ($1, $2, 'unavailable', 'HTTP_503', now() - interval '5 minutes', now()) returning id",
        [ws.tenantId, `${who}-fixture`],
      )
    ).rows[0].id as string;
    await tx.q(
      "insert into crm_health (tenant_id, integration_key, last_ok_at) values ($1, $2, now()) on conflict do nothing",
      [ws.tenantId, `${who}-fixture`],
    );
    await tx.q(
      "insert into crm_written (tenant_id, integration_key, remote_object, remote_id, target, value_hash, lead_id) values ($1, $2, 'contact', $3, 'email', repeat('a', 32), $4) on conflict do nothing",
      [ws.tenantId, `${who}-fixture`, `${who}-remote`, leadId],
    );
    const ruleId = (
      await tx.q(
        "insert into routing_rule (tenant_id, event_id, kind, match, owner_user_id, created_by) values ($1, $2, 'key_account', $3, $4, 'test') returning id",
        [ws.tenantId, ws.eventId, { names: [`${who.toLowerCase()} keyaccount`], domains: [] }, owner],
      )
    ).rows[0].id as string;
    await tx.q(
      "insert into owner_digest (tenant_id, user_id, day, conversations) values ($1, $2, current_date, 1) on conflict do nothing",
      [ws.tenantId, owner],
    );
    return { incidentId, ruleId, leadId, ownerUserId: owner };
  });
}

export function crmProbes(
  getH: () => Harness,
  get: () => { A: Ws & { crm: CrmFixture }; B: Ws & { crm: CrmFixture } },
  noMarkers: (label: string, text: string) => void,
): Record<string, Probe> {
  const h = new Proxy({}, { get: (_t, k) => (getH() as any)[k] }) as Harness;
  return {
    "GET /api/crm/incidents": async () => {
      const { A, B } = get();
      const r = await h.call("GET", "/api/crm/incidents?status=all", { token: A.ownerToken });
      assert.equal(r.status, 200);
      noMarkers("incidents", r.text);
      assert.ok(!r.text.includes(B.crm.incidentId));
    },
    "GET /api/leads/:id/crm": async () => {
      const { A, B } = get();
      assert.equal((await h.call("GET", `/api/leads/${B.crm.leadId}/crm`, { token: A.ownerToken })).status, 404);
    },
    "POST /api/sync-errors/:leadId/fix": async () => {
      const { A, B } = get();
      assert.equal(
        (
          await h.call("POST", `/api/sync-errors/${B.crm.leadId}/fix`, {
            token: A.ownerToken,
            body: { field: "LeadSource", value: "Web" },
          })
        ).status,
        404,
      );
    },
    "GET /api/routing-rules": async () => {
      const { A, B } = get();
      const own = await h.call("GET", `/api/routing-rules?event=${A.eventId}`, { token: A.ownerToken });
      assert.equal(own.status, 200);
      noMarkers("routing rules", own.text);
      assert.ok(!own.text.includes(B.crm.ruleId));
      const foreign = await h.call("GET", `/api/routing-rules?event=${B.eventId}`, { token: A.ownerToken });
      assert.ok(!foreign.text.includes(B.crm.ruleId), "a foreign event id shows no foreign rule");
    },
    "PUT /api/routing-rules": async () => {
      const { A, B } = get();
      const r = await h.call("PUT", "/api/routing-rules", {
        token: A.ownerToken,
        body: { eventId: B.eventId, rules: [] },
      });
      assert.equal(r.status, 404, "a foreign event is not found");
      const r2 = await h.call("PUT", "/api/routing-rules", {
        token: A.ownerToken,
        body: { eventId: A.eventId, rules: [{ kind: "country", countries: ["DE"], ownerUserId: B.crm.ownerUserId }] },
      });
      assert.equal(r2.status, 422, "a member of another workspace is no owner here");
      assert.equal(
        (
          await h.db.read(B.tenantId, (q) =>
            q.query("select count(*)::int as n from routing_rule where id = $1", [B.crm.ruleId]),
          )
        ).rows[0].n,
        1,
        "B's rules untouched",
      );
    },
    // the routing fallback of a foreign event is neither readable nor settable
    "GET /api/routing/settings": async () => {
      const { A, B } = get();
      assert.equal(
        (await h.call("GET", `/api/routing/settings?event=${A.eventId}`, { token: A.ownerToken })).status,
        200,
      );
      assert.ok(
        [403, 404].includes(
          (await h.call("GET", `/api/routing/settings?event=${B.eventId}`, { token: A.ownerToken })).status,
        ),
      );
    },
    // the dev outage switch acts on the caller's own workspace only
    "POST /api/dev/fake-crm/outage": async () => {
      const { A, B } = get();
      assert.equal(
        (await h.call("POST", "/api/dev/fake-crm/outage", { token: A.ownerToken, body: { down: 503 } })).status,
        200,
      );
      assert.equal(h.fakeCrm(B.tenantId).down, null, "B's CRM untouched");
      assert.equal(
        (await h.call("POST", "/api/dev/fake-crm/outage", { token: A.ownerToken, body: { down: null } })).status,
        200,
      );
    },
    "GET /api/routing/needs-owner": async () => {
      const { A } = get();
      // A's own conversations may carry ids the collision probes copied from B on purpose: strip A's ids
      const own = (
        await h.db.read(A.tenantId, (q) => q.query("select id from lead where tenant_id = $1", [A.tenantId]))
      ).rows.map((r) => r.id as string);
      let text = (await h.call("GET", "/api/routing/needs-owner", { token: A.ownerToken })).text;
      for (const id of own) text = text.replaceAll(id, "");
      noMarkers("needs owner", text);
    },
    "POST /api/leads/:id/owner": async () => {
      const { A, B } = get();
      assert.equal(
        (
          await h.call("POST", `/api/leads/${B.crm.leadId}/owner`, {
            token: A.ownerToken,
            body: { ownerUserId: A.crm.ownerUserId },
          })
        ).status,
        404,
      );
      const o = (
        await h.db.read(B.tenantId, (q) => q.query("select owner_user_id from lead where id = $1", [B.crm.leadId]))
      ).rows[0];
      assert.notEqual(o?.owner_user_id, A.crm.ownerUserId);
    },
  };
}
