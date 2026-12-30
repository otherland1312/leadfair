// @relation(REQ-F-037, REQ-NF-047, scope=file)
// Unit + property tests of the sync contract (SPEC-05 test hook: "property-based tests over random
// mutation interleavings -> convergence and no lost add-only items").
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { z } from "zod";
import {
  HlcSource,
  compareHlc,
  decodeHlc,
  encodeHlc,
  estimateOffset,
  isTooFarAhead,
  nextOffset,
  MAX_FUTURE_SKEW_MS,
} from "./hlc.ts";
import {
  applyPatches,
  emptyState,
  MissingCreateFields,
  type EntitySpec,
  type EntityState,
  type FieldPatch,
} from "./merge.ts";
import { LEAD_SPEC, canTransition, deriveStatus, flattenLead, unflattenLead, type StoredLead } from "./lead.ts";
import { MutationBatch, uuidv7 } from "./mutation.ts";

const fixed = (t: number) => ({ now: () => t });

// @relation(REQ-NF-047, scope=range_start)
describe("hybrid logical clock", () => {
  test("encoding keeps string order equal to HLC order", () => {
    const a = encodeHlc({ wall: 1_700_000_000_000, counter: 9, node: "a" });
    const b = encodeHlc({ wall: 1_700_000_000_000, counter: 10, node: "a" });
    const c = encodeHlc({ wall: 1_700_000_000_001, counter: 0, node: "a" });
    assert.ok(compareHlc(a, b) < 0 && compareHlc(b, c) < 0);
    assert.deepEqual(decodeHlc(b), { wall: 1_700_000_000_000, counter: 10, node: "a" });
    assert.throws(() => decodeHlc("garbage"));
    assert.throws(() => encodeHlc({ wall: 1, counter: 0, node: "has.dot" }));
  });

  test("now() is strictly monotonic even when the physical clock stands still or goes back", () => {
    let t = 1000;
    const h = new HlcSource("dev1", { now: () => t });
    const seen: string[] = [];
    for (let i = 0; i < 50; i++) {
      seen.push(h.now());
      if (i === 20) t -= 500; // NTP step backwards
      if (i % 7 === 0) t += 1;
    }
    for (let i = 1; i < seen.length; i++)
      assert.ok(compareHlc(seen[i - 1]!, seen[i]!) < 0, `stamp ${i} not increasing`);
  });

  test("receive() makes the next local stamp greater than the remote one (causality)", () => {
    const fast = new HlcSource("fast", fixed(10_000));
    const slow = new HlcSource("slow", fixed(1_000));
    const remote = fast.now();
    slow.receive(remote);
    assert.ok(compareHlc(slow.now(), remote) > 0);
  });

  test("offset estimate and the noise floor", () => {
    assert.equal(estimateOffset(10_000, 4_000, 4_200), 5_900);
    assert.equal(nextOffset(0, 1_500), 0, "below the noise floor nothing changes");
    assert.equal(nextOffset(0, -300_000), -300_000);
    const h = new HlcSource("d", fixed(1_000_000), undefined, 0);
    h.setOffset(-300_000);
    assert.equal(decodeHlc(h.now()).wall, 700_000, "stamps use the corrected time");
  });

  test("server refuses HLCs too far in the future", () => {
    const now = 1_700_000_000_000;
    assert.equal(isTooFarAhead(encodeHlc({ wall: now + MAX_FUTURE_SKEW_MS - 1, counter: 0, node: "d" }), now), false);
    assert.equal(isTooFarAhead(encodeHlc({ wall: now + MAX_FUTURE_SKEW_MS + 1, counter: 0, node: "d" }), now), true);
  });

  test("uuidv7 is time ordered and RFC shaped", () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_000_001);
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.ok(a < b);
  });
});
// @relation(REQ-NF-047, scope=range_end)

// A synthetic entity that exercises every merge kind.
const SPEC: EntitySpec = {
  name: "t",
  field: (p) =>
    p === "k"
      ? { kind: "create_only", value: z.string() }
      : p === "a" || p === "b"
        ? { kind: "lww", value: z.number().nullable() }
        : p.startsWith("m.")
          ? { kind: "map_merge", value: z.string().nullable() }
          : p === "tags"
            ? { kind: "set_add", value: z.string() }
            : p === "s"
              ? { kind: "server_only", value: z.number() }
              : null,
  requiredOnCreate: ["k"],
};

// @relation(REQ-F-037, scope=range_start)
describe("per-field merge", () => {
  test("LWW by HLC; the losing value is returned, never silently dropped", () => {
    const h1 = new HlcSource("d1", fixed(1000));
    const h2 = new HlcSource("d2", fixed(2000));
    let s = applyPatches(
      SPEC,
      emptyState(),
      [
        { path: "k", value: "x", hlc: h1.now() },
        { path: "a", value: 1, hlc: h1.now() },
      ],
      { writer: "d1", actor: "device" },
    ).state;
    const newer = h2.now();
    const r2 = applyPatches(SPEC, s, [{ path: "a", value: 2, hlc: newer, base: null }], {
      writer: "d2",
      actor: "device",
    });
    assert.equal(r2.state.values.a, 2);
    assert.deepEqual(
      r2.lost.map((l) => [l.side, l.value]),
      [["overwritten", 1]],
      "the earlier concurrent value is kept",
    );
    s = r2.state;
    const older = new HlcSource("d3", fixed(1500)).now();
    const r3 = applyPatches(SPEC, s, [{ path: "a", value: 3, hlc: older }], { writer: "d3", actor: "device" });
    assert.equal(r3.state.values.a, 2);
    assert.deepEqual(
      r3.lost.map((l) => [l.side, l.value]),
      [["incoming", 3]],
    );
  });

  test("a sequential edit by a writer that saw the value is not a conflict", () => {
    const h = new HlcSource("d1", fixed(1000));
    const c1 = h.now();
    const s = applyPatches(
      SPEC,
      emptyState(),
      [
        { path: "k", value: "x", hlc: c1 },
        { path: "a", value: 1, hlc: c1 },
      ],
      { writer: "d1", actor: "device" },
    ).state;
    const other = new HlcSource("d2", fixed(5000));
    other.receive(c1);
    const r = applyPatches(SPEC, s, [{ path: "a", value: 9, hlc: other.now(), base: c1 }], {
      writer: "d2",
      actor: "device",
    });
    assert.equal(r.lost.length, 0);
  });

  test("create needs the create fields; create_only, server_only and unknown fields are dropped with a reason", () => {
    assert.throws(
      () =>
        applyPatches(SPEC, emptyState(), [{ path: "a", value: 1, hlc: new HlcSource("d", fixed(1)).now() }], {
          writer: "d",
          actor: "device",
        }),
      MissingCreateFields,
    );
    const h = new HlcSource("d", fixed(1));
    const s = applyPatches(SPEC, emptyState(), [{ path: "k", value: "x", hlc: h.now() }], {
      writer: "d",
      actor: "device",
    }).state;
    const r = applyPatches(
      SPEC,
      s,
      [
        { path: "k", value: "y", hlc: h.now() },
        { path: "s", value: 5, hlc: h.now() },
        { path: "zzz", value: 1, hlc: h.now() },
        { path: "a", value: "not a number", hlc: h.now() },
      ],
      { writer: "d", actor: "device" },
    );
    assert.deepEqual(r.dropped.map((d) => d.code).sort(), [
      "create_only",
      "invalid_value",
      "server_only",
      "unknown_field",
    ]);
    assert.equal(
      applyPatches(SPEC, s, [{ path: "s", value: 5, hlc: h.now() }], { writer: "server", actor: "server" }).state.values
        .s,
      5,
    );
  });

  // Property: N writers each produce patch sets; any delivery order, with duplicates, gives the same
  // final values, and no add-only item is lost.
  const patchArb = (writers: string[]) =>
    fc.array(
      fc.record({
        w: fc.constantFrom(...writers),
        t: fc.integer({ min: 1, max: 50 }),
        path: fc.constantFrom("a", "b", "m.x", "m.y", "tags"),
        n: fc.integer({ min: 0, max: 5 }),
      }),
      { minLength: 1, maxLength: 40 },
    );

  test("property: convergence under any interleaving and duplicate delivery; add-only items survive", () => {
    fc.assert(
      fc.property(patchArb(["d1", "d2", "d3"]), fc.array(fc.nat(), { minLength: 1, maxLength: 80 }), (raw, order) => {
        const clocks = new Map<string, HlcSource>();
        const ops: { writer: string; patch: FieldPatch }[] = raw.map((r) => {
          const h = clocks.get(r.w) ?? new HlcSource(r.w, { now: () => r.t });
          clocks.set(r.w, h);
          const value = r.path === "tags" ? [`t${r.n}`] : r.path.startsWith("m.") ? `v${r.n}` : r.n;
          return { writer: r.w, patch: { path: r.path, value, hlc: h.now() } };
        });
        const create: FieldPatch = { path: "k", value: "x", hlc: "000000000000000.000000.seed" };
        const run = (seq: typeof ops): EntityState => {
          let s = applyPatches(SPEC, emptyState(), [create], { writer: "seed", actor: "device" }).state;
          for (const o of seq) s = applyPatches(SPEC, s, [o.patch], { writer: o.writer, actor: "device" }).state;
          return s;
        };
        const inOrder = run(ops);
        // a shuffled delivery with duplicates
        const shuffled = order.map((k) => ops[k % ops.length]!).concat(ops);
        const other = run(shuffled);
        assert.deepEqual(other.values, inOrder.values);
        assert.deepEqual(other.clocks, inOrder.clocks);
        const allTags = new Set(ops.filter((o) => o.patch.path === "tags").flatMap((o) => o.patch.value as string[]));
        assert.deepEqual(new Set((inOrder.values.tags as string[] | undefined) ?? []), allTags);
      }),
      { numRuns: 300 },
    );
  });
});
// @relation(REQ-F-037, scope=range_end)

// @relation(REQ-F-037, scope=range_start)
describe("lead entity", () => {
  const lead: StoredLead = {
    id: "0193a6c0-0000-7000-8000-000000000001",
    eventId: "0193a6c0-0000-7000-8000-0000000000e1",
    source: "badge",
    contact: { firstName: "Anna", email: "a@b.de" },
    answers: { interest: ["Drives"], budget: true },
    capturedBy: "booth",
    capturedAt: "2026-11-27T09:00:00.000Z",
    status: "draft",
  };

  test("flatten/unflatten round trip", () => {
    assert.deepEqual(unflattenLead(lead.id, flattenLead(lead)), lead);
  });

  test("answers merge per question; contact fields LWW; scores are server-only", () => {
    const d1 = new HlcSource("d1", fixed(1000));
    const d2 = new HlcSource("d2", fixed(1000));
    const created = applyPatches(
      LEAD_SPEC,
      emptyState(),
      Object.entries(flattenLead(lead))
        .filter(([, v]) => v !== null)
        .map(([path, value]) => ({ path, value, hlc: d1.now() })),
      { writer: "d1", actor: "device" },
    ).state;
    const a = applyPatches(LEAD_SPEC, created, [{ path: "answers.timeline", value: "< 3 months", hlc: d1.now() }], {
      writer: "d1",
      actor: "device",
    }).state;
    const b = applyPatches(
      LEAD_SPEC,
      a,
      [
        { path: "answers.followup", value: "Offer", hlc: d2.now() },
        { path: "score", value: 99, hlc: d2.now() },
      ],
      { writer: "d2", actor: "device" },
    );
    assert.equal(b.state.values["answers.timeline"], "< 3 months");
    assert.equal(b.state.values["answers.followup"], "Offer");
    assert.equal(b.state.values.score, undefined);
    assert.deepEqual(
      b.dropped.map((d) => d.code),
      ["server_only"],
    );
  });

  test("status state machine: devices may discard and restore; the pipeline owns the rest", () => {
    assert.equal(canTransition("draft", "discarded", "device"), true);
    assert.equal(canTransition("draft", "synced", "device"), false);
    assert.equal(canTransition("synced", "discarded", "device"), false);
    assert.equal(canTransition("captured", "synced", "server"), true);
    assert.equal(deriveStatus("draft", { completedAt: "2026-11-27T09:00:00Z" }), "captured");
    assert.equal(deriveStatus("captured", { completedAt: null, status: "captured" }), "draft");
    assert.equal(deriveStatus("synced", { completedAt: "x", status: "synced" }), "synced");
  });

  test("batch schema caps size and validates HLCs", () => {
    const m = {
      mutation_id: uuidv7(),
      entity: "lead",
      id: uuidv7(),
      patches: [{ path: "notes", value: "x", hlc: new HlcSource("d", fixed(1)).now() }],
    };
    assert.equal(MutationBatch.safeParse({ device_id: "d", mutations: [m] }).success, true);
    assert.equal(MutationBatch.safeParse({ device_id: "d", mutations: Array(501).fill(m) }).success, false);
    assert.equal(
      MutationBatch.safeParse({
        device_id: "d",
        mutations: [{ ...m, patches: [{ path: "notes", value: 1, hlc: "bad" }] }],
      }).success,
      false,
    );
  });
});
// @relation(REQ-F-037, scope=range_end)
