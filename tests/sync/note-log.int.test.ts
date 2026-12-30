// @relation(US-210a, scope=file)
// The note log of a conversation on the server. Append-only entries with author and
// time; colleagues of the event team append, authors edit / delete only their own; concurrent offline
// entries from several phones all survive in time order (ADR-003 exception: no per-field LWW on notes);
// the legacy lead.notes field is mirrored into one entry. Chaos: N devices x M entries, shuffled,
// duplicated and replayed batches -> every entry exactly once, same order everywhere.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { noteOrder } from "@leadfair/sync-core";
import { harness, type Harness } from "../helpers/harness.ts";
import { member, NoteDevice } from "./sync-helpers.ts";

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let ws: Ws & { e2: string };
let jonas: Awaited<ReturnType<typeof member>>;
let mia: Awaited<ReturnType<typeof member>>;
let conv = "";
const dJ = new NoteDevice();

const entries = async (leadId: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select id, author_principal, author_label, body, hlc, edited_at, deleted_at, origin from note_entry where lead_id = $1 order by hlc, id",
        [leadId],
      ),
    )
  ).rows;

before(async () => {
  h = await harness();
  const w = await h.workspace("Notes");
  const e2 = await h.call("POST", "/api/events", {
    token: w.ownerToken,
    body: { slug: "other", name: "Other", questionnaire: { id: "q", title: "Q", questions: [] } },
  });
  ws = { ...w, e2: e2.json.id };
  jonas = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "jonas");
  mia = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "mia");
  const c = dJ.create(ws.eventId, { contact: { firstName: "Vera", lastName: "Visitor", email: "vera@notes.test" } });
  assert.equal(
    (await dJ.send(h, jonas.token, [c, dJ.note(c.id, "Jonas: interested in drives")])).json.applied.length,
    2,
  );
  conv = c.id;
});
after(async () => h?.stop());

// @relation(US-210a, scope=range_start)
describe("note log", () => {
  // @relation(US-210a-AC2, scope=range_start)
  test("a colleague's note is a new entry with her name and time; Jonas's entries are unchanged", async () => {
    const before = await entries(conv);
    const dM = new NoteDevice();
    const m = dM.note(conv, "Mia: wants a demo");
    const r = await dM.send(h, mia.token, [m]);
    assert.equal(r.json.applied.length, 1, r.text);
    const after = await entries(conv);
    assert.equal(after.length, before.length + 1);
    assert.deepEqual(
      after.filter((x) => x.id !== m.id),
      before,
      "Jonas's entries unchanged",
    );
    const mine = after.find((x) => x.id === m.id)!;
    assert.equal(mine.author_principal, mia.ref);
    assert.match(mine.author_label, /^mia-/);
    assert.equal(mine.body, "Mia: wants a demo");
    // the conversation itself is not touched by a note (no lead write, no CRM re-push)
    const v = (await h.db.read(ws.tenantId, (q) => q.query("select notes, version from lead where id = $1", [conv])))
      .rows[0];
    assert.deepEqual([v.notes, v.version], [null, 1]);
  });
  // @relation(US-210a-AC2, scope=range_end)

  // @relation(US-210a-AC3, scope=range_start)
  test("two phones add entries offline at the same time: after sync both exist, in time order, on every replay order", async () => {
    const d1 = new NoteDevice();
    const d2 = new NoteDevice();
    const a = d1.note(conv, "offline A");
    const b = d2.note(conv, "offline B");
    // B uploads first, A later; then both re-send (lost responses)
    assert.equal((await d2.send(h, mia.token, [b])).json.applied.length, 1);
    assert.equal((await d1.send(h, jonas.token, [a])).json.applied.length, 1);
    const again = await d1.send(h, jonas.token, [a]);
    assert.equal(again.json.applied[0].replayed, true);
    await d2.send(h, mia.token, [b]);
    const all = await entries(conv);
    const ours = all.filter((x) => [a.id, b.id].includes(x.id));
    assert.equal(ours.length, 2, "both survive, once each");
    assert.deepEqual(
      ours.map((x) => x.id),
      noteOrder([
        { id: a.id, hlc: a.patches[0]!.hlc },
        { id: b.id, hlc: b.patches[0]!.hlc },
      ]).map((x) => x.id),
      "ordered by creation HLC",
    );
  });
  // @relation(US-210a-AC3, scope=range_end)

  // @relation(US-210a-AC3, scope=range_start)
  test("chaos: 5 devices x 12 entries, shuffled batches with duplicates -> every entry exactly once, deterministic order", async () => {
    const devs = Array.from({ length: 5 }, () => new NoteDevice());
    const tokens = [jonas.token, mia.token, jonas.token, mia.token, ws.ownerToken];
    const made = devs.map((d, i) => Array.from({ length: 12 }, (_, k) => d.note(conv, `chaos ${i}.${k}`)));
    let seed = 42;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < devs.length; i++) {
      // each device: its entries in random-size batches, some batches twice, in device order (offline queue)
      const list = made[i]!;
      jobs.push(
        (async () => {
          let at = 0;
          while (at < list.length) {
            const n = 1 + Math.floor(rnd() * 4);
            const batch = list.slice(at, at + n);
            const r = await devs[i]!.send(h, tokens[i]!, batch);
            assert.equal(r.status, 200, r.text);
            if (rnd() < 0.4) await devs[i]!.send(h, tokens[i]!, batch);
            at += n;
          }
        })(),
      );
    }
    await Promise.all(jobs);
    const stored = await entries(conv);
    const want = made.flat();
    for (const m of want) assert.equal(stored.filter((x) => x.id === m.id).length, 1, `entry ${m.id} once`);
    const chaos = stored.filter((x) => x.body.startsWith("chaos "));
    assert.equal(chaos.length, want.length, "none lost, none duplicated");
    assert.deepEqual(
      chaos.map((x) => x.id),
      noteOrder(chaos).map((x) => x.id),
      "the stored order is the creation-HLC order",
    );
  });
  // @relation(US-210a-AC3, scope=range_end)

  // @relation(US-210a-AC4, scope=range_start)
  test("server only the author edits or deletes; an edit is marked, a delete scrubs the text and is final", async () => {
    const dM = new NoteDevice();
    const n = dM.note(conv, "Mia draft");
    await dM.send(h, mia.token, [n]);
    const byJonas = await dJ.send(h, jonas.token, [dJ.noteEdit(n.id, "hijacked")]);
    assert.deepEqual(
      byJonas.json.rejected.map((x: any) => x.code),
      ["forbidden"],
    );
    const byOwner = await new NoteDevice().send(h, ws.ownerToken, [new NoteDevice().noteDelete(n.id)]);
    assert.equal(byOwner.status, 200);
    assert.equal(
      (await entries(conv)).find((x) => x.id === n.id)!.deleted_at,
      null,
      "not even the owner deletes another author's entry",
    );
    const ed = await dM.send(h, mia.token, [dM.noteEdit(n.id, "Mia: final text")]);
    assert.equal(ed.json.applied.length, 1, ed.text);
    let row = (await entries(conv)).find((x) => x.id === n.id)!;
    assert.equal(row.body, "Mia: final text");
    assert.ok(row.edited_at, "edited marker");
    await dM.send(h, mia.token, [dM.noteDelete(n.id)]);
    row = (await entries(conv)).find((x) => x.id === n.id)!;
    assert.ok(row.deleted_at);
    assert.equal(row.body, "", "the text is scrubbed");
    const late = await dM.send(h, mia.token, [dM.noteEdit(n.id, "resurrect")]);
    assert.deepEqual(
      late.json.applied[0].dropped.map((x: any) => x.code),
      ["deleted"],
    );
    assert.equal((await entries(conv)).find((x) => x.id === n.id)!.body, "");
    // a create with an id that belongs to another author's entry is an edit attempt, and refused
    const steal = await dJ.send(h, jonas.token, [dJ.note(conv, "steal", { id: n.id })]);
    assert.deepEqual(
      steal.json.rejected.map((x: any) => x.code),
      ["forbidden"],
    );
  });
  // @relation(US-210a-AC4, scope=range_end)

  // @relation(US-210a-AC6, scope=range_start)
  test("booth staff, expert and event manager of the event append; reviewer and read-only only read; other events refused", async () => {
    const cases: [string, string[] | null, boolean][] = [
      ["booth_staff", [ws.eventId], true],
      ["expert", [ws.eventId], true],
      ["event_manager", [ws.eventId], true],
      ["reviewer", [ws.eventId], false],
      ["viewer", null, false],
      ["booth_staff", [ws.e2], false],
    ];
    for (const [role, scopes, ok] of cases) {
      const u = await member(h, ws.ownerToken, role, scopes, `r${role}`);
      const d = new NoteDevice();
      const r = await d.send(h, u.token, [d.note(conv, `${role} note`)]);
      if (role === "reviewer" || role === "viewer") {
        // no lead.capture: the write path itself is closed to them
        assert.equal(r.status, 403, `${role}: ${r.text}`);
      } else {
        assert.equal(r.status, 200, `${role}: ${r.text}`);
        assert.equal(r.json.applied.length, ok ? 1 : 0, `${role} ${JSON.stringify(scopes)}: ${r.text}`);
        if (!ok) assert.equal(r.json.rejected[0].code, "forbidden");
      }
      // reading: every team role sees the log of the event
      const read = await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: u.token });
      assert.equal(read.status, scopes?.includes(ws.e2) ? 403 : 200, `${role} reads the team view`);
      if (read.status === 200) assert.ok(read.json.notes.some((x: any) => x.lead_id === conv));
    }
  });
  // @relation(US-210a-AC6, scope=range_end)

  test("a note naming an unknown or erased conversation is refused and kept on the phone (sync issue)", async () => {
    const d = new NoteDevice();
    const r = await d.send(h, jonas.token, [d.note("01900000-0000-7000-8000-000000000000", "nowhere")]);
    assert.deepEqual(
      r.json.rejected.map((x: any) => [x.code, x.retryable]),
      [["unknown_lead", false]],
    );
  });

  test("legacy lead.notes is mirrored into one entry (origin legacy); clearing it removes the entry", async () => {
    const d = new NoteDevice();
    const c = d.create(ws.eventId, { contact: { lastName: "Legacy" } });
    await d.send(h, jonas.token, [c, d.edit(c.id, { notes: "old app note" })]);
    let rows = await entries(c.id);
    assert.deepEqual(
      rows.map((x) => [x.origin, x.body, x.author_principal]),
      [["legacy", "old app note", jonas.ref]],
    );
    await d.send(h, jonas.token, [d.edit(c.id, { notes: "old app note, edited" })]);
    rows = await entries(c.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.body, "old app note, edited");
    assert.ok(rows[0]!.edited_at);
    await d.send(h, jonas.token, [d.edit(c.id, { notes: null })]);
    assert.equal((await entries(c.id)).length, 0);
  });

  // @relation(US-210a-AC4, scope=range_start)
  test("the capturer deletes the legacy entry through the log: lead.notes is cleared and no later write brings the text back", async () => {
    const d = new NoteDevice();
    const c = d.create(ws.eventId, { contact: { lastName: "LegacyDel" } });
    await d.send(h, jonas.token, [c, d.edit(c.id, { notes: "private mobile +49 170 1234" })]);
    const legacy = (await entries(c.id))[0]!;
    assert.equal(legacy.origin, "legacy");
    const del = await d.send(h, jonas.token, [d.noteDelete(legacy.id)]);
    assert.equal(del.json.applied.length, 1, del.text);
    const lead = async () =>
      (await h.db.read(ws.tenantId, (q) => q.query("select notes from lead where id = $1", [c.id]))).rows[0].notes;
    assert.equal(await lead(), null, "lead.notes cleared with the delete");
    // an older app writes the field again (higher clock), and the web path does too
    await d.send(h, jonas.token, [d.edit(c.id, { notes: "private mobile +49 170 1234 (edited)" })]);
    assert.equal(await lead(), null, "ignored: the deletion is final");
    const row = (await entries(c.id)).find((x) => x.id === legacy.id)!;
    assert.ok(row.deleted_at);
    assert.equal(row.body, "", "the tombstone keeps no text");
  });
  // @relation(US-210a-AC4, scope=range_end)

  test("an edit of the legacy entry through the log is written to lead.notes (one text, no second source)", async () => {
    const d = new NoteDevice();
    const c = d.create(ws.eventId, { contact: { lastName: "LegacyEdit" } });
    await d.send(h, jonas.token, [c, d.edit(c.id, { notes: "first text" })]);
    const legacy = (await entries(c.id))[0]!;
    await d.send(h, jonas.token, [d.noteEdit(legacy.id, "edited in the log")]);
    const notes = (await h.db.read(ws.tenantId, (q) => q.query("select notes from lead where id = $1", [c.id]))).rows[0]
      .notes;
    assert.equal(notes, "edited in the log");
    assert.equal((await entries(c.id))[0]!.body, "edited in the log");
  });

  test("the database keeps entries append-only and author-bound (no app path can rewrite or un-delete one)", async () => {
    const d = new NoteDevice();
    const n = d.note(conv, "guarded");
    await d.send(h, jonas.token, [n]);
    const sql = (q: string) =>
      h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) => tx.q(q, [n.id]));
    await assert.rejects(
      sql("update note_entry set author_principal = 'user:00000000-0000-4000-8000-000000000000' where id = $1"),
      /never change/,
    );
    await assert.rejects(sql("update note_entry set hlc = '000000000000001.000000.x' where id = $1"), /never change/);
    await d.send(h, jonas.token, [d.noteDelete(n.id)]);
    await assert.rejects(sql("update note_entry set body = 'back', deleted_at = null where id = $1"), /final/);
  });

  test("a discarded conversation keeps its notes for its capturer; colleagues can no longer append", async () => {
    const d = new NoteDevice();
    const c = d.create(ws.eventId, { contact: { lastName: "Discard" } });
    const n = d.note(c.id, "before discard");
    await d.send(h, jonas.token, [c, n]);
    await d.send(h, jonas.token, [d.edit(c.id, { status: "discarded" })]);
    const proj = (await h.owner.query("select audience from sync.note_entry_v where id = $1", [n.id])).rows;
    assert.deepEqual(
      proj.map((r) => r.audience),
      ["owner"],
      "still on the capturer's phone (own_notes), not in the team bucket",
    );
    const dm = new NoteDevice();
    assert.deepEqual(
      (await dm.send(h, mia.token, [dm.note(c.id, "late")])).json.rejected.map((x: any) => x.code),
      ["forbidden"],
    );
    assert.equal(
      (await d.send(h, jonas.token, [d.note(c.id, "own note")])).json.applied.length,
      1,
      "the capturer still writes",
    );
  });

  test("a backdated entry cannot jump to the top of the log", async () => {
    const old = new NoteDevice(undefined, { now: () => Date.now() - 60 * 86_400_000 });
    const m = old.note(conv, "backdated", { createdAt: new Date(Date.now() - 60 * 86_400_000).toISOString() });
    await old.send(h, jonas.token, [m]);
    const row = (await entries(conv)).find((x) => x.id === m.id)!;
    assert.ok(row.hlc > String(Date.now() - 15 * 86_400_000).padStart(15, "0"), `order key clamped: ${row.hlc}`);
    const created = (
      await h.db.read(ws.tenantId, (q) => q.query("select created_at from note_entry where id = $1", [m.id]))
    ).rows[0].created_at as Date;
    assert.ok(+created > Date.now() - 15 * 86_400_000);
  });

  // @relation(US-210a-AC3, scope=range_start)
  test("parallel uploads (separate transactions): many authors append while one author edits and deletes on two phones; all converge", async () => {
    const authors = [jonas, mia, jonas, mia];
    const devs = authors.map(() => new NoteDevice());
    const mine = devs[0]!.note(conv, "contested");
    await devs[0]!.send(h, jonas.token, [mine]);
    const phone2 = new NoteDevice();
    const appends = devs.map((d, i) => Array.from({ length: 6 }, (_, k) => d.note(conv, `parallel ${i}.${k}`)));
    const results = await Promise.all([
      ...devs.map((d, i) => d.send(h, authors[i]!.token, appends[i]!)),
      devs[0]!.send(h, jonas.token, [devs[0]!.noteEdit(mine.id, "edited on phone 1")]),
      phone2.send(h, jonas.token, [phone2.noteDelete(mine.id)]),
      ...devs.map((d, i) => d.send(h, authors[i]!.token, appends[i]!)),
    ]);
    for (const r of results) assert.equal(r.status, 200, r.text);
    for (const r of results)
      assert.ok(
        r.json.rejected.every((x: any) => x.code === "deferred"),
        JSON.stringify(r.json.rejected),
      );
    // deferred ones (lock races) are sent again, like the uploader does
    for (let i = 0; i < devs.length; i++) await devs[i]!.send(h, authors[i]!.token, appends[i]!);
    const stored = await entries(conv);
    for (const m of appends.flat())
      assert.equal(stored.filter((x) => x.id === m.id).length, 1, "every entry exactly once");
    const contested = stored.find((x) => x.id === mine.id)!;
    assert.ok(contested.deleted_at && contested.body === "", "delete wins over a concurrent edit: final either way");
  });
  // @relation(US-210a-AC3, scope=range_end)
});
// @relation(US-210a, scope=range_end)
