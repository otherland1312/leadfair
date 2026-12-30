// @relation(TST-073, REQ-NF-046, scope=file)
// The PowerSync sync rules are a subset of RLS + policy. For a role x event
// matrix, the rows a device would receive (sync-rule queries evaluated for the API-issued token,
// run as the PowerSync source role on the sync database, which reads every row via its policy) are compared with what the same
// login may read through the API (RLS + policy). 0 extra rows; managers get the full set.
// The live PowerSync service is checked against the same expectation in tests/powersync/.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice, syncTokenFor } from "../helpers/sync.ts";
import { openSyncSource, type SyncSource } from "../helpers/sync-source.ts";
import { decodeClaims, loadRules, syncedRows } from "../helpers/sync-rules.ts";

let h: Harness;
let syncDb: SyncSource;
let role: string;
type Login = { name: string; token: string; manager: boolean };
const logins: Login[] = [];
let T1: Awaited<ReturnType<Harness["workspace"]>> & { e2: string };
let T2: Awaited<ReturnType<Harness["workspace"]>>;
const tombstoned: string[] = [];

before(async () => {
  h = await harness();
  const t1 = await h.workspace("Matrix");
  const e2 = await h.call("POST", "/api/events", {
    token: t1.ownerToken,
    body: { slug: "second", name: "Second Show", questionnaire: { id: "q2", title: "Q2", questions: [] } },
  });
  T1 = { ...t1, e2: e2.json.id };
  T2 = await h.workspace("Other");
  const member = async (role: string, eventScopes: string[] | null) => {
    const email = `${role}-${Math.random().toString(36).slice(2, 8)}@matrix.test`;
    assert.equal(
      (await h.call("POST", "/api/members", { token: T1.ownerToken, body: { email, role, eventScopes } })).status,
      201,
    );
    return h.login(email, false);
  };
  const staffE1 = await member("booth_staff", [T1.eventId]);
  const staffBoth = await member("booth_staff", [T1.eventId, T1.e2]);
  const managerE1 = await member("event_manager", [T1.eventId]);
  const viewer = await member("viewer", null);
  const keyE2 = (
    await h.call("POST", "/api/api-keys", {
      token: T1.ownerToken,
      body: { name: "e2 device", scopes: ["event.read", "lead.capture", "lead.read"], eventScopes: [T1.e2] },
    })
  ).json.key as string;
  logins.push(
    { name: "owner", token: T1.ownerToken, manager: true },
    { name: "event_manager[E1]", token: managerE1, manager: true },
    { name: "booth_staff[E1]", token: staffE1, manager: false },
    { name: "booth_staff[E1,E2]", token: staffBoth, manager: false },
    { name: "viewer", token: viewer, manager: false },
    { name: "device key (all events)", token: T1.deviceKey, manager: false },
    { name: "device key [E2]", token: keyE2, manager: false },
    { name: "other tenant owner", token: T2.ownerToken, manager: true },
  );
  // leads written through the sync write path by different principals and events
  const write = async (token: string, eventId: string, n: number) => {
    const d = new TestDevice();
    const ms = Array.from({ length: n }, (_, i) =>
      d.create(eventId, { contact: { lastName: `L${i}`, company: "Matrix AG" } }),
    );
    const r = await d.send(h, token, ms);
    assert.equal(r.json.applied.length, n, r.text);
    return ms.map((m) => m.id);
  };
  await write(staffE1, T1.eventId, 3);
  await write(staffBoth, T1.e2, 2);
  await write(staffBoth, T1.eventId, 1);
  await write(T1.deviceKey, T1.eventId, 2);
  await write(keyE2, T1.e2, 2);
  await write(T2.deviceKey, T2.eventId, 3);
  // a tombstoned lead leaves every bucket
  const d = new TestDevice();
  const [gone] = await write(staffE1, T1.eventId, 1);
  await d.send(h, staffE1, [d.edit(gone!, { deletedAt: new Date().toISOString() })]);
  tombstoned.push(gone!);
  syncDb = await openSyncSource();
  role =
    syncDb.mode === "sync-db"
      ? "leadfair_ps_source on the sync database"
      : "postgres on the main database (no sync database)";
});
after(async () => {
  await syncDb?.end();
  await h?.stop();
});

// @relation(TST-073, REQ-NF-046, scope=range_start)
describe("sync rules are a subset of RLS + policy", () => {
  test("the rules use only token-derived parameters (no client-chosen buckets)", () => {
    for (const [name, def] of Object.entries(loadRules())) {
      assert.match(def.parameters, /request\.jwt\(\) ->> 'tid' AS tenant_id/, `${name} is not tenant-keyed`);
      assert.doesNotMatch(def.parameters, /request\.parameters\(\)/, `${name} lets the client choose parameters`);
      for (const q of def.data)
        assert.match(q, /tenant_id = bucket\.tenant_id/, `${name} data query is not tenant-scoped`);
      for (const q of def.data) assert.doesNotMatch(q, /card_image/, "card images are never downloaded");
    }
  });

  test("role x event matrix: synced rows are a subset of the API-visible rows (queries run as the replication role)", async () => {
    assert.ok(role);
    for (const l of logins) {
      const tok = await syncTokenFor(h, l.token);
      assert.equal(tok.status, 200, `${l.name}: ${tok.text}`);
      const claims = decodeClaims(tok.json.token);
      const synced = await syncedRows(syncDb, claims);
      const apiLeads = new Map(
        ((await h.call("GET", "/api/leads", { token: l.token })).json as any[]).map((x) => [x.id, x]),
      );
      const apiEvents = new Set(
        ((await h.call("GET", "/api/events", { token: l.token })).json as any[]).map((x) => x.id),
      );
      const sLeads = synced.get("leads") ?? new Map();
      const sEvents = synced.get("events") ?? new Map();
      const extraLeads = [...sLeads.keys()].filter((id) => !apiLeads.has(id));
      const extraEvents = [...sEvents.keys()].filter((id) => !apiEvents.has(id));
      assert.deepEqual(extraLeads, [], `${l.name}: leads outside RLS/policy`);
      assert.deepEqual(extraEvents, [], `${l.name}: events outside RLS/policy`);
      for (const r of [...sLeads.values(), ...sEvents.values()])
        assert.equal(r.tenant_id, claims.tid, `${l.name}: foreign tenant row`);
      for (const id of tombstoned) assert.ok(!sLeads.has(id), `${l.name}: tombstoned lead synced`);
      if (l.manager) {
        assert.deepEqual(
          [...sLeads.keys()].sort(),
          [...apiLeads.keys()].sort(),
          `${l.name}: managers get every visible lead`,
        );
      } else {
        const own = await h.db.read(claims.tid, (q) =>
          q.query(
            "select id from lead where tenant_id = $1 and captured_by_principal = $2 and event_id = any($3::uuid[]) and deleted_at is null",
            [claims.tid, claims.sub, claims.evs],
          ),
        );
        assert.deepEqual(
          [...sLeads.keys()].sort(),
          own.rows.map((r) => r.id).sort(),
          `${l.name}: exactly the own leads of the events in scope`,
        );
      }
    }
  });

  test("booth staff receive exactly their own leads of their events; a scoped device key only its event", async () => {
    const staff = logins.find((l) => l.name === "booth_staff[E1]")!;
    const claims = decodeClaims((await syncTokenFor(h, staff.token)).json.token);
    assert.deepEqual(claims.evs, [T1.eventId]);
    assert.deepEqual(claims.mevs, []);
    const leads = (await syncedRows(syncDb, claims)).get("leads")!;
    assert.equal(leads.size, 3, "3 own leads in E1 (the tombstoned one is gone)");
    const key = logins.find((l) => l.name === "device key [E2]")!;
    const kc = decodeClaims((await syncTokenFor(h, key.token)).json.token);
    const kLeads = (await syncedRows(syncDb, kc)).get("leads")!;
    assert.equal(kLeads.size, 2);
    for (const r of kLeads.values()) assert.equal(r.event_id, T1.e2);
  });

  test("the other tenant's token sees none of tenant 1, and the viewer (no capture) gets no leads", async () => {
    const other = decodeClaims((await syncTokenFor(h, T2.ownerToken)).json.token);
    const rows = await syncedRows(syncDb, other);
    for (const t of rows.values()) for (const r of t.values()) assert.equal(r.tenant_id, T2.tenantId);
    const viewer = decodeClaims((await syncTokenFor(h, logins.find((l) => l.name === "viewer")!.token)).json.token);
    assert.equal((await syncedRows(syncDb, viewer)).get("leads")?.size ?? 0, 0);
  });
});
// @relation(TST-073, REQ-NF-046, scope=range_end)
