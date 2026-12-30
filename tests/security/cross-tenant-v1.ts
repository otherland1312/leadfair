// @relation(TST-070, REQ-NF-043, scope=file)
// For the open platform (/v1, webhooks): fixture rows in every new table and an isolation
// probe for every /v1 route (and the OAuth metadata route). Imported by cross-tenant.int.test.ts,
// whose route-inventory check fails when a route has no probe.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Harness } from "../helpers/harness.ts";
import type { Receiver } from "../helpers/webhooks.ts";

export interface V1Fixture {
  /** target of the id-collision probe (A creates its own row with this id) */
  leadId: string;
  /** a lead no probe ever collides with */
  privateLeadId: string;
  webhookId: string;
  secret: string;
  deliveryId: string;
  exportId: string;
  questionnaireId: string;
  keyId: string;
  key: string;
}

type Ws = { tenantId: string; ownerToken: string; deviceKey: string; eventId: string };

/** Rows in webhook_subscription, webhook_secret, webhook_delivery, webhook_attempt, api_idempotency, api_export (+ outbox event ids). */
export async function v1Fixture(h: Harness, ws: Ws, rx: Receiver, label: string): Promise<V1Fixture> {
  const sub = await h.call("POST", "/v1/webhooks", {
    token: ws.ownerToken,
    body: { url: rx.url, eventTypes: ["lead.created", "export.ready"], description: `${label} hook` },
  });
  assert.equal(sub.status, 201, sub.text);
  const lead = await h.call("POST", "/v1/leads", {
    token: ws.deviceKey,
    body: { eventId: ws.eventId, contact: { lastName: `V1${label}`, email: `v1-${label.toLowerCase()}@x.test` } },
    headers: { "idempotency-key": `fx-${label}` },
  });
  assert.equal(lead.status, 201, lead.text);
  // consent comes from the booth only: the private lead with consent is a device upload
  const privLead = h.lead(ws.eventId, {
    completedAt: undefined,
    contact: { lastName: `V1Private${label}` },
    consent: { marketingEmail: true, capturedAt: new Date().toISOString(), noticeVersion: "v1" },
  });
  const privPut = await h.call("PUT", `/api/leads/${privLead.id}`, { token: ws.deviceKey, body: privLead });
  assert.equal(privPut.status, 200, privPut.text);
  const priv = { json: { id: privLead.id } };
  // a retired secret (webhook_secret row)
  assert.equal(
    (
      await h.call("POST", `/v1/webhooks/${sub.json.id}/rotate-secret`, {
        token: ws.ownerToken,
        body: { overlapSeconds: 3600 },
      })
    ).status,
    200,
  );
  const exp = await h.call("POST", "/v1/exports", {
    token: ws.deviceKey,
    body: { format: "csv" },
    headers: { "idempotency-key": `fx-exp-${label}` },
  });
  assert.equal(exp.status, 202, exp.text);
  const deliveries = await h.until(async () => {
    const d = (await h.call("GET", `/v1/webhooks/${sub.json.id}/deliveries`, { token: ws.ownerToken })).json
      .data as any[];
    return d.length >= 2 && d.every((x) => x.status === "succeeded") ? d : null;
  });
  const ev = (await h.call("GET", `/v1/events/${ws.eventId}`, { token: ws.deviceKey })).json;
  const key = await h.call("POST", "/api/api-keys", {
    token: ws.ownerToken,
    body: {
      name: `v1 ${label}`,
      scopes: [
        "tenant.read",
        "event.read",
        "lead.capture",
        "lead.read",
        "lead.export",
        "webhook.read",
        "webhook.manage",
      ],
    },
  });
  return {
    leadId: lead.json.id,
    privateLeadId: priv.json.id,
    webhookId: sub.json.id,
    secret: sub.json.secret,
    deliveryId: deliveries!.find((d: any) => d.eventType === "lead.created").id,
    exportId: exp.json.id,
    questionnaireId: ev.questionnaireId,
    keyId: key.json.id,
    key: key.json.key,
  };
}

export const v1Markers = (f: V1Fixture) => [
  f.privateLeadId,
  f.webhookId,
  f.secret,
  f.deliveryId,
  f.exportId,
  f.questionnaireId,
  f.keyId,
];

type Probe = () => Promise<void>;

export function v1Probes(
  getH: () => Harness,
  get: () => { A: Ws & { v1: V1Fixture }; B: Ws & { v1: V1Fixture } },
  noMarkers: (label: string, text: string) => void,
): Record<string, Probe> {
  // the harness is created in the suite's before(): resolve it at probe time
  const h = new Proxy({}, { get: (_t, k) => (getH() as any)[k] }) as Harness;
  const tokens = () => {
    const { A } = get();
    return [A.ownerToken, A.v1.key];
  };
  const p404 = async (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    for (const token of tokens()) {
      const r = await h.call(method, path, {
        token,
        ...(body !== undefined ? { body } : {}),
        ...(headers ? { headers } : {}),
      });
      assert.equal(r.status, 404, `${method} ${path}: ${r.status} ${r.text}`);
      noMarkers(`${method} ${path}`, r.text.replace(path, ""));
    }
  };
  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
  return {
    "GET /v1/openapi.json": async () => noMarkers("openapi", (await h.call("GET", "/v1/openapi.json")).text),
    "GET /v1/docs": async () => noMarkers("docs", (await h.call("GET", "/v1/docs")).text),
    "GET /.well-known/oauth-authorization-server": async () =>
      noMarkers("oauth metadata", (await h.call("GET", "/.well-known/oauth-authorization-server")).text),
    "POST /v1/oauth/token": async () => {
      const { A, B } = get();
      // A's client id with B's key, and B's client id with A's key: both refused
      for (const [id, key] of [
        [A.v1.keyId, B.v1.key],
        [B.v1.keyId, A.v1.key],
      ]) {
        const r = await h.app.request("/v1/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form({ grant_type: "client_credentials", client_id: id!, client_secret: key! }),
        });
        assert.equal(r.status, 401);
      }
      const ok = (await (
        await h.app.request("/v1/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form({ grant_type: "client_credentials", client_id: A.v1.keyId, client_secret: A.v1.key }),
        })
      ).json()) as any;
      const claims = JSON.parse(Buffer.from(ok.access_token.slice(5).split(".")[1], "base64url").toString());
      assert.equal(claims.tid, A.tenantId);
      const viaToken = await h.call("GET", "/v1/leads?limit=200", { token: ok.access_token });
      assert.equal(viaToken.status, 200);
      noMarkers("leads via oauth token", viaToken.text);
      assert.equal(
        (await h.call("GET", "/v1/leads", { token: ok.access_token, headers: { "x-tenant-id": B.tenantId } })).status,
        403,
      );
    },
    "GET /v1/events": async () => {
      for (const token of tokens())
        noMarkers("v1 events", (await h.call("GET", "/v1/events?limit=200", { token })).text);
    },
    "POST /v1/events": async () => {
      const r = await h.call("POST", "/v1/events", {
        token: get().A.ownerToken,
        body: {
          slug: `v1-x-${randomUUID().slice(0, 6)}`,
          name: "A3",
          questionnaire: { id: "q", title: "t", questions: [] },
        },
      });
      assert.equal(r.status, 201);
      noMarkers("v1 create event", r.text);
    },
    "GET /v1/events/:eventId": async () => p404("GET", `/v1/events/${get().B.eventId}`),
    "GET /v1/questionnaires": async () => {
      for (const token of tokens())
        noMarkers("v1 questionnaires", (await h.call("GET", "/v1/questionnaires?limit=200", { token })).text);
    },
    "GET /v1/questionnaires/:questionnaireId": async () =>
      p404("GET", `/v1/questionnaires/${get().B.v1.questionnaireId}`),
    "GET /v1/leads": async () => {
      for (const token of tokens()) {
        noMarkers("v1 leads", (await h.call("GET", "/v1/leads?limit=200", { token })).text);
        assert.deepEqual((await h.call("GET", `/v1/leads?eventId=${get().B.eventId}`, { token })).json.data, []);
      }
    },
    "POST /v1/leads": async () => {
      const { A, B } = get();
      const intoB = await h.call("POST", "/v1/leads", {
        token: A.v1.key,
        body: { eventId: B.eventId },
        headers: { "idempotency-key": randomUUID() },
      });
      assert.equal(intoB.status, 422, "B's event is unknown in A");
      // same client id as B's lead: A's own row; B's untouched
      const collide = await h.call("POST", "/v1/leads", {
        token: A.v1.key,
        body: { id: B.v1.leadId, eventId: A.eventId, contact: { lastName: "Overwrite" } },
        headers: { "idempotency-key": randomUUID() },
      });
      assert.equal(collide.status, 201, collide.text);
      const bLead = await h.call("GET", `/v1/leads/${B.v1.leadId}`, { token: B.v1.key });
      assert.equal(bLead.json.contact.lastName, "V1Beta");
      // B's idempotency key used by A: an independent namespace (no replay of B's lead)
      const sameKey = await h.call("POST", "/v1/leads", {
        token: A.v1.key,
        body: { eventId: A.eventId },
        headers: { "idempotency-key": "fx-Beta" },
      });
      assert.equal(sameKey.status, 201);
      assert.notEqual(sameKey.json.id, B.v1.leadId);
    },
    "GET /v1/leads/:leadId": async () => p404("GET", `/v1/leads/${get().B.v1.privateLeadId}`),
    "PATCH /v1/leads/:leadId": async () => {
      const { B } = get();
      await p404("PATCH", `/v1/leads/${B.v1.privateLeadId}`, { notes: "x" }, { "if-match": "*" });
      assert.equal(
        (await h.call("GET", `/v1/leads/${B.v1.privateLeadId}`, { token: B.v1.key })).json.notes,
        null,
        "B's lead untouched",
      );
    },
    "GET /v1/leads/:leadId/consent": async () => p404("GET", `/v1/leads/${get().B.v1.privateLeadId}/consent`),
    "GET /v1/leads/:leadId/sync": async () => p404("GET", `/v1/leads/${get().B.v1.privateLeadId}/sync`),
    "POST /v1/exports": async () => {
      const r = await h.call("POST", "/v1/exports", {
        token: get().A.v1.key,
        body: { format: "csv", eventId: get().B.eventId },
      });
      assert.equal(r.status, 422);
      const own = await h.call("POST", "/v1/exports", { token: get().A.v1.key, body: { format: "vcf" } });
      assert.equal(own.status, 202);
      const ready = await h.until(async () => {
        const x = await h.call("GET", `/v1/exports/${own.json.id}`, { token: get().A.v1.key });
        return x.json.status === "ready" ? x : null;
      });
      noMarkers(
        "A's export file",
        (await h.call("GET", ready!.json.fileUrl, { token: get().A.v1.key })).text.replaceAll(get().B.v1.leadId, ""),
      );
    },
    "GET /v1/exports": async () => {
      for (const token of tokens())
        noMarkers("v1 exports", (await h.call("GET", "/v1/exports?limit=200", { token })).text);
    },
    "GET /v1/exports/:exportId": async () => p404("GET", `/v1/exports/${get().B.v1.exportId}`),
    "GET /v1/exports/:exportId/file": async () => p404("GET", `/v1/exports/${get().B.v1.exportId}/file`),
    "GET /v1/webhooks": async () => {
      for (const token of tokens())
        noMarkers("v1 webhooks", (await h.call("GET", "/v1/webhooks?limit=200", { token })).text);
    },
    "POST /v1/webhooks": async () => {
      const r = await h.call("POST", "/v1/webhooks", {
        token: get().A.ownerToken,
        body: { url: "http://127.0.0.1:9/x", eventTypes: ["lead.created"], eventIds: [get().B.eventId] },
      });
      assert.equal(r.status, 422, "B's event in eventIds is refused");
    },
    "GET /v1/webhooks/:webhookId": async () => p404("GET", `/v1/webhooks/${get().B.v1.webhookId}`),
    "PATCH /v1/webhooks/:webhookId": async () => {
      await p404("PATCH", `/v1/webhooks/${get().B.v1.webhookId}`, { url: "http://127.0.0.1:9/evil" });
      const b = await h.call("GET", `/v1/webhooks/${get().B.v1.webhookId}`, { token: get().B.ownerToken });
      assert.ok(!b.json.url.includes("evil"), "B's URL untouched");
    },
    "DELETE /v1/webhooks/:webhookId": async () => {
      await p404("DELETE", `/v1/webhooks/${get().B.v1.webhookId}`);
      assert.equal(
        (await h.call("GET", `/v1/webhooks/${get().B.v1.webhookId}`, { token: get().B.ownerToken })).status,
        200,
      );
    },
    "POST /v1/webhooks/:webhookId/rotate-secret": async () => {
      const before = await h.db.read(get().B.tenantId, (q) =>
        q.query("select secret from webhook_subscription where id = $1", [get().B.v1.webhookId]),
      );
      await p404("POST", `/v1/webhooks/${get().B.v1.webhookId}/rotate-secret`, {});
      const after = await h.db.read(get().B.tenantId, (q) =>
        q.query("select secret from webhook_subscription where id = $1", [get().B.v1.webhookId]),
      );
      assert.deepEqual(after.rows[0].secret, before.rows[0].secret);
    },
    "POST /v1/webhooks/:webhookId/verify": async () => {
      await p404("POST", `/v1/webhooks/${get().B.v1.webhookId}/verify`);
    },
    "GET /v1/webhooks/:webhookId/deliveries": async () =>
      p404("GET", `/v1/webhooks/${get().B.v1.webhookId}/deliveries`),
    "GET /v1/webhooks/:webhookId/deliveries/:deliveryId": async () => {
      await p404("GET", `/v1/webhooks/${get().B.v1.webhookId}/deliveries/${get().B.v1.deliveryId}`);
      // A's own subscription with B's delivery id
      await p404("GET", `/v1/webhooks/${get().A.v1.webhookId}/deliveries/${get().B.v1.deliveryId}`);
    },
    "POST /v1/webhooks/:webhookId/deliveries/:deliveryId/redeliver": async () => {
      await p404("POST", `/v1/webhooks/${get().B.v1.webhookId}/deliveries/${get().B.v1.deliveryId}/redeliver`);
      await p404("POST", `/v1/webhooks/${get().A.v1.webhookId}/deliveries/${get().B.v1.deliveryId}/redeliver`);
      const n = await h.db.read(get().B.tenantId, (q) =>
        q.query("select count(*)::int as n from webhook_delivery where redelivery_of is not null"),
      );
      assert.equal(n.rows[0].n, 0, "no redelivery was created in B");
    },
  };
}
