// @relation(REQ-NF-046, scope=file)
// Frozen sync contract (docs/sync-contract.md) on a PowerSync instance started
// from zero against the dev database's sync database: the snapshot and the live stream deliver the new
// tables (team_conversations, note_entries, consent_texts) and the conversation columns of leads, with
// exactly the contract columns; a colleague's phone gets the team view, never the full row; a deleted
// note and an erased conversation leave the phone.
//   pnpm db:setup && setupSyncDb for LEADFAIR_DB && pnpm test:powersync
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LEADS_TABLE, NOTE_ENTRIES_TABLE, TEAM_CONVERSATIONS_TABLE, TEAM_VIEW_FORBIDDEN } from "@leadfair/sync-core";
import { harness, type Harness } from "../helpers/harness.ts";
import { syncTokenFor } from "../helpers/sync.ts";
import {
  eventually,
  freshPowerSync,
  powerSyncUnavailable,
  stream,
  type PowerSyncInstance,
} from "../helpers/powersync.ts";
import { member, NoteDevice } from "../sync/sync-helpers.ts";

const DEV_DB = process.env.LEADFAIR_DB ?? "leadfair";

let why: string | null = null;
let h: Harness;
let ps: PowerSyncInstance | undefined;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let ws: Ws;
let jonas: Awaited<ReturnType<typeof member>>;
let mia: Awaited<ReturnType<typeof member>>;
const ids = { conv: "", note: "", email: "" };

const tables = async (token: string) => stream(ps!.url, (await syncTokenFor(h, token)).json.token as string);
const cols = (t: { columns: { name: string }[] }) => ["id", ...t.columns.map((c) => c.name)].sort();

before(async () => {
  why = await powerSyncUnavailable();
  if (why) return;
  if (process.env.POWERSYNC_FRESH === "0") {
    why = "POWERSYNC_FRESH=0: this file needs its own instance";
    return;
  }
  h = await harness({ database: DEV_DB });
  const tag = randomUUID().slice(0, 6);
  ws = await h.workspace(`PsWp1${tag}`);
  jonas = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "jonas");
  mia = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "mia");
  // written BEFORE the instance exists: arrives through the snapshot only
  const d = new NoteDevice();
  const c = d.create(ws.eventId, {
    contact: { firstName: "Snap", lastName: "Shot", email: `snap.${tag}@ps.test`, company: "Snap AG" },
  });
  c.patches.push(
    { path: "rating", value: "A", hlc: d.hlc.now(), base: null },
    { path: "contactType", value: "customer", hlc: d.hlc.now(), base: null },
  );
  const n = d.note(c.id, "snapshot note");
  assert.equal((await d.send(h, jonas.token, [c, n])).json.applied.length, 2);
  Object.assign(ids, { conv: c.id, note: n.id, email: `snap.${tag}@ps.test` });
  assert.equal(
    (
      await h.call("POST", "/api/consent-notices", {
        token: ws.ownerToken,
        body: { purpose: "marketing_email", language: "de", version: `ps${tag}`, body: "Einwilligungstext PS" },
      })
    ).status,
    201,
  );
  ps = await freshPowerSync(DEV_DB);
});
after(async () => {
  await ps?.stop();
  await h?.stop();
});

// @relation(TST-073, REQ-NF-046, scope=range_start)
describe("fresh PowerSync instance delivers the frozen contract", () => {
  test("snapshot: the owner's phone gets the full conversation with the new columns; the colleague's the team view and the note; both the texts", async (t) => {
    if (why) return t.skip(why);
    const own = await eventually(async () => {
      const r = await tables(jonas.token);
      return r.get("leads")?.has(ids.conv) && r.get("note_entries")?.has(ids.note) ? r : false;
    }, 60_000);
    const lead = own.get("leads")!.get(ids.conv)!;
    assert.deepEqual(Object.keys(lead).sort(), cols(LEADS_TABLE));
    assert.deepEqual([lead.rating, lead.contact_type], ["A", "customer"]);
    assert.ok(lead.person_id);
    const team = await eventually(async () => {
      const r = await tables(mia.token);
      return r.get("team_conversations")?.has(ids.conv) ? r : false;
    }, 30_000);
    assert.equal(team.get("leads")?.has(ids.conv) ?? false, false, "the colleague never holds the full row");
    const row = team.get("team_conversations")!.get(ids.conv)!;
    assert.deepEqual(Object.keys(row).sort(), cols(TEAM_CONVERSATIONS_TABLE));
    for (const c of TEAM_VIEW_FORBIDDEN) assert.equal(c in row, false, c);
    assert.deepEqual([row.person_name, row.company], ["Snap Shot", "Snap AG"]);
    const note = team.get("note_entries")!.get(ids.note)!;
    assert.deepEqual(Object.keys(note).sort(), cols(NOTE_ENTRIES_TABLE));
    assert.equal(note.body, "snapshot note");
    assert.ok([...(team.get("consent_texts")?.values() ?? [])].some((x) => x.body === "Einwilligungstext PS"));
  });

  test("live: a colleague's note arrives on the owner's phone; a deleted note leaves; an erased conversation leaves every table", async (t) => {
    if (why) return t.skip(why);
    const dM = new NoteDevice();
    const m = dM.note(ids.conv, "Mia live note");
    assert.equal((await dM.send(h, mia.token, [m])).json.applied.length, 1);
    await eventually(async () => (await tables(jonas.token)).get("note_entries")?.get(m.id)?.body === "Mia live note");
    await dM.send(h, mia.token, [dM.noteDelete(m.id)]);
    await eventually(async () => !(await tables(jonas.token)).get("note_entries")?.has(m.id));
    const r = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: {
        kind: "erasure",
        leadIds: [ids.conv],
        confirm: "ERASE",
        subject: { email: ids.email },
        verification: { method: "email_reply", reference: "ps reply" },
      },
    });
    assert.equal(r.status, 200, r.text);
    await eventually(async () => {
      const [a, b] = await Promise.all([tables(jonas.token), tables(mia.token)]);
      return (
        !a.get("leads")?.has(ids.conv) &&
        !a.get("note_entries")?.has(ids.note) &&
        !b.get("team_conversations")?.has(ids.conv) &&
        !b.get("note_entries")?.has(ids.note)
      );
    });
  });
});
// @relation(TST-073, REQ-NF-046, scope=range_end)
