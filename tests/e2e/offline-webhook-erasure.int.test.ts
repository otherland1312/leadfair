// @relation(REQ-F-035, REQ-F-037, REQ-F-080, REQ-F-081, REQ-F-102, REQ-NF-046, scope=file)
// Sync, webhooks and erasure in one flow: a lead captured offline on a device is uploaded
// later (sync path), reaches the device buckets through the sync database `<db>_sync` (as the
// PowerSync source role), fires a /v1 webhook and lands in a /v1 export file; the DSAR access
// export contains the lead, the export file and the webhook notification; erasure then removes
// it from the main database, from both copies of the device projection, from the export files and
// from the webhook outbox and delivery log, and nothing about it is sent afterwards.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice, syncTokenFor } from "../helpers/sync.ts";
import { decodeClaims, syncedRows } from "../helpers/sync-rules.ts";
import { openSyncSource, type SyncSource } from "../helpers/sync-source.ts";
import { Receiver } from "../helpers/webhooks.ts";

let h: Harness;
let rx: Receiver;
let src: SyncSource;
before(async () => {
  h = await harness();
  rx = await new Receiver().start();
  src = await openSyncSource();
});
after(async () => {
  await src?.end();
  await rx?.stop();
  await h?.stop();
});

describe("offline capture -> sync database -> webhook -> DSAR export -> erasure everywhere", () => {
  const tag = randomUUID().slice(0, 6);
  const contact = {
    firstName: "Ilka",
    lastName: `Offlinova${tag}`,
    email: `ilka.${tag}@offline.test`,
    company: `Offlinefirm${tag} GmbH`,
  };
  const markers = [contact.lastName, contact.email, `Offlinefirm${tag}`];
  let ws: Awaited<ReturnType<Harness["workspace"]>>;
  let leadId = "";
  let webhookId = "";
  let exportId = "";

  before(async () => {
    ws = await h.workspace("Offerase");
    const sub = await h.call("POST", "/v1/webhooks", {
      token: ws.ownerToken,
      body: { url: rx.url, eventTypes: ["lead.created", "lead.completed"], description: "e2e hook" },
    });
    assert.equal(sub.status, 201, sub.text);
    webhookId = sub.json.id;
    await h.until(
      async () => (await h.call("GET", `/v1/webhooks/${webhookId}`, { token: ws.ownerToken })).json.status === "active",
    );
  });

  test("an offline capture syncs through the sync database and fires the webhook", async () => {
    // offline: the device writes the create and a later edit into its queue, then comes online
    const d = new TestDevice();
    const create = d.create(ws.eventId, { source: "manual", contact, completed: true });
    const edit = d.edit(create.id, { notes: `met at the booth ${tag}` });
    leadId = create.id;
    const up = await d.send(h, ws.deviceKey, [create, edit]);
    assert.equal(up.status, 200, up.text);
    assert.equal(up.json.applied.length, 2);

    // the sync database (what PowerSync replicates) holds the lead, and the manager's buckets carry it
    assert.equal(src.mode, "sync-db", "the test database has its sync database (reset-test-db.ts)");
    const claims = decodeClaims((await syncTokenFor(h, ws.ownerToken)).json.token);
    const rows = (await syncedRows(src, claims)).get("leads") ?? new Map();
    assert.ok(rows.has(leadId), "the lead reaches the device buckets from <db>_sync");
    assert.equal(rows.get(leadId)!.last_name, contact.lastName);

    // the webhook: thin payload, signed, delivered and logged
    const got = await h.until(
      async () => rx.received.find((r) => r.json?.type === "lead.created" && r.json?.data?.leadId === leadId) ?? null,
    );
    assert.ok(got, "lead.created received");
    for (const m of markers) assert.ok(!got!.body.includes(m), "thin payload: no contact values");
    const log = await h.until(async () => {
      const d2 = (await h.call("GET", `/v1/webhooks/${webhookId}/deliveries?limit=200`, { token: ws.ownerToken })).json
        .data as any[];
      return d2.filter((x) => x.status === "succeeded").length >= 2 ? d2 : null;
    });
    assert.ok(log!.length >= 2, "lead.created + lead.completed in the delivery log");

    // a /v1 export file that holds the lead
    const e = await h.call("POST", "/v1/exports", {
      token: ws.ownerToken,
      body: { format: "csv", eventId: ws.eventId },
      headers: { "idempotency-key": `e2e-${tag}` },
    });
    assert.equal(e.status, 202, e.text);
    exportId = e.json.id;
    await h.until(
      async () => (await h.call("GET", `/v1/exports/${exportId}`, { token: ws.ownerToken })).json.status === "ready",
    );
  });

  const bound = () => ({
    leadIds: [leadId],
    subject: { email: contact.email },
    verification: { method: "email_reply", reference: "e2e" },
  });

  test("the DSAR access export contains the lead, the export file and the webhook notifications", async () => {
    const exp = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: { kind: "access", ...bound() },
    });
    assert.equal(exp.status, 200, exp.text);
    assert.deepEqual(
      exp.json.leads.map((l: any) => l.id),
      [leadId],
    );
    assert.equal(exp.json.leads[0].contact.email, contact.email);
    assert.ok(
      exp.json.apiExports.some((x: any) => x.id === exportId),
      "the /v1 export file is listed",
    );
    const hooks = exp.json.webhookDeliveries as any[];
    assert.deepEqual(new Set(hooks.map((x) => x.event_type)), new Set(["lead.created", "lead.completed"]));
    assert.ok(hooks.every((x) => x.endpoint === rx.url && x.lead_id === leadId));
  });

  test("erasure removes it from the main and the sync database, the export files and the webhook log", async () => {
    const r = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: { kind: "erasure", confirm: "ERASE", ...bound() },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.leads, 1);
    const before = rx.received.length;
    // public tables under the tenant's RLS context (FORCE RLS), schema sync as the owner
    const own = (sql: string) =>
      (sql.includes("sync.")
        ? h.owner.query(sql, [ws.tenantId, leadId])
        : h.db.read(ws.tenantId, (q) => q.query(sql, [ws.tenantId, leadId]))
      ).then((x) => x.rows[0]);

    // main database: a tombstone without values, no projection row
    const lead = await own("select contact, notes, deleted_at, erased_at from lead where tenant_id = $1 and id = $2");
    assert.ok(lead.deleted_at && lead.erased_at && Object.keys(lead.contact).length === 0 && lead.notes === null);
    assert.equal(
      (await own("select count(*)::int as n from sync.lead_v where tenant_id = $1 and id = $2")).n,
      0,
      "main sync.lead_v",
    );
    // sync database (after the feed caught up) and the device buckets computed from it
    assert.equal(
      (
        await src.query("select count(*)::int as n from sync.lead_v where tenant_id = $1 and id = $2", [
          ws.tenantId,
          leadId,
        ])
      ).rows[0].n,
      0,
      "<db>_sync sync.lead_v",
    );
    const claims = decodeClaims((await syncTokenFor(h, ws.ownerToken)).json.token);
    assert.ok(
      !((await syncedRows(src, claims)).get("leads") ?? new Map()).has(leadId),
      "gone from every device bucket",
    );
    // export files that held it
    assert.equal(
      (await own("select count(*)::int as n from api_export where tenant_id = $1 and $2 = any(lead_ids)")).n,
      0,
      "api_export",
    );
    assert.equal((await h.call("GET", `/v1/exports/${exportId}`, { token: ws.ownerToken })).status, 404);
    // webhook outbox, deliveries and attempts of the lead's events
    assert.equal(
      (await own("select count(*)::int as n from outbox_event where tenant_id = $1 and aggregate_id = $2::text")).n,
      0,
      "outbox_event",
    );
    assert.equal(
      (
        await own(
          "select count(*)::int as n from webhook_delivery d join outbox_event o on o.tenant_id = d.tenant_id and o.id = d.outbox_id where d.tenant_id = $1 and o.aggregate_id = $2::text",
        )
      ).n,
      0,
      "webhook_delivery",
    );
    const left = (await h.call("GET", `/v1/webhooks/${webhookId}/deliveries?limit=200`, { token: ws.ownerToken })).json
      .data as any[];
    assert.deepEqual(left, [], "the delivery log holds nothing about the erased lead");
    assert.equal(
      (
        await own(
          "select count(*)::int as n from webhook_attempt a where a.tenant_id = $1 and $2::uuid is not null and not exists (select 1 from webhook_delivery d where d.tenant_id = a.tenant_id and d.id = a.delivery_id)",
        )
      ).n,
      0,
      "no orphaned attempts",
    );

    // no value of the subject in any row of the tenant (main DB tables, both projections)
    const hits: string[] = [];
    const tables = (
      await h.owner.query(
        "select n.nspname || '.' || c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'sync') and c.relkind = 'r' and exists (select 1 from information_schema.columns k where k.table_schema = n.nspname and k.table_name = c.relname and k.column_name = 'tenant_id')",
      )
    ).rows.map((x) => x.t as string);
    for (const t of tables) {
      const sql = `select row_to_json(x)::text as j from ${t} x where tenant_id = $1`;
      const rows = t.startsWith("sync.")
        ? (await h.owner.query(sql, [ws.tenantId])).rows
        : (await h.db.read(ws.tenantId, (q) => q.query(sql, [ws.tenantId]))).rows;
      for (const row of rows) for (const m of markers) if (String(row.j).includes(m)) hits.push(`${t}: ${m}`);
    }
    for (const row of (
      await src.query("select row_to_json(x)::text as j from sync.lead_v x where tenant_id = $1", [ws.tenantId])
    ).rows)
      for (const m of markers) if (String(row.j).includes(m)) hits.push(`<db>_sync: ${m}`);
    assert.deepEqual(hits, []);

    // nothing about it is sent later (the maintenance sweeper finds no open delivery to re-enqueue)
    await h.maintenance();
    await new Promise((res) => setTimeout(res, 500));
    assert.equal(
      rx.received.filter((x) => x.json?.data?.leadId === leadId).length,
      rx.received.slice(0, before).filter((x) => x.json?.data?.leadId === leadId).length,
    );
  });
});
