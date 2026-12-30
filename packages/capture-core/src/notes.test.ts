// @relation(REQ-F-035, REQ-F-037, US-210a, US-219, scope=file)
// The device uploader sends the note log as `entity: "note_entry"`
// mutations, in the queue order across leads and note entries; rating / contact type are LWW lead paths.
// The server side merges with the same sync-core code (applyNoteMutation): concurrent offline entries
// of two phones both survive and order by their creation HLC.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { applyNoteMutation, noteOrder, type Mutation, type ServerNoteRecord } from "@leadfair/sync-core";
import { openDevice } from "./device.ts";
import { LeadRepo } from "./repo.ts";
import { NoteInvalid, NoteRepo } from "./notes.ts";
import { crudToMutation } from "./upload.ts";
import { SqliteLocalDb } from "./testing/sqlite.ts";

const EVENT = "0193a6c0-0000-7000-8000-0000000000e1";
const rnd = (n: number) => new Uint8Array(randomBytes(n));

async function phone(t0: number) {
  let now = t0;
  const clock = { now: () => now };
  const db = new SqliteLocalDb();
  const device = await openDevice(db, { clock, random: rnd });
  return {
    db,
    device,
    repo: new LeadRepo(device),
    notes: new NoteRepo(device, { authorLabel: "Jonas" }),
    tick: (ms = 1) => (now += ms),
  };
}

async function queued(db: SqliteLocalDb): Promise<Mutation[]> {
  const b = await db.getCrudBatch(100);
  return (b?.crud ?? []).map(crudToMutation).filter((m): m is Mutation => m !== null);
}

// @relation(US-210a, scope=range_start)
describe("note log upload", () => {
  test("create / edit / delete become note_entry mutations after the lead's create, in queue order", async () => {
    const p = await phone(Date.parse("2026-11-28T09:00:00Z"));
    const lead = await p.repo.create({
      eventId: EVENT,
      source: "manual",
      capturedBy: "jonas",
      contact: { lastName: "Muster" },
    });
    p.tick();
    await p.repo.setRating(lead, "A");
    await p.repo.setContactType(lead, "customer");
    const n1 = await p.notes.add(lead, "  wants a demo in May  ");
    p.tick();
    await p.notes.edit(n1, "wants a demo in June");
    const n2 = await p.notes.add(lead, "send the brochure");
    await p.notes.remove(n2);
    assert.deepEqual(
      (await p.notes.list(lead)).map((n) => n.body),
      ["wants a demo in June"],
    );
    await assert.rejects(p.notes.add(lead, "   "), NoteInvalid);

    const ms = await queued(p.db);
    assert.deepEqual(
      ms.map((m) => `${m.entity}:${m.patches.map((x) => x.path).join(",")}`),
      [
        "lead:capturedAt,capturedBy,contact.lastName,eventId,source,status",
        "lead:rating",
        "lead:contactType",
        "note_entry:body,createdAt,leadId",
        "note_entry:body",
        "note_entry:body,createdAt,leadId",
        "note_entry:deletedAt",
      ],
    );
    const create = ms[3]!;
    assert.equal(create.id, n1);
    assert.deepEqual(Object.fromEntries(create.patches.map((x) => [x.path, x.value])).body, "wants a demo in May");
    assert.equal(Object.fromEntries(create.patches.map((x) => [x.path, x.value])).leadId, lead);
    assert.equal(ms[1]!.patches[0]!.value, "A");
    assert.equal(ms[2]!.patches[0]!.value, "customer");
    assert.equal(ms[6]!.id, n2);
    assert.match(String(ms[6]!.patches[0]!.value), /^2026-11-28T/);
    // the local row's order key is the creation clock the server stores (note.hlc = first patch hlc)
    const row = (await p.notes.list(lead))[0]!;
    assert.equal(row.hlc, [...create.patches.map((x) => x.hlc)].sort()[0]);
  });

  test("share = one visibility patch (team) in the queue; an unknown entry is refused", async () => {
    const p = await phone(Date.parse("2026-11-28T09:00:00Z"));
    const lead = await p.repo.create({
      eventId: EVENT,
      source: "manual",
      capturedBy: "jonas",
      contact: { lastName: "Muster" },
    });
    const n = await p.notes.add(lead, "private note");
    p.tick();
    await p.notes.share(n);
    const ms = await queued(p.db);
    const last = ms.at(-1)!;
    assert.equal(last.entity, "note_entry");
    assert.equal(last.id, n);
    assert.deepEqual(
      last.patches.map((x) => [x.path, x.value]),
      [["visibility", "team"]],
    );
    await assert.rejects(p.notes.share("0193a6c0-0000-7000-8000-00000000ffff"));
  });

  test("two phones offline: both entries survive and every replica orders them the same way", async () => {
    const a = await phone(Date.parse("2026-11-28T10:00:00Z"));
    const b = await phone(Date.parse("2026-11-28T10:00:00Z")); // the same millisecond: the order is still total
    const lead = "0193a6c0-0000-7000-8000-00000000c0de";
    const na = await a.notes.add(lead, "from Jonas");
    const nb = await b.notes.add(lead, "from Mia");
    const server = new Map<string, ServerNoteRecord>();
    for (const m of [...(await queued(b.db)), ...(await queued(a.db))]) {
      const r = applyNoteMutation(server.get(m.id) ?? null, m, {
        writer: "dev",
        nowMs: Date.parse("2026-11-28T10:00:01Z"),
        author: m.id === na ? "user:a" : "user:b",
      });
      assert.equal(r.kind, "applied");
      if (r.kind === "applied") server.set(m.id, r.record);
    }
    const order = noteOrder([...server.values()].map((r) => ({ id: r.note.id, hlc: r.note.hlc })));
    assert.equal(order.length, 2);
    const local = noteOrder([...(await a.notes.list(lead)), ...(await b.notes.list(lead))]);
    assert.deepEqual(
      local.map((n) => n.id),
      order.map((n) => n.id),
    );
    assert.deepEqual(new Set(order.map((n) => n.id)), new Set([na, nb]));
  });
});
// @relation(US-210a, scope=range_end)
