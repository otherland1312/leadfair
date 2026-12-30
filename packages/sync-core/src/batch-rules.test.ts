// @relation(REQ-F-037, REQ-NF-047, REQ-NF-043, scope=file)
// Security and correctness edge cases of the sync batch rules, at the level of the
// shared sync contract.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { HlcSource, decodeHlc, encodeHlc } from "./hlc.ts";
import { applyLeadMutation, applyBatchCore, type BatchStore, type ServerLeadRecord } from "./server.ts";
import { uuidv7, type Applied, type Mutation, type Rejected } from "./mutation.ts";
import { applyPatches, canonicalJson, emptyState } from "./merge.ts";
import { LEAD_SPEC } from "./lead.ts";

const EVENT = "0193a6c0-0000-7000-8000-0000000000e1";
const EVENT_B = "0193a6c0-0000-7000-8000-0000000000e2";

function create(h: HlcSource, extra: { path: string; value: unknown }[] = [], id = uuidv7()): Mutation {
  return {
    mutation_id: uuidv7(),
    entity: "lead",
    id,
    patches: [
      { path: "eventId", value: EVENT, hlc: h.now(), base: null },
      { path: "source", value: "manual", hlc: h.now(), base: null },
      { path: "capturedAt", value: "2026-11-27T09:00:00.000Z", hlc: h.now(), base: null },
      { path: "capturedBy", value: "x", hlc: h.now(), base: null },
      ...extra.map((e) => ({ ...e, hlc: h.now(), base: null })),
    ],
  };
}
const edit = (h: HlcSource, id: string, fields: Record<string, unknown>): Mutation => ({
  mutation_id: uuidv7(),
  entity: "lead",
  id,
  patches: Object.entries(fields).map(([path, value]) => ({ path, value, hlc: h.now(), base: null })),
});

/** In-memory BatchStore (the API's Postgres store has the same contract). */
function memStore(o: { failOn?: (m: Mutation) => boolean } = {}) {
  const records = new Map<string, ServerLeadRecord>();
  const seen = new Map<string, { applied?: Applied; rejected?: Rejected }>();
  const store: BatchStore = {
    lock: async () => {},
    seen: async (id) => seen.get(id) ?? null,
    load: async (id) => records.get(id) ?? null,
    authorize: async () => null,
    persist: async (m, out) => {
      records.set(m.id, out.record);
      if (o.failOn?.(m)) throw new Error("value refused by the database");
      return {
        mutation_id: m.mutation_id,
        id: m.id,
        version: out.record.version,
        created: out.created,
        conflicts: out.lost.length,
        dropped: out.dropped,
        replayed: false,
      };
    },
    remember: async (id, _l, r) => {
      seen.set(id, r);
    },
    isolate: async (fn) => {
      const snap = new Map(records);
      try {
        return await fn();
      } catch (e) {
        records.clear();
        for (const [k, v] of snap) records.set(k, v);
        throw e;
      }
    },
  };
  return { store, records };
}

// @relation(REQ-NF-043, scope=range_start)
describe("duplicate paths in one mutation", () => {
  test("a second eventId patch (cross-event smuggling) rejects the whole mutation", () => {
    const h = new HlcSource("d1");
    const m = create(h);
    m.patches.push({ path: "eventId", value: EVENT_B, hlc: h.now(), base: null });
    const out = applyLeadMutation(null, m, { writer: "d1", nowMs: Date.now() });
    assert.deepEqual(out.kind === "rejected" && [out.code, out.retryable], ["invalid", false]);
  });
});
// @relation(REQ-NF-043, scope=range_end)

describe("a device creates drafts only", () => {
  test("status synced on create is dropped as an illegal transition; the lead is a draft", () => {
    const h = new HlcSource("d1");
    const out = applyLeadMutation(null, create(h, [{ path: "status", value: "synced" }]), {
      writer: "d1",
      nowMs: Date.now(),
    });
    assert.equal(out.kind === "applied" && out.record.lead.status, "draft");
    assert.deepEqual(out.kind === "applied" && out.dropped.map((d) => d.code), ["illegal_transition"]);
  });
});

// @relation(REQ-F-037, scope=range_start)
describe("key order is not a conflict", () => {
  test("an equal consent with a different key order (jsonb) is no lost value", () => {
    assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
    const d1 = new HlcSource("d1");
    const d2 = new HlcSource("d2");
    const st = applyPatches(
      LEAD_SPEC,
      emptyState(),
      create(d1, [
        {
          path: "consent",
          value: { marketingEmail: true, capturedAt: "2026-11-27T09:00:00.000Z", noticeVersion: "v1" },
        },
      ]).patches,
      { writer: "d1", actor: "device" },
    ).state;
    const r = applyPatches(
      LEAD_SPEC,
      st,
      [
        {
          path: "consent",
          value: { noticeVersion: "v1", capturedAt: "2026-11-27T09:00:00.000Z", marketingEmail: true },
          hlc: d2.now(),
          base: null,
        },
      ],
      { writer: "d2", actor: "device" },
    );
    assert.equal(r.lost.length, 0);
  });
});
// @relation(REQ-F-037, scope=range_end)

describe("question ids with dots, spaces or umlauts", () => {
  test("answers to such questions are kept, not dropped as unknown_field", () => {
    const h = new HlcSource("d1");
    const out = applyLeadMutation(
      null,
      create(h, [
        { path: "answers.budget.range", value: "high" },
        { path: "answers.Größe", value: "XL" },
      ]),
      { writer: "d1", nowMs: Date.now() },
    );
    assert.deepEqual(out.kind === "applied" && out.record.lead.answers, { "budget.range": "high", Größe: "XL" });
  });
});

// @relation(REQ-NF-047, scope=range_start)
describe("rebase keeps causality", () => {
  test("after a clock jump is refused, a re-stamp never goes below stamps the server accepted or sent", () => {
    let now = 1_800_000_000_000;
    let jump = 0;
    const d = new HlcSource("d1", { now: () => now + jump });
    d.receive(encodeHlc({ wall: now + 60_000, counter: 3, node: "server" })); // a remote stamp ahead of us
    const v1 = d.now();
    d.confirm(v1);
    now += 1000;
    jump = 30 * 60_000; // the phone clock leaps; the server refuses
    d.now();
    d.setOffset(-jump); // the server's answer corrected the offset
    d.rebase();
    const v2 = d.now();
    assert.ok(v2 > v1, `re-stamped ${v2} must order after the accepted ${v1}`);
    assert.ok(decodeHlc(v2).wall < now + 5 * 60_000, "the future wall is dropped");
  });
});
// @relation(REQ-NF-047, scope=range_end)

describe("the batch rules (shared by API and chaos harness)", () => {
  test("edits after a skewed create are deferred with it (retryable), not refused for good", async () => {
    const now = Date.now();
    const d = new HlcSource("d1", { now: () => now + 30 * 60_000 });
    const c = create(d);
    const { store, records } = memStore();
    const res = await applyBatchCore(
      store,
      {
        device_id: "d1",
        mutations: [c, edit(d, c.id, { notes: "important" }), edit(d, c.id, { "contact.company": "Skew AG" })],
      },
      { nowMs: now },
    );
    assert.deepEqual(
      res.rejected.map((r) => [r.code, r.retryable]),
      [
        ["clock_skew", true],
        ["deferred", true],
        ["deferred", true],
      ],
    );
    assert.equal(records.size, 0);
    // an edit whose own stamp is fine still waits for its lead's deferred create
    const ok = new HlcSource("d1", { now: () => now });
    const res2 = await applyBatchCore(
      store,
      { device_id: "d1", mutations: [c, edit(ok, c.id, { notes: "x" })] },
      { nowMs: now },
    );
    assert.deepEqual(
      res2.rejected.map((r) => r.code),
      ["clock_skew", "deferred"],
    );
  });

  // @relation(REQ-NF-047, scope=range_start)
  test("HLCs must carry the sending device's id; the node 'server' is reserved; 6 min future budget", async () => {
    const { store } = memStore();
    const other = new HlcSource("victim");
    const forged = create(other);
    const r1 = await applyBatchCore(store, { device_id: "attacker", mutations: [forged] }, { nowMs: Date.now() });
    assert.equal(r1.rejected[0]!.code, "invalid");
    const srv = new HlcSource("server");
    const r2 = await applyBatchCore(store, { device_id: "server", mutations: [create(srv)] }, { nowMs: Date.now() });
    assert.equal(r2.rejected[0]!.code, "invalid");
    const fut = new HlcSource("d1", { now: () => Date.now() + 7 * 60_000 });
    const r3 = await applyBatchCore(store, { device_id: "d1", mutations: [create(fut)] }, { nowMs: Date.now() });
    assert.equal(r3.rejected[0]!.code, "clock_skew", "7 min ahead is beyond the budget");
  });
  // @relation(REQ-NF-047, scope=range_end)

  test("a poison mutation is rejected alone; the rest of the batch is applied; NUL is refused per mutation", async () => {
    const d = new HlcSource("d1");
    const good = create(d, [{ path: "contact.lastName", value: "Good" }]);
    const poison = create(d, [{ path: "notes", value: "boom" }]);
    const nul = create(d, [{ path: "notes", value: "abc\u0000def" }]);
    const after = create(d, [{ path: "contact.lastName", value: "After" }]);
    const { store, records } = memStore({ failOn: (m) => m.mutation_id === poison.mutation_id });
    const res = await applyBatchCore(
      store,
      { device_id: "d1", mutations: [good, poison, nul, { junk: true }, after] },
      { nowMs: Date.now() },
    );
    assert.deepEqual(
      res.applied.map((a) => a.id),
      [good.id, after.id],
    );
    assert.deepEqual(
      res.rejected.map((r) => [r.code, r.retryable]),
      [
        ["invalid", false],
        ["invalid", false],
        ["invalid", false],
      ],
    );
    assert.equal(records.has(poison.id), false, "the failed mutation left nothing behind");
  });
});

// @relation(REQ-F-037, scope=range_start)
describe("property over the real lead spec", () => {
  test("any delivery order of two writers' lead mutations gives the same lead and clocks", () => {
    const paths = [
      "contact.lastName",
      "contact.email",
      "notes",
      "answers.q1",
      "answers.q.2",
      "completedAt",
      "deletedAt",
    ] as const;
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            w: fc.constantFrom("d1", "d2"),
            path: fc.constantFrom(...paths),
            n: fc.integer({ min: 0, max: 3 }),
            t: fc.integer({ min: 0, max: 40 }),
          }),
          { minLength: 1, maxLength: 25 },
        ),
        fc.array(fc.nat(), { minLength: 1, maxLength: 25 }),
        (ops, order) => {
          const clocks = {
            d1: new HlcSource("d1", { now: () => 1_800_000_000_000 }),
            d2: new HlcSource("d2", { now: () => 1_800_000_000_000 }),
          };
          const c = create(clocks.d1);
          const muts = ops.map((o) => ({
            w: o.w,
            m: edit(clocks[o.w], c.id, {
              [o.path]: o.path.endsWith("At") ? (o.n ? `2026-11-27T09:0${o.n}:00.000Z` : null) : o.n ? `v${o.n}` : null,
            }),
          }));
          const run = (seq: typeof muts) => {
            let rec = (
              applyLeadMutation(null, c, { writer: "d1", nowMs: 1_800_000_000_000 }) as { record: ServerLeadRecord }
            ).record;
            for (const x of seq) {
              const out = applyLeadMutation(rec, x.m, { writer: x.w, nowMs: 1_800_000_000_000 });
              if (out.kind === "applied") rec = out.record;
            }
            return rec;
          };
          const a = run(muts);
          const shuffled = [...muts].sort(
            (x, y) => order[muts.indexOf(x) % order.length]! - order[muts.indexOf(y) % order.length]!,
          );
          const b = run(shuffled);
          assert.deepEqual(b.lead, a.lead);
          assert.deepEqual(b.clocks, a.clocks);
        },
      ),
      { numRuns: 200 },
    );
  });
});
// @relation(REQ-F-037, scope=range_end)
