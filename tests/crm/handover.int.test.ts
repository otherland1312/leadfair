// @relation(US-241, US-417, US-344, scope=file)
// Hand-over: phone: queued `handover` mutation, sync contract 1.6 and console: every open
// conversation of a member in one step. Owner rules (roles that own, event access; plus an active
// membership), the note as a team entry, audit, the CRM owner via the guarded owner path (migration 0752), team view
// carrying the hand-over to the new owner's phone, offline queue order, cross-tenant probes.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { handoverMutation } from "@leadfair/sync-core";
import { harness, type Harness } from "../helpers/harness.ts";
import { member, NoteDevice } from "../sync/sync-helpers.ts";
import { allSynced, quiet } from "./crm-helpers.ts";

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Member = Awaited<ReturnType<typeof member>>;
let ws: Ws;
let e2 = "";
let anna: Member; // booth staff, captures
let jonas: Member; // booth staff, receives
let mia: Member; // expert
let viewer: Member;
let hall2: Member; // booth staff of the other event only
let mgr: Member; // event manager
const uid = (m: Member) => m.ref.slice(5);
const dA = new NoteDevice();

const row = async (id: string, t = ws) =>
  (
    await h.db.read(t.tenantId, (q) =>
      q.query(
        "select owner_user_id, owner_label, owner_source, handed_by_user_id, handed_by_label, handed_at, handover_note_id from lead where id = $1",
        [id],
      ),
    )
  ).rows[0];
const audits = async (id: string, action: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select diff from audit_log where entity_id = $1 and action = $2", [id, action]),
    )
  ).rows;

async function capture(
  dev: NoteDevice,
  who: Member,
  o: { email?: string; eventId?: string; completed?: boolean } = {},
) {
  const c = dev.create(o.eventId ?? ws.eventId, {
    contact: {
      firstName: "Vera",
      lastName: "Visitor",
      email: o.email ?? `vera-${Math.random().toString(36).slice(2, 8)}@handover.test`,
      company: "Visitor GmbH",
    },
    answers: { interest: ["Drives"], followup: "Offer" },
    completed: o.completed ?? false,
  });
  const r = await dev.send(h, who.token, [c]);
  assert.equal(r.json.applied.length, 1, r.text);
  return c.id;
}

before(async () => {
  h = await harness();
  ws = await h.workspace("Handover");
  e2 = (
    await h.call("POST", "/api/events", {
      token: ws.ownerToken,
      body: { slug: "hall-2", name: "Hall 2", questionnaire: { id: "q2", title: "Q2", questions: [] } },
    })
  ).json.id;
  anna = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "anna");
  jonas = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "jonas");
  mia = await member(h, ws.ownerToken, "expert", null, "mia");
  viewer = await member(h, ws.ownerToken, "viewer", null, "viewer");
  hall2 = await member(h, ws.ownerToken, "booth_staff", [e2], "hall2");
  mgr = await member(h, ws.ownerToken, "event_manager", null, "mgr");
});
after(async () => h?.stop());

// @relation(US-241, scope=range_start)
describe("hand a conversation to a colleague from the phone", () => {
  // @relation(US-241-AC1, US-241-AC3, scope=range_start)
  test("the hand-over sets the owner (manual), writes the note as a team entry, is audited once, reaches the team view and the CRM owner", async () => {
    const fake = h.fakeCrm(ws.tenantId);
    fake.owners.set(jonas.email, "crm-user-jonas");
    const id = await capture(dA, anna, { completed: true, email: "vera.crm@handover.test" });
    await allSynced(h, ws, [id]);
    const m = handoverMutation(dA.hlc, {
      leadId: id,
      toUserId: uid(jonas),
      note: "  Hydraulics question, please come to the booth  ",
    });
    const r = await dA.send(h, anna.token, [m]);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.rejected, []);
    assert.equal(r.json.applied.length, 1);
    const l = await row(id);
    assert.equal(l.owner_user_id, uid(jonas));
    assert.equal(l.owner_source, "manual", "a person's choice: routing never changes it again");
    assert.equal(l.handed_by_user_id, uid(anna));
    assert.ok(l.handed_at);
    const noteId = m.patches.find((p) => p.path === "noteId")!.value as string;
    assert.equal(l.handover_note_id, noteId);
    const note = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select body, visibility, author_principal from note_entry where id = $1", [noteId]),
      )
    ).rows[0];
    assert.deepEqual(
      [note.body, note.visibility, note.author_principal],
      ["Hydraulics question, please come to the booth", "team", anna.ref],
    );
    const a = await audits(id, "lead.handed_over");
    assert.equal(a.length, 1);
    assert.deepEqual([a[0].diff.to, a[0].diff.via, a[0].diff.note], [uid(jonas), "phone", true]);
    // the new owner's phone gets it through the team view (contract 1.6)
    const tv = (
      await h.owner.query(
        "select owner_user_id, handed_by_user_id, handed_by_label, handed_at, handover_note_id from sync.team_conversation_v where id = $1",
        [id],
      )
    ).rows[0];
    assert.equal(tv.owner_user_id, uid(jonas));
    assert.equal(tv.handed_by_user_id, uid(anna));
    assert.match(tv.handed_by_label, /anna/);
    assert.equal(tv.handover_note_id, noteId);
    const team = await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: jonas.token });
    assert.equal(team.json.conversations.find((x: any) => x.id === id).handed_by_user_id, uid(anna));
    // CRM owner: the guarded owner correction pushes the conversation again
    await h.until(
      async () =>
        [...fake.contacts.values()].find((c) => c.email === "vera.crm@handover.test")?.ownerId === "crm-user-jonas",
      30_000,
    );
    // a replay (the phone did not see the answer) changes nothing and audits nothing
    const again = await dA.send(h, anna.token, [m]);
    assert.equal(again.json.applied[0].replayed, true);
    assert.equal((await audits(id, "lead.handed_over")).length, 1);
    assert.equal(
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query("select count(*)::int as n from note_entry where lead_id = $1", [id]),
        )
      ).rows[0].n,
      1,
    );
    await quiet(h);
  });
  // @relation(US-241-AC1, US-241-AC3, scope=range_end)

  // @relation(US-241-AC1, US-344, scope=range_start)
  test("offline queue: capture and hand-over queued together apply in order; a refused create takes its hand-over with it", async () => {
    const dev = new NoteDevice();
    const c = dev.create(ws.eventId, {
      contact: { firstName: "Otto", lastName: "Offline", email: "otto@handover.test" },
    });
    const hm = handoverMutation(dev.hlc, { leadId: c.id, toUserId: uid(mia) });
    const r = await dev.send(h, anna.token, [c, hm]);
    assert.equal(r.json.applied.length, 2, r.text);
    assert.equal((await row(c.id)).owner_user_id, uid(mia), "an expert may own (owner roles)");
    // a create outside Anna's scope is refused; the queued hand-over shares the refusal
    const bad = dev.create(e2, { contact: { firstName: "Nope", lastName: "Scope" } });
    const r2 = await dev.send(h, anna.token, [
      bad,
      handoverMutation(dev.hlc, { leadId: bad.id, toUserId: uid(jonas) }),
    ]);
    assert.equal(r2.json.rejected.length, 2, r2.text);
  });
  // @relation(US-241-AC1, US-344, scope=range_end)

  // @relation(US-241, scope=range_start)
  test("owner rules: read-only roles, colleagues without the event, ended access cannot take it (with the reason); only capturer, owner or managers hand over", async () => {
    const id = await capture(dA, anna);
    const send = async (who: Member, to: string, dev = dA) =>
      (await dev.send(h, who.token, [handoverMutation(dev.hlc, { leadId: id, toUserId: to })])).json;
    let r = await send(anna, uid(viewer));
    assert.equal(r.rejected[0].code, "owner_not_allowed");
    assert.match(r.rejected[0].reason, /role viewer cannot own/);
    r = await send(anna, uid(hall2));
    assert.match(r.rejected[0].reason, /no access to this event/);
    assert.equal((await row(id)).owner_user_id, uid(anna), "nothing changed");
    // Jonas is neither capturer nor owner
    const dJ = new NoteDevice();
    r = await send(jonas, uid(mia), dJ);
    assert.equal(r.rejected[0].code, "forbidden");
    // handed to Jonas, he may hand it on; the event manager may hand any conversation
    assert.equal((await send(anna, uid(jonas))).applied.length, 1);
    assert.equal((await send(jonas, uid(mia), dJ)).applied.length, 1);
    assert.equal((await row(id)).handed_by_user_id, uid(jonas));
    assert.equal((await send(mgr, uid(anna), new NoteDevice())).applied.length, 1);
    // access ended
    const temp = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "temp");
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q("update membership set access_until = now() - interval '1 minute' where user_id = $1", [uid(temp)]),
    );
    r = await send(anna, uid(temp));
    assert.match(r.rejected[0].reason, /access .* has ended/);
  });
  // @relation(US-241, scope=range_end)

  test("TST cross-tenant: another workspace's conversation is unknown, another workspace's member cannot receive", async () => {
    const ws2 = await h.workspace("Handover2");
    const stranger = await member(h, ws2.ownerToken, "booth_staff", null, "stranger");
    const id = await capture(dA, anna);
    let r = (await dA.send(h, anna.token, [handoverMutation(dA.hlc, { leadId: id, toUserId: uid(stranger) })])).json;
    assert.equal(r.rejected[0].code, "owner_not_allowed");
    const dS = new NoteDevice();
    r = (await dS.send(h, stranger.token, [handoverMutation(dS.hlc, { leadId: id, toUserId: uid(stranger) })])).json;
    assert.equal(r.rejected[0].code, "unknown_lead");
    assert.equal((await row(id)).owner_user_id, uid(anna));
    // console routes: another workspace sees nothing of this member
    const pv = await h.call("GET", `/api/members/${uid(anna)}/handover-preview`, { token: ws2.ownerToken });
    assert.deepEqual(pv.json.total, 0);
    const mv = await h.call("POST", `/api/members/${uid(anna)}/handover`, {
      token: ws2.ownerToken,
      body: { toUserId: uid(stranger), eventId: null },
    });
    assert.equal(mv.status, 200);
    assert.equal(mv.json.moved, 0);
    assert.equal((await row(id)).owner_user_id, uid(anna));
    assert.equal(
      (await h.call("GET", `/api/members/${uid(anna)}/handover-preview?event=${ws.eventId}`, { token: ws2.ownerToken }))
        .json.total,
      0,
      "RLS: a foreign event id shows nothing",
    );
  });
});
// @relation(US-241, scope=range_end)

// @relation(US-417, scope=range_start)
describe("hand over a departed colleague's conversations (console)", () => {
  // @relation(US-417-AC1, US-417-AC2, scope=range_start)
  test("preview per event, refused when the receiver cannot take an event, then every open conversation in one step, audited, CRM owners updated", async () => {
    const w = await h.workspace("Bulk");
    const ev2 = (
      await h.call("POST", "/api/events", {
        token: w.ownerToken,
        body: { slug: "b2", name: "Bulk Hall 2", questionnaire: { id: "q2", title: "Q2", questions: [] } },
      })
    ).json.id;
    const agency = await member(h, w.ownerToken, "booth_staff", null, "agency");
    const ben = await member(h, w.ownerToken, "booth_staff", [w.eventId], "ben");
    const staff = await member(h, w.ownerToken, "booth_staff", null, "staff");
    const fake = h.fakeCrm(w.tenantId);
    fake.owners.set(ben.email, "crm-user-ben");
    const dev = new NoteDevice();
    const ids: string[] = [];
    for (const [i, ev] of [w.eventId, w.eventId, ev2].entries()) {
      const c = dev.create(ev, {
        contact: { firstName: "Bulk", lastName: `V${i}`, email: `bulk${i}@handover.test`, company: "Bulk AG" },
        answers: { interest: ["Drives"], followup: "Offer" },
        completed: i === 0,
      });
      assert.equal((await dev.send(h, agency.token, [c])).json.applied.length, 1);
      ids.push(c.id);
    }
    const gone = dev.create(w.eventId, { contact: { firstName: "Gone", lastName: "Discarded" } });
    await dev.send(h, agency.token, [gone]);
    await h.db.command({ tenantId: w.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q("update lead set status = 'discarded' where id = $1", [gone.id]),
    );
    await allSynced(h, w, [ids[0]!]);
    const pv = await h.call("GET", `/api/members/${uid(agency)}/handover-preview?to=${uid(ben)}`, {
      token: w.ownerToken,
    });
    assert.equal(pv.status, 200, pv.text);
    assert.equal(pv.json.total, 3, "open conversations only (the discarded one is not counted)");
    const byEv = new Map(pv.json.perEvent.map((e: any) => [e.eventId, e]));
    assert.equal((byEv.get(w.eventId) as any).count, 2);
    assert.match((byEv.get(ev2) as any).blocked, /no access to this event/);
    // booth staff cannot; all events at once is refused while Ben cannot take Hall 2 (nothing moves)
    assert.equal(
      (
        await h.call("POST", `/api/members/${uid(agency)}/handover`, {
          token: staff.token,
          body: { toUserId: uid(ben), eventId: w.eventId },
        })
      ).status,
      403,
    );
    const refused = await h.call("POST", `/api/members/${uid(agency)}/handover`, {
      token: w.ownerToken,
      body: { toUserId: uid(ben), eventId: null },
    });
    assert.equal(refused.status, 422, refused.text);
    assert.equal(refused.json.blocked[0].eventId, ev2);
    const owners = async () =>
      (
        await h.db.read(w.tenantId, (q) =>
          q.query("select id, owner_user_id, handed_at from lead where id = any($1)", [ids]),
        )
      ).rows;
    assert.ok((await owners()).every((r) => r.owner_user_id === uid(agency)));
    // the agency member leaves; their conversations are listed as owned by a former member
    assert.equal((await h.call("DELETE", `/api/members/${uid(agency)}`, { token: w.ownerToken })).status, 200);
    const former = await h.call("GET", "/api/handover/former-owners", { token: w.ownerToken });
    assert.deepEqual(
      former.json.map((f: any) => [f.userId, f.count]),
      [[uid(agency), 3]],
    );
    const ok = await h.call("POST", `/api/members/${uid(agency)}/handover`, {
      token: w.ownerToken,
      body: { toUserId: uid(ben), eventId: w.eventId },
    });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.moved, 2);
    const after = await owners();
    const moved = after.filter((r) => r.owner_user_id === uid(ben));
    assert.equal(moved.length, 2);
    assert.equal(
      new Set(moved.map((r) => new Date(r.handed_at).toISOString())).size,
      1,
      "one hand-over time: the phone shows one summary",
    );
    assert.equal(after.find((r) => r.id === ids[2])!.owner_user_id, uid(agency), "Hall 2 stays");
    const per = (
      await h.db.read(w.tenantId, (q) =>
        q.query("select count(*)::int as n from audit_log where action = 'lead.handed_over' and entity_id = any($1)", [
          ids,
        ]),
      )
    ).rows[0].n;
    assert.equal(per, 2);
    const sum = (
      await h.db.read(w.tenantId, (q) =>
        q.query("select diff from audit_log where action = 'member.conversations_handed_over' and entity_id = $1", [
          uid(agency),
        ]),
      )
    ).rows;
    assert.equal(sum.length, 1);
    assert.equal(sum[0].diff.count, 2);
    await h.until(
      async () =>
        [...fake.contacts.values()].find((c) => c.email === "bulk0@handover.test")?.ownerId === "crm-user-ben",
      30_000,
    );
    await quiet(h);
  });
  // @relation(US-417-AC1, US-417-AC2, scope=range_end)
});
// @relation(US-417, scope=range_end)
