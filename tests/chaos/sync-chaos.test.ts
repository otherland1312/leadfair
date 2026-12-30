// @relation(TST-021, REQ-F-037, TST-049, REQ-NF-001, TST-074, REQ-NF-047, REQ-F-035, scope=file)
// Sync chaos harness (SPEC-05 test hook; proves that sync converges under chaos). N simulated devices
// run the real capture-core (repository, upload queue, uploader,
// HLC) on node:sqlite against the SAME batch function the API runs (`applyBatchCore`, via
// MemoryServer: same order of checks, same merge), with:
//   injected Network  partitions, dropped requests (stashed and re-delivered late), dropped
//                     responses (server applied, client retries), duplicates, stale re-delivery
//   injected Clock    one virtual time; per device skew up to +-5 min, a login offset measured with
//                     an asymmetric round trip (error up to +-90 s), drift, and clock JUMPS of
//                     +12 min mid-run, so the clock_skew refusal, rebase and re-stamp paths run
//   injected faults   permanent refusals (scope), a poison mutation the store throws on, patches
//                     the server drops (notes too long), an app kill between recording issues and
//                     completing the upload batch
// Invariants after healing:
//   1 no lost lead: every created lead is on the server or parked (visible) on its device
//   2 no duplicated lead
//   3 order independence: replaying every applied mutation in a shuffled order into a fresh
//     server gives the same state (this can fail; it does not compare a checkpoint with itself)
//   4 every field holds the value of its highest-HLC applied write (LWW)
//   5 no silent loss: a losing value equals the winner, was superseded by a write that saw it, or
//     is in the conflict log; every refused or dropped write is in a device's sync_issues with an
//     expected code (an unexpected refusal, e.g. missing_create_fields, fails the run)
//   6 devices equal the server after download; every queue is empty
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Questionnaire } from "@leadfair/domain";
import { compareHlc, hlcNode, type Clock, type MutationBatch, type MutationResponse } from "@leadfair/sync-core";
import {
  LeadRepo,
  Uploader,
  UploadDeferred,
  Backoff,
  leadStatus,
  openDevice,
  parkedLeads,
  syncClock,
  type Device,
  type LeadRow,
} from "@leadfair/capture-core";
import { SqliteLocalDb } from "../../packages/capture-core/src/testing/sqlite.ts";
import { MemoryServer } from "../../packages/capture-core/src/testing/memory-server.ts";

const EVENT = "0193a6c0-0000-7000-8000-0000000000e1";
const FORBIDDEN_EVENT = "0193a6c0-0000-7000-8000-0000000000f0";
const Q: Questionnaire = {
  id: "q",
  title: "chaos",
  questions: [
    { id: "interest", label: "Interest", type: "multi", options: ["A", "B", "C"], required: true },
    { id: "timeline", label: "Timeline", type: "single", options: ["now", "later"] },
  ],
  scoreRules: [{ question: "timeline", equals: "now", points: 50 }],
};

/** Deterministic PRNG (mulberry32), so a failing seed can be replayed. */
function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!,
    shuffle: <T>(xs: T[]) => {
      for (let i = xs.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [xs[i], xs[j]] = [xs[j]!, xs[i]!];
      }
      return xs;
    },
  };
}

class VirtualTime {
  now = Date.parse("2026-11-27T08:00:00Z");
  advance(ms: number) {
    this.now += ms;
  }
}

interface Faults {
  partition: number;
  dropRequest: number;
  dropResponse: number;
  duplicate: number;
  ghost: number;
}

/** Network between one device and the server. */
class ChaosNet {
  online = true;
  faults: Faults;
  private readonly server: MemoryServer;
  private readonly r: ReturnType<typeof prng>;
  readonly ghosts: MutationBatch[];
  stats = { sent: 0, droppedRequests: 0, droppedResponses: 0, duplicates: 0, clockSkew: 0 };
  constructor(server: MemoryServer, r: ReturnType<typeof prng>, faults: Faults, ghosts: MutationBatch[]) {
    this.server = server;
    this.r = r;
    this.faults = faults;
    this.ghosts = ghosts;
  }
  api() {
    return {
      postMutations: async (batch: MutationBatch): Promise<MutationResponse> => {
        this.stats.sent++;
        if (!this.online) throw new Error("offline");
        if (this.r.next() < this.faults.dropRequest) {
          this.stats.droppedRequests++;
          // the request is lost on the way but delivered much later (never seen before)
          if (this.r.next() < 0.5) this.ghosts.push(structuredClone(batch));
          throw new Error("request lost");
        }
        if (this.r.next() < this.faults.ghost) this.ghosts.push(structuredClone(batch));
        const res = await this.server.handle(structuredClone(batch));
        this.stats.clockSkew += res.rejected.filter((x) => x.code === "clock_skew").length;
        if (this.r.next() < this.faults.duplicate) {
          this.stats.duplicates++;
          await this.server.handle(structuredClone(batch));
        }
        if (this.r.next() < this.faults.dropResponse) {
          this.stats.droppedResponses++;
          throw new Error("response lost");
        }
        return structuredClone(res);
      },
    };
  }
}

type Dev = {
  dev: Device;
  db: SqliteLocalDb;
  repo: LeadRepo;
  up: Uploader;
  net: ChaosNet;
  nextTry: number;
  jump: { ms: number };
  killNext: { on: boolean };
};
interface Sim {
  time: VirtualTime;
  server: MemoryServer;
  devices: Dev[];
  created: Set<string>;
  refused: Set<string>;
  poison: Set<string>;
  longNotes: number;
  discarded: Set<string>;
  ghosts: MutationBatch[];
}

async function makeSim(
  seed: number,
  n: number,
  faults: Faults,
  o: { inject?: boolean } = {},
): Promise<Sim & { r: ReturnType<typeof prng> }> {
  const r = prng(seed);
  const time = new VirtualTime();
  const server = new MemoryServer({ clock: { now: () => time.now }, questionnaire: Q });
  const sim: Sim & { r: ReturnType<typeof prng> } = {
    r,
    time,
    server,
    devices: [],
    created: new Set(),
    refused: new Set(),
    poison: new Set(),
    longNotes: 0,
    discarded: new Set(),
    ghosts: [],
  };
  if (o.inject) {
    // permanent refusal like a scope change: the device still captures into an event it lost
    server.authorize = ({ eventId }) =>
      eventId === FORBIDDEN_EVENT ? { code: "forbidden", reason: "event outside your scope", retryable: false } : null;
    server.persistHook = (m) => {
      if (m.patches.some((p) => p.path === "notes" && p.value === "poison"))
        throw new Error("poison: the store refuses this value");
    };
  }
  for (let i = 0; i < n; i++) {
    const skew = Math.round((r.next() * 2 - 1) * 5 * 60_000); // +-5 min
    const drift = (r.next() * 2 - 1) * 1e-4; // +-100 ppm
    const start = time.now;
    const jump = { ms: 0 };
    const clock: Clock = { now: () => Math.round(time.now + skew + jump.ms + (time.now - start) * drift) };
    const db = new SqliteLocalDb();
    const dev = await openDevice(db, { clock, random: (k) => Uint8Array.from({ length: k }, () => r.int(256)) });
    // login is online: the offset is measured over an asymmetric round trip (error up to +-90 s)
    const rttErr = Math.round((r.next() * 2 - 1) * 90_000);
    await syncClock(dev, time.now + rttErr, clock.now(), clock.now());
    const net = new ChaosNet(server, r, faults, sim.ghosts);
    const up = new Uploader(dev, net.api(), {
      backoff: new Backoff({ baseMs: 500, maxMs: 30_000, random: r.next }),
      maxBatch: 1 + r.int(20),
    });
    // app kill between recording sync_issues and completing the batch
    const killNext = { on: false };
    const orig = db.getCrudBatch.bind(db);
    db.getCrudBatch = async (lim?: number) => {
      const b = await orig(lim);
      if (!b || !killNext.on) return b;
      killNext.on = false;
      return {
        ...b,
        complete: async () => {
          throw new Error("app killed before complete()");
        },
      };
    };
    sim.devices.push({ dev, db, repo: new LeadRepo(dev), up, net, nextTry: 0, jump, killNext });
  }
  return sim;
}

const FIELDS = ["firstName", "lastName", "company", "email", "city"] as const;

async function step(s: Sim & { r: ReturnType<typeof prng> }, i: number, inject: boolean) {
  const { r } = s;
  s.time.advance(200 + r.int(3000));
  for (const d of s.devices) if (r.next() < 0.08) d.net.online = !d.net.online;
  // clock jumps: a phone's clock leaps +12 min (beyond the 6 min server budget) and back later
  if (inject && r.next() < 0.03) {
    const d = r.pick(s.devices);
    d.jump.ms = d.jump.ms ? 0 : 12 * 60_000;
  }
  const d = r.pick(s.devices);
  const local = await d.repo.list(EVENT);
  const action = r.next();
  if (action < 0.3 || local.length === 0) {
    const forbidden = inject && r.next() < 0.05;
    const id = await d.repo.create({
      eventId: forbidden ? FORBIDDEN_EVENT : EVENT,
      source: r.pick(["card", "qr", "manual", "badge"] as const),
      capturedBy: d.dev.id,
      contact: { lastName: `L${i}` },
      ...(r.next() < 0.3 ? { rawQr: `LC-${i}` } : {}),
    });
    s.created.add(id);
    if (forbidden) s.refused.add(id);
  } else {
    const target = r.pick(local);
    if (action < 0.6) await d.repo.updateContact(target.id, { [r.pick(FIELDS)]: `v${i}-${d.dev.id.slice(-3)}` });
    else if (action < 0.8)
      await d.repo.setAnswer(
        target.id,
        r.pick(["interest", "timeline"]),
        r.next() < 0.5 ? r.pick(["now", "later"]) : [r.pick(["A", "B", "C"])],
      );
    else if (action < 0.9) {
      const roll = inject ? r.next() : 1;
      if (roll < 0.1) {
        await d.repo.setNotes(target.id, "poison");
        s.poison.add(target.id);
      } else if (roll < 0.2) {
        await d.repo.setNotes(target.id, "x".repeat(5001)); // the server drops it (too long): must be surfaced
        s.longNotes++;
      } else await d.repo.setNotes(target.id, `note ${i}`);
    } else if (action < 0.97) await d.repo.complete(target.id, Q);
    else {
      await d.repo.discard(target.id);
      s.discarded.add(target.id);
    }
  }
  for (const x of s.devices) {
    if (inject && r.next() < 0.02) x.killNext.on = true;
    if (s.time.now >= x.nextTry && r.next() < 0.5) {
      try {
        await x.up.uploadOnce();
      } catch (e) {
        if (e instanceof UploadDeferred) x.nextTry = s.time.now + e.delayMs;
        else if (!(e as Error).message.includes("app killed")) throw e;
      }
    }
    if (x.net.online && r.next() < 0.3) x.db.applyCheckpoint("leads", s.server.checkpoint());
  }
  if (s.ghosts.length && r.next() < 0.2) await s.server.handle(s.ghosts.splice(r.int(s.ghosts.length), 1)[0]!);
}

async function heal(s: Sim) {
  for (const g of s.ghosts.splice(0)) await s.server.handle(g);
  for (const d of s.devices) {
    d.net.online = true;
    d.net.faults = { partition: 0, dropRequest: 0, dropResponse: 0, duplicate: 0, ghost: 0 };
    d.killNext.on = false;
  }
  for (let round = 0; round < 60; round++) {
    let pending = 0;
    for (const d of s.devices) {
      try {
        await d.up.drain();
      } catch (e) {
        if (!(e instanceof UploadDeferred) && !(e as Error).message.includes("app killed")) throw e;
      }
      pending += d.db.queueLength();
    }
    if (!pending) break;
    s.time.advance(60_000);
    // a jumped clock is corrected by the next measured offset; let it return to normal eventually
    if (round === 20) for (const d of s.devices) d.jump.ms = 0;
  }
  for (const d of s.devices) assert.equal(d.db.queueLength(), 0, `device ${d.dev.id}: queue stuck`);
  for (const d of s.devices)
    assert.ok(d.db.applyCheckpoint("leads", s.server.checkpoint()), "checkpoint applies once the queue is empty");
}

const SYNCED_COLUMNS = [
  "id",
  "event_id",
  "status",
  "source",
  "captured_by",
  "captured_at",
  "completed_at",
  "consent",
  "notes",
  "raw_qr",
  "answers",
  "first_name",
  "last_name",
  "email",
  "company",
  "city",
  "score",
  "crm_status",
  "conflicts",
  "field_hlc",
];
const project = (rows: Record<string, unknown>[]) =>
  rows
    .map((r) => Object.fromEntries(SYNCED_COLUMNS.map((c) => [c, r[c] ?? null])))
    .sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));

async function checkInvariants(s: Sim & { r?: ReturnType<typeof prng> }, label: string) {
  const server = s.server;
  // gather what devices kept as issues
  const issues: { lead_id: string; code: string; id: string; payload: string }[] = [];
  for (const d of s.devices)
    issues.push(
      ...(await d.db.getAll<{ lead_id: string; code: string; id: string; payload: string }>(
        "SELECT * FROM sync_issues",
      )),
    );
  // 1 + 2: no lost and no duplicated leads
  const serverIds = new Set(server.records.keys());
  const parked = new Set<string>();
  for (const d of s.devices) for (const p of await parkedLeads(d.repo)) parked.add(p.leadId);
  for (const id of s.created)
    assert.ok(
      serverIds.has(id) || parked.has(id),
      `${label}: lead ${id} lost (neither on the server nor parked on the phone)`,
    );
  for (const id of s.refused)
    assert.ok(parked.has(id) && !serverIds.has(id), `${label}: refused lead ${id} is not visible as parked`);
  for (const id of serverIds) assert.ok(s.created.has(id), `${label}: server has a lead nobody created (duplicate)`);
  // 5b: every refusal or drop has an expected cause
  for (const i of issues) {
    const ok =
      ((i.code === "forbidden" || i.code === "missing_create_fields") && s.refused.has(i.lead_id)) ||
      (i.code === "invalid" && s.poison.has(i.lead_id)) ||
      i.code === "dropped:invalid_value";
    assert.ok(ok, `${label}: unexpected refusal ${i.code} for ${i.lead_id}`);
  }
  if (s.longNotes)
    assert.ok(
      issues.some((i) => i.code === "dropped:invalid_value"),
      `${label}: a dropped patch was not surfaced`,
    );
  // 3: order independence, replaying all applied mutations shuffled into a fresh server
  if (s.r) {
    const replay = new MemoryServer({ clock: server.clock, questionnaire: Q });
    const applied = server.received.map((x) => x);
    const creates = applied.filter((x) => x.m.patches.some((p) => p.path === "eventId"));
    const rest = s.r.shuffle(applied.filter((x) => !creates.includes(x)));
    for (const x of [...creates, ...rest]) {
      const res = await replay.handle({ device_id: x.deviceId, mutations: [x.m] });
      assert.equal(res.rejected.length, 0, `${label}: replay refused ${JSON.stringify(res.rejected[0])}`);
    }
    for (const [id, rec] of server.records) {
      const other = replay.records.get(id);
      assert.ok(other, `${label}: replay lost ${id}`);
      // markInCrm is a server-side write outside the replayed mutations
      assert.deepEqual(
        server.crm.has(id) ? { ...other!.lead, status: rec.lead.status } : other!.lead,
        rec.lead,
        `${label}: ${id} depends on delivery order`,
      );
      assert.deepEqual(other!.clocks, rec.clocks, `${label}: ${id} clocks depend on delivery order`);
    }
  }
  // 6: devices equal the server after download
  const truth = project(server.checkpoint());
  for (const d of s.devices) {
    const rows = await d.db.getAll<LeadRow>("SELECT * FROM leads ORDER BY id");
    assert.deepEqual(
      project(rows as unknown as Record<string, unknown>[]),
      truth,
      `${label}: device ${d.dev.id} diverged`,
    );
    assert.equal(d.db.queueLength(), 0);
  }
  // 4 + 5: LWW and no silent loss, over every applied mutation
  const byField = new Map<string, { hlc: string; value: unknown; base: string | null | undefined; writer: string }[]>();
  for (const { deviceId, m } of server.received) {
    for (const p of m.patches) {
      if (["status", "eventId", "source", "capturedAt", "capturedBy"].includes(p.path)) continue;
      if (p.path === "notes" && typeof p.value === "string" && p.value.length > 5000) continue; // dropped on purpose
      const k = `${m.id}|${p.path}`;
      if (!byField.has(k)) byField.set(k, []);
      byField.get(k)!.push({ hlc: p.hlc, value: p.value, base: p.base, writer: deviceId });
    }
  }
  const conflicts = new Set(server.conflictLog.map((c) => `${c.id}|${c.path}|${c.hlc}`));
  let losers = 0;
  for (const [k, writes] of byField) {
    const [id, path] = k.split("|") as [string, string];
    writes.sort((a, b) => compareHlc(a.hlc, b.hlc));
    const winner = writes.at(-1)!;
    const stored = server.records.get(id)!;
    assert.equal(stored.clocks[path], winner.hlc, `${label}: ${k} clock is not the max HLC`);
    const flat = path.startsWith("contact.")
      ? (stored.lead.contact[path.slice(8) as "lastName"] ?? null)
      : path.startsWith("answers.")
        ? (stored.lead.answers[path.slice(8)] ?? null)
        : ((stored.lead as unknown as Record<string, unknown>)[path] ?? null);
    assert.deepEqual(flat, winner.value ?? null, `${label}: ${k} does not hold the highest-HLC value`);
    for (const w of writes.slice(0, -1)) {
      if (JSON.stringify(w.value) === JSON.stringify(winner.value)) continue;
      // a later write saw it (base), is by the same writer, or carried the same value forward
      const supersededKnowingly = writes.some(
        (x) =>
          compareHlc(x.hlc, w.hlc) > 0 &&
          (x.base === w.hlc || x.writer === w.writer || JSON.stringify(x.value) === JSON.stringify(w.value)),
      );
      if (supersededKnowingly) continue;
      losers++;
      if (!conflicts.has(`${id}|${path}|${w.hlc}`) && process.env.CHAOS_DEBUG)
        console.log(
          JSON.stringify({ k, writes, log: server.conflictLog.filter((c) => c.id === id && c.path === path) }, null, 1),
        );
      assert.ok(conflicts.has(`${id}|${path}|${w.hlc}`), `${label}: ${k} value from ${hlcNode(w.hlc)} silently lost`);
    }
  }
  return { losers, conflicts: server.conflictLog.length, issues: issues.length };
}

// @relation(REQ-F-035, REQ-F-037, scope=range_start)
describe("sync chaos harness: random disconnects, reordering, duplicates, clock jumps and faults converge", () => {
  for (const seed of [1, 7, 42, 1337, 20261127]) {
    test(`seed ${seed}: 4 devices x 300 steps under faults -> converged, 0 lost, 0 duplicated`, async () => {
      const faults = { partition: 0.08, dropRequest: 0.1, dropResponse: 0.15, duplicate: 0.15, ghost: 0.2 };
      const s = await makeSim(seed, 4, faults, { inject: true });
      for (let i = 0; i < 300; i++) await step(s, i, true);
      await heal(s);
      const r = await checkInvariants(s, `seed ${seed}`);
      const stats = s.devices.reduce(
        (a, d) => ({
          sent: a.sent + d.net.stats.sent,
          droppedResponses: a.droppedResponses + d.net.stats.droppedResponses,
          duplicates: a.duplicates + d.net.stats.duplicates,
          clockSkew: a.clockSkew + d.net.stats.clockSkew,
        }),
        { sent: 0, droppedResponses: 0, duplicates: 0, clockSkew: 0 },
      );
      assert.ok(stats.droppedResponses > 0 && stats.duplicates > 0, "the network faults actually happened");
      assert.ok(s.created.size > 50);
      console.log(
        JSON.stringify({
          seed,
          leads: s.created.size,
          refused: s.refused.size,
          poison: s.poison.size,
          discarded: s.discarded.size,
          ...stats,
          conflictsLogged: r.conflicts,
          concurrentLosers: r.losers,
          issues: r.issues,
        }),
      );
    });
  }

  test("the injected faults are exercised across the seeds: clock_skew refusals, refusals, poison", async () => {
    let skew = 0,
      refused = 0,
      poison = 0;
    for (const seed of [3, 11, 99]) {
      const s = await makeSim(
        seed,
        4,
        { partition: 0.08, dropRequest: 0.1, dropResponse: 0.1, duplicate: 0.1, ghost: 0.1 },
        { inject: true },
      );
      for (let i = 0; i < 300; i++) await step(s, i, true);
      await heal(s);
      await checkInvariants(s, `coverage seed ${seed}`);
      skew += s.devices.reduce((n, d) => n + d.net.stats.clockSkew, 0);
      refused += s.refused.size;
      poison += s.poison.size;
    }
    assert.ok(skew > 0, "clock_skew refusal + rebase + re-stamp path ran");
    assert.ok(refused > 0 && poison > 0, "permanent refusals and poison mutations ran");
  });
});
// @relation(REQ-F-035, REQ-F-037, scope=range_end)

// @relation(TST-021, REQ-F-037, scope=range_start)
describe("offline soak with per-report status", () => {
  test("1,000 reports created offline all reach synced; every status change is visible (local/queued -> synced -> In CRM)", async () => {
    const s = await makeSim(99, 1, { partition: 0, dropRequest: 0, dropResponse: 0, duplicate: 0, ghost: 0 });
    s.devices[0]!.jump.ms = 0;
    const d = s.devices[0]!;
    d.net.online = false;
    for (let i = 0; i < 1000; i++) {
      const id = await d.repo.create({ eventId: EVENT, source: "badge", capturedBy: "soak", rawQr: `LC-${i}` });
      if (i % 2 === 0) {
        await d.repo.setAnswer(id, "interest", ["A"]);
        await d.repo.complete(id, Q);
      }
      s.created.add(id);
    }
    const statusOf = async () => {
      const pending = await d.db.pendingIds("leads");
      const rows = await d.repo.list(EVENT);
      const out: Record<string, number> = {};
      for (const r of rows) {
        const st = leadStatus(r, { pending, uploading: new Set(), issues: new Set() });
        out[st] = (out[st] ?? 0) + 1;
      }
      return out;
    };
    assert.deepEqual(await statusOf(), { local: 500, queued: 500 });
    await assert.rejects(d.up.uploadOnce(), UploadDeferred);
    d.net.online = true;
    await d.up.drain();
    assert.ok(d.db.applyCheckpoint("leads", s.server.checkpoint()));
    assert.deepEqual(await statusOf(), { synced: 1000 });
    for (const id of [...s.created].slice(0, 10)) s.server.markInCrm(id);
    d.db.applyCheckpoint("leads", s.server.checkpoint());
    assert.deepEqual(await statusOf(), { synced: 990, crm: 10 });
    await checkInvariants(s, "soak");
  });
});
// @relation(TST-021, REQ-F-037, scope=range_end)

// @relation(TST-049, REQ-NF-001, scope=range_start)
describe("120 h offline with 2,000 reports", () => {
  // @relation(TST-049, scope=range_start)
  test("2,000 reports over 5 simulated days in airplane mode, app restarts in between: 0 lost after reconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-soak-"));
    try {
      const time = new VirtualTime();
      const clock = { now: () => time.now };
      const file = join(dir, "device.db");
      const server = new MemoryServer({ clock });
      const ids: string[] = [];
      let db = new SqliteLocalDb(file);
      let dev = await openDevice(db, {
        clock,
        random: (k) => new Uint8Array(k).map(() => Math.floor(Math.random() * 256)),
      });
      const reopenMs: number[] = [];
      for (let day = 0; day < 5; day++) {
        for (let i = 0; i < 400; i++) {
          time.advance((24 * 3600_000) / 400);
          ids.push(
            await new LeadRepo(dev).create({
              eventId: EVENT,
              source: "qr",
              capturedBy: "soak",
              contact: { lastName: `D${day}-${i}` },
            }),
          );
        }
        // the phone is restarted every night
        db.close();
        const t0 = performance.now();
        db = new SqliteLocalDb(file);
        dev = await openDevice(db, {
          clock,
          random: (k) => new Uint8Array(k).map(() => Math.floor(Math.random() * 256)),
        });
        await new LeadRepo(dev).list(EVENT);
        reopenMs.push(performance.now() - t0);
      }
      assert.equal(db.queueLength(), 2000);
      const up = new Uploader(dev, server.api());
      await up.drain();
      assert.equal(server.records.size, 2000);
      for (const id of ids) assert.ok(server.records.has(id));
      db.applyCheckpoint("leads", server.checkpoint());
      assert.equal((await new LeadRepo(dev).list(EVENT)).length, 2000);
      // proxy only: local store reopen + list on this machine, not the 2 s cold start on a phone
      console.log(
        JSON.stringify({
          // the measurement record names its test case
          // @relation(skip, scope=range_start)
          tst: "TST-049",
          // @relation(skip, scope=range_end)
          reports: 2000,
          simulatedHours: 120,
          maxReopenAndListMs: Math.round(Math.max(...reopenMs)),
        }),
      );
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  // @relation(TST-049, scope=range_end)
});
// @relation(TST-049, REQ-NF-001, scope=range_end)

// @relation(TST-074, REQ-NF-047, scope=range_start)
describe("clock skew +5/-5 min", () => {
  async function twoSkewedDevices(learnOffset: boolean) {
    const time = new VirtualTime();
    const server = new MemoryServer({ clock: { now: () => time.now } });
    const mk = async (skew: number) => {
      const db = new SqliteLocalDb();
      const clock = { now: () => time.now + skew };
      const dev = await openDevice(db, {
        clock,
        random: (k) => new Uint8Array(k).map(() => Math.floor(Math.random() * 256)),
      });
      if (learnOffset) await syncClock(dev, time.now, clock.now(), clock.now());
      return { db, dev, repo: new LeadRepo(dev), up: new Uploader(dev, server.api()) };
    };
    const fast = await mk(+5 * 60_000);
    const slow = await mk(-5 * 60_000);
    // a lead both devices know
    const id = await fast.repo.create({
      eventId: EVENT,
      source: "manual",
      capturedBy: "x",
      contact: { company: "Start" },
    });
    await fast.up.drain();
    slow.db.applyCheckpoint("leads", server.checkpoint());
    fast.db.applyCheckpoint("leads", server.checkpoint());
    // offline: the fast-clock device edits first, the slow-clock device one minute later (real time)
    time.advance(10_000);
    await fast.repo.updateContact(id, { company: "First edit (fast clock)" });
    time.advance(60_000);
    await slow.repo.updateContact(id, { company: "Later edit (slow clock)" });
    // they reconnect in the opposite order
    await slow.up.drain();
    await fast.up.drain();
    return { server, id };
  }

  test("with the offset learned at login, the later real-time edit wins and the earlier one is kept", async () => {
    const { server, id } = await twoSkewedDevices(true);
    assert.equal(server.records.get(id)!.lead.contact.company, "Later edit (slow clock)");
    assert.deepEqual(
      server.conflictLog.map((c) => [c.path, c.value]),
      [["contact.company", "First edit (fast clock)"]],
    );
  });

  test("control: without offset correction a 10 min skew would misorder the edits (why the device syncs its clock)", async () => {
    const { server, id } = await twoSkewedDevices(false);
    assert.equal(server.records.get(id)!.lead.contact.company, "First edit (fast clock)");
  });
});
// @relation(TST-074, REQ-NF-047, scope=range_end)
