// @relation(TST-073, REQ-NF-046, REQ-F-037, scope=file)
// Live check of the self-hosted PowerSync service with the real sync rules, against the dev
// database (PowerSync holds a replication slot on it, so it cannot be the recreated test database).
//   pnpm db:setup && pnpm sync:setup && pnpm test:powersync
// Starts its own PowerSync instance from zero (tests/helpers/powersync.ts); POWERSYNC_FRESH=0 runs
// against the one at POWERSYNC_URL (docker compose up -d powersync) instead.
// Reads the PowerSync HTTP sync stream (NDJSON) the way the client SDK does, until the first
// checkpoint is complete, and checks what each login receives. live;
// CRM status reaches the device through the read path.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice, syncTokenFor } from "../helpers/sync.ts";
import {
  eventually,
  freshPowerSync,
  powerSyncUnavailable,
  stream as streamAt,
  type PowerSyncInstance,
} from "../helpers/powersync.ts";

const DEV_DB = process.env.LEADFAIR_DB ?? "leadfair";

let h: Harness;
let reachable = false;
let why: string | null = null;
let ps: PowerSyncInstance | undefined;
const stream = (token: string) => streamAt(ps!.url, token);
let T1: Awaited<ReturnType<Harness["workspace"]>>;
let T2: Awaited<ReturnType<Harness["workspace"]>>;
let staffToken: string;
const own: string[] = [];
const colleague: string[] = [];

before(async () => {
  why = await powerSyncUnavailable();
  reachable = !why;
  if (!reachable) return;
  h = await harness({ database: DEV_DB });
  const tag = randomUUID().slice(0, 6);
  T1 = await h.workspace(`PsLive${tag}`);
  T2 = await h.workspace(`PsOther${tag}`);
  const email = `ps-staff-${tag}@live.test`;
  await h.call("POST", "/api/members", {
    token: T1.ownerToken,
    body: { email, role: "booth_staff", eventScopes: [T1.eventId] },
  });
  staffToken = await h.login(email, false);
  const d = new TestDevice();
  const mine = [
    d.create(T1.eventId, { contact: { lastName: "Mine1" } }),
    d.create(T1.eventId, {
      contact: { lastName: "Mine2", company: "Live AG" },
      answers: { interest: ["Drives"], followup: "Offer" },
      completed: true,
    }),
  ];
  assert.equal((await d.send(h, staffToken, mine)).json.applied.length, 2);
  own.push(...mine.map((m) => m.id));
  const k = new TestDevice();
  const theirs = [k.create(T1.eventId, { contact: { lastName: "Colleague" } })];
  await k.send(h, T1.deviceKey, theirs);
  colleague.push(theirs[0]!.id);
  await k.send(h, T2.deviceKey, [k.create(T2.eventId, { contact: { lastName: "OtherTenant" } })]);
  ps = await freshPowerSync(DEV_DB); // own instance from zero (POWERSYNC_FRESH=0: the running one)
});
after(async () => {
  await ps?.stop();
  await h?.stop();
});

const tokenFor = async (t: string) => (await syncTokenFor(h, t)).json.token as string;

// @relation(TST-073, REQ-NF-046, scope=range_start)
describe("live PowerSync service: devices receive only their buckets", () => {
  test("PowerSync is running (a fresh instance, or POWERSYNC_FRESH=0 and docker compose up powersync)", (t) => {
    if (!reachable) t.skip(why ?? "PowerSync not available");
  });

  test("booth staff: the event config and exactly their own leads", async (t) => {
    if (!reachable) return t.skip("PowerSync not running");
    const rows = await eventually(async () => {
      const r = await stream(await tokenFor(staffToken));
      return r.get("leads")?.size === own.length ? r : false;
    });
    assert.deepEqual([...rows.get("leads")!.keys()].sort(), [...own].sort());
    assert.deepEqual([...rows.get("events")!.keys()], [T1.eventId]);
    const e = rows.get("events")!.get(T1.eventId)!;
    assert.ok(JSON.parse(e.questionnaire as string).questions.length > 0, "questionnaire travels with the event");
    for (const r of rows.get("leads")!.values()) {
      assert.equal(r.tenant_id, T1.tenantId);
      assert.equal("card_image" in r, false);
    }
  });

  test("manager: all leads of the event; other tenant: none of tenant 1", async (t) => {
    if (!reachable) return t.skip("PowerSync not running");
    const mgr = await eventually(async () => {
      const r = await stream(await tokenFor(T1.ownerToken));
      return (r.get("leads")?.size ?? 0) >= 3 ? r : false;
    });
    for (const id of [...own, ...colleague]) assert.ok(mgr.get("leads")!.has(id));
    const other = await stream(await tokenFor(T2.ownerToken));
    for (const table of other.values()) for (const r of table.values()) assert.equal(r.tenant_id, T2.tenantId);
  });

  // @relation(REQ-F-037, scope=range_start)
  test("the CRM state written by the server pipeline reaches the device (crm_status = synced)", async (t) => {
    if (!reachable) return t.skip("PowerSync not running");
    const completed = own[1]!;
    const row = await eventually(async () => {
      const r = (await stream(await tokenFor(staffToken))).get("leads")?.get(completed);
      return r?.crm_status === "synced" ? r : false;
    }, 30_000);
    assert.equal(row.status, "synced");
    assert.ok(Number(row.score) > 0, "server score travels with the lead");
  });
  // @relation(REQ-F-037, scope=range_end)

  test("a tombstone removes the lead from the device; a forged token is refused", async (t) => {
    if (!reachable) return t.skip("PowerSync not running");
    const d = new TestDevice();
    await d.send(h, staffToken, [d.edit(own[0]!, { deletedAt: new Date().toISOString() })]);
    await eventually(async () => !(await stream(await tokenFor(staffToken))).get("leads")?.has(own[0]!));
    const forged = (await tokenFor(staffToken)).replace(/\.[^.]+$/, ".AAAA");
    await assert.rejects(stream(forged), (e: { status?: number }) => e.status === 401);
  });
});
// @relation(TST-073, REQ-NF-046, scope=range_end)
