// @relation(US-210a-AC3, scope=file)
// The note log merge, as a pure chaos harness. Several phones append entries
// offline, edit and delete their own; the batches reach the in-memory store shuffled, duplicated and
// replayed. Property: every created entry exists exactly once, each entry's final text is the
// highest-HLC write of its author, deletions are final, and every replica orders the log the same.
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { createHash } from "node:crypto";
import { HlcSource, type Clock } from "./hlc.ts";
import { applyBatchCore, type BatchStore, type ServerLeadRecord } from "./server.ts";
import type { Applied, Mutation, Rejected } from "./mutation.ts";
import { noteCreate, noteDelete, noteEdit, noteOrder, type ServerNoteRecord } from "./notes.ts";
import {
  DEVICE_TABLES,
  LEADS_TABLE,
  TEAM_CONVERSATIONS_TABLE,
  TEAM_VIEW_FORBIDDEN,
  deviceTables,
  personKey,
  sha256Hex,
} from "./contract.ts";
import { intentionOf, Questionnaire } from "@leadfair/domain";

const LEAD = "01900000-0000-7000-8000-0000000000aa";

/** Memory store: one conversation exists; authors are per device. */
function memoryStore(authorOf: (device: string) => string) {
  const notes = new Map<string, ServerNoteRecord>();
  const seen = new Map<string, { applied?: Applied; rejected?: Rejected }>();
  let device = "";
  const store: BatchStore = {
    seen: async (id) => seen.get(id) ?? null,
    lock: async () => {},
    load: async () => null as ServerLeadRecord | null,
    authorize: async () => null,
    persist: async () => {
      throw new Error("no lead writes here");
    },
    remember: async (id, _e, r) => void seen.set(id, r),
    isolate: async (fn) => fn(),
    notes: {
      author: () => authorOf(device),
      load: async (id) => (notes.has(id) ? structuredClone(notes.get(id)!) : null),
      authorize: async ({ existing, leadId }) => {
        if (leadId !== LEAD) return { code: "unknown_lead", reason: "no", retryable: false };
        if (existing && existing.note.authorPrincipal !== authorOf(device))
          return { code: "forbidden", reason: "author only", retryable: false };
        return null;
      },
      persist: async (m, out) => {
        notes.set(m.id, structuredClone(out.record));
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
    },
  };
  return {
    notes,
    send: async (dev: string, ms: Mutation[], nowMs: number) => {
      device = dev;
      return applyBatchCore(store, { device_id: dev, mutations: ms }, { nowMs });
    },
  };
}

const clockAt = (t: { v: number }): Clock => ({ now: () => t.v });

// @relation(US-210a-AC3, scope=range_start)
test("chaos: concurrent offline appends of several phones converge, none lost, same order on every delivery order", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 4 }),
      fc.array(
        fc.tuple(
          fc.nat(3),
          fc.constantFrom("add", "add", "add", "edit", "delete"),
          fc.string({ minLength: 1, maxLength: 8 }),
        ),
        { minLength: 1, maxLength: 30 },
      ),
      fc.array(fc.nat(), { minLength: 60, maxLength: 60 }),
      async (nDev, ops, shuffleSeed) => {
        const t = { v: 1_800_000_000_000 };
        const devs = Array.from({ length: nDev }, (_, i) => new HlcSource(`dev${i}`, clockAt(t)));
        const queues: Mutation[][] = devs.map(() => []);
        const created: { dev: number; id: string }[] = [];
        const lastBody = new Map<string, string>();
        const deleted = new Set<string>();
        for (const [d0, op, text] of ops) {
          const d = d0 % nDev;
          t.v += 7;
          const mine = created.filter((c) => c.dev === d && !deleted.has(c.id));
          if (op === "add" || !mine.length) {
            const m = noteCreate(devs[d]!, { leadId: LEAD, body: `${d}:${text}` });
            queues[d]!.push(m);
            created.push({ dev: d, id: m.id });
            lastBody.set(m.id, `${d}:${text}`);
          } else if (op === "edit") {
            const c = mine[shuffleSeed[created.length % 60]! % mine.length]!;
            queues[d]!.push(noteEdit(devs[d]!, c.id, `${d}:${text}!`));
            lastBody.set(c.id, `${d}:${text}!`);
          } else {
            const c = mine[shuffleSeed[created.length % 60]! % mine.length]!;
            queues[d]!.push(noteDelete(devs[d]!, c.id));
            deleted.add(c.id);
          }
        }
        // two delivery orders of the same offline queues (each phone keeps its own order, phones interleave),
        // the second with every batch delivered twice
        const run = async (dup: boolean, rotate: number) => {
          const s = memoryStore((dev) => `user:${dev}`);
          const order = devs.map((_, i) => (i + rotate) % nDev);
          const cursors = devs.map(() => 0);
          let k = 0;
          while (cursors.some((c, i) => c < queues[i]!.length)) {
            const i = order[(shuffleSeed[k++ % 60]! + k) % nDev]!;
            if (cursors[i]! >= queues[i]!.length) continue;
            const n = 1 + (shuffleSeed[(k * 7) % 60]! % 3);
            const batch = queues[i]!.slice(cursors[i]!, cursors[i]! + n);
            cursors[i]! += batch.length;
            const r = await s.send(`dev${i}`, batch, t.v + 1000);
            assert.equal(r.rejected.length, 0, JSON.stringify(r.rejected));
            if (dup) await s.send(`dev${i}`, batch, t.v + 1000);
          }
          return s.notes;
        };
        const a = await run(false, 0);
        const b = await run(true, 1);
        for (const store of [a, b]) {
          assert.equal(store.size, created.length, "every entry exactly once");
          for (const c of created) {
            const n = store.get(c.id)!.note;
            if (deleted.has(c.id)) assert.ok(n.deletedAt && n.body === "", "deleted entries are final and scrubbed");
            else assert.equal(n.body, lastBody.get(c.id), "the author's last edit wins");
            assert.equal(n.authorPrincipal, `user:dev${c.dev}`);
          }
        }
        const order = (s: Map<string, ServerNoteRecord>) =>
          noteOrder([...s.values()].map((x) => ({ id: x.note.id, hlc: x.note.hlc }))).map((x) => x.id);
        assert.deepEqual(order(a), order(b), "same log order on both replicas");
      },
    ),
    { numRuns: Number(process.env.CHAOS_RUNS ?? 200) },
  );
});
// @relation(US-210a-AC3, scope=range_end)

// @relation(US-210a-AC4, scope=range_start)
test("merge another author's edit or delete is refused; a deleted entry drops later edits", async () => {
  const t = { v: 1_800_000_000_000 };
  const a = new HlcSource("devA", clockAt(t));
  const b = new HlcSource("devB", clockAt(t));
  const s = memoryStore((dev) => `user:${dev}`);
  const m = noteCreate(a, { leadId: LEAD, body: "mine" });
  assert.equal((await s.send("devA", [m], t.v)).applied.length, 1);
  assert.deepEqual(
    (await s.send("devB", [noteEdit(b, m.id, "yours")], t.v)).rejected.map((r) => r.code),
    ["forbidden"],
  );
  await s.send("devA", [noteDelete(a, m.id)], t.v);
  const late = await s.send("devA", [noteEdit(a, m.id, "again")], t.v);
  assert.deepEqual(
    late.applied[0]!.dropped.map((d) => d.code),
    ["deleted"],
  );
  assert.equal(s.notes.get(m.id)!.note.body, "");
  // a note for a conversation the store does not know is refused for good (kept on the phone)
  assert.deepEqual(
    (
      await s.send("devA", [noteCreate(a, { leadId: "01900000-0000-7000-8000-0000000000ff", body: "x" })], t.v)
    ).rejected.map((r) => [r.code, r.retryable]),
    [["unknown_lead", false]],
  );
});
// @relation(US-210a-AC4, scope=range_end)

test("person keys: pure SHA-256 equals node:crypto; e-mail normalised like migration 0700; badge keys are per event", () => {
  for (const s of ["", "abc", "ä€𝄞", "x".repeat(1000)])
    assert.equal(sha256Hex(s), createHash("sha256").update(s, "utf8").digest("hex"));
  assert.equal(personKey("email", "  Max.Muster@Example.DE\t"), sha256Hex("email:max.muster@example.de"));
  assert.equal(personKey("email", "no-at-sign"), null);
  assert.equal(personKey("email", "@x"), null);
  assert.equal(personKey("badge", " B-17 ", "ev1"), sha256Hex("badge:ev1:B-17"));
  assert.notEqual(personKey("badge", "B-17", "ev1"), personKey("badge", "B-17", "ev2"));
  assert.equal(personKey("badge", "  ", "ev1"), null);
});

// @relation(US-208-AC6, US-112-AC2, scope=range_start)
test("intention = the answer to the question flagged `intention`, else no topic; one flag per questionnaire, single-choice only", () => {
  const q = Questionnaire.parse({
    id: "q",
    title: "Q",
    questions: [
      { id: "topic", label: "Topic", type: "single", options: ["Drives", "Sensors"], intention: true },
      { id: "n", label: "N", type: "text" },
    ],
  });
  assert.equal(intentionOf(q, { topic: "Drives" }), "Drives");
  assert.equal(intentionOf(q, { n: "x" }), null, "no topic yet");
  assert.equal(intentionOf({ questions: [{ id: "a", type: "single" }] }, { a: "x" }), null, "no flagged question");
  // Schema part: at most one flag, and only on a single-choice question
  const two = Questionnaire.safeParse({
    id: "q",
    title: "Q",
    questions: [
      { id: "a", label: "A", type: "single", intention: true },
      { id: "b", label: "B", type: "single", intention: true },
    ],
  });
  assert.equal(two.success, false);
  assert.equal(
    Questionnaire.safeParse({
      id: "q",
      title: "Q",
      questions: [{ id: "a", label: "A", type: "multi", intention: true }],
    }).success,
    false,
  );
});
// @relation(US-208-AC6, US-112-AC2, scope=range_end)

test("frozen contract: device schema = capture-core tables + contract columns; the team view excludes every forbidden column", () => {
  const merged = deviceTables([
    {
      name: "leads",
      columns: [
        { name: "tenant_id", type: "text" },
        { name: "edit_meta", type: "text" },
      ],
    },
    { name: "local_kv", localOnly: true, columns: [{ name: "value", type: "text" }] },
  ]);
  assert.deepEqual(
    merged.map((t) => t.name),
    ["leads", "local_kv", "events", "team_conversations", "note_entries", "consent_texts", "help_requests"],
  );
  const leads = merged.find((t) => t.name === "leads")!;
  for (const c of LEADS_TABLE.columns)
    assert.ok(
      leads.columns.some((x) => x.name === c.name),
      c.name,
    );
  assert.ok(
    leads.columns.some((x) => x.name === "edit_meta"),
    "device bookkeeping columns stay",
  );
  for (const c of TEAM_VIEW_FORBIDDEN) assert.ok(!TEAM_CONVERSATIONS_TABLE.columns.some((x) => x.name === c), c);
  assert.equal(new Set(DEVICE_TABLES.map((t) => t.name)).size, DEVICE_TABLES.length);
});

test("a deadlock or a concurrent-merge FK race is a retryable rejection, not a stuck sync issue", async () => {
  const t = { v: 1_800_000_000_000 };
  const a = new HlcSource("devA", clockAt(t));
  const s = memoryStore(() => "user:devA");
  const m = noteCreate(a, { leadId: LEAD, body: "x" });
  const base = s;
  // a store whose persist fails like Postgres under a deadlock
  const store: BatchStore = {
    seen: async () => null,
    lock: async () => {},
    load: async () => null,
    authorize: async () => null,
    persist: async () => {
      throw new Error("no");
    },
    remember: async () => {
      throw new Error("a transient failure must not be remembered");
    },
    isolate: async (fn) => fn(),
    notes: {
      author: () => "user:devA",
      load: async () => null,
      authorize: async () => null,
      persist: async () => {
        throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
      },
    },
  };
  const r = await applyBatchCore(store, { device_id: "devA", mutations: [m] }, { nowMs: t.v });
  assert.deepEqual(
    r.rejected.map((x) => [x.code, x.retryable]),
    [["deferred", true]],
  );
  assert.ok(base);
});
