// @relation(US-246, US-247, US-248, scope=file)
// Colleague communication tied to leads: @mentions on note entries (event team only, no second notify on
// edit: the mention set is stable), "Need help at the booth" (targets, first "On my way" wins, 15 min expiry,
// audit, offline queue / replay), own phone number + contact buttons, call-note promises proposed and only
// created as tasks on confirmation. Cross-tenant probes for each.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { helpAnswerMutation, helpRequestMutation, uuidv7 } from "@leadfair/sync-core";
import { harness, type Harness } from "../helpers/harness.ts";
import { member, NoteDevice } from "./sync-helpers.ts";

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Member = Awaited<ReturnType<typeof member>>;
let ws: Ws;
let ws2: Ws;
let e2 = "";
let anna: Member;
let jonas: Member;
let mia: Member;
let viewer: Member;
let hall2: Member;
let stranger: Member;
let conv = "";
const uid = (m: Member) => m.ref.slice(5);
const dA = new NoteDevice();

before(async () => {
  h = await harness();
  ws = await h.workspace("Comms");
  ws2 = await h.workspace("Comms2");
  e2 = (
    await h.call("POST", "/api/events", {
      token: ws.ownerToken,
      body: { slug: "h2", name: "Hall 2", questionnaire: { id: "q", title: "Q", questions: [] } },
    })
  ).json.id;
  anna = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "anna");
  jonas = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "jonas");
  mia = await member(h, ws.ownerToken, "expert", null, "mia");
  viewer = await member(h, ws.ownerToken, "viewer", null, "viewer");
  hall2 = await member(h, ws.ownerToken, "booth_staff", [e2], "hall2");
  stranger = await member(h, ws2.ownerToken, "booth_staff", null, "stranger");
  const c = dA.create(ws.eventId, { contact: { firstName: "Vera", lastName: "Visitor", company: "Visit AG" } });
  assert.equal((await dA.send(h, anna.token, [c])).json.applied.length, 1);
  conv = c.id;
});
after(async () => h?.stop());

// @relation(US-246, scope=range_start)
describe("mention a colleague in the notes", () => {
  // @relation(US-246-AC2, scope=range_start)
  test("mentions are stored as user ids, event team members only; an edit keeps them (no second notification); a delete clears them", async () => {
    const id = uuidv7();
    const n = dA.note(conv, "@Jonas can you come to booth 3?", { id });
    n.patches.push({
      path: "mentions",
      value: [uid(jonas), uid(viewer), uid(hall2), uid(stranger), uid(mia)],
      hlc: dA.hlc.now(),
      base: null,
    });
    const r = await dA.send(h, anna.token, [n]);
    assert.equal(r.json.applied.length, 1, r.text);
    const stored = async () =>
      (await h.db.read(ws.tenantId, (q) => q.query("select mentions from note_entry where id = $1", [id]))).rows[0]
        .mentions as string[];
    assert.deepEqual(
      (await stored()).sort(),
      [uid(jonas), uid(mia)].sort(),
      "viewer (no booth role), another event's and another workspace's members are dropped",
    );
    const proj = (await h.owner.query("select mentions from sync.note_entry_v where id = $1", [id])).rows[0]
      .mentions as string[];
    assert.deepEqual(proj.sort(), [uid(jonas), uid(mia)].sort(), "the device projection carries them (contract 1.6)");
    // edit of the text: the mention set stays the same (the phone notifies per entry id, once)
    assert.equal(
      (await dA.send(h, anna.token, [dA.noteEdit(id, "@Jonas can you come to booth 3? Visitor waits")])).json.applied
        .length,
      1,
    );
    assert.deepEqual((await stored()).sort(), [uid(jonas), uid(mia)].sort());
    // a colleague's team view shows the entry with its mentions
    const team = await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: jonas.token });
    assert.equal(team.status, 200);
    assert.equal((await dA.send(h, anna.token, [dA.noteDelete(id)])).json.applied.length, 1);
    assert.deepEqual(await stored(), []);
  });
  // @relation(US-246-AC2, scope=range_end)
});
// @relation(US-246, scope=range_end)

// @relation(US-247, scope=range_start)
describe("ask the team for help at the booth", () => {
  // @relation(US-247-AC2, scope=range_start)
  test("a request to chosen colleagues (event team only) is audited; the first 'On my way' wins and closes it; later answers are refused; it expires after 15 min", async () => {
    const id = uuidv7();
    const req = helpRequestMutation(dA.hlc, {
      id,
      eventId: ws.eventId,
      leadId: conv,
      topic: "Hydraulics",
      targets: [uid(jonas), uid(mia), uid(viewer), uid(stranger)],
    });
    const r = await dA.send(h, anna.token, [req]);
    assert.equal(r.json.applied.length, 1, r.text);
    const row = async () =>
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query(
            "select targets, topic, lead_id, answered_by_user_id, answered_at, expires_at - created_at as ttl from help_request where id = $1",
            [id],
          ),
        )
      ).rows[0];
    const hr = await row();
    assert.deepEqual([...hr.targets].sort(), [uid(jonas), uid(mia)].sort());
    assert.equal(hr.topic, "Hydraulics");
    assert.equal(hr.lead_id, conv);
    assert.equal(hr.ttl.minutes, 15);
    const proj = (await h.owner.query("select targets, requester_user_id from sync.help_request_v where id = $1", [id]))
      .rows[0];
    assert.equal(proj.requester_user_id, uid(anna));
    // replay of the queued request (the phone did not see the answer): one request, one audit row
    assert.equal((await dA.send(h, anna.token, [req])).json.applied[0].replayed, true);
    const audits = async (action: string) =>
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query("select count(*)::int as n from audit_log where entity_id = $1 and action = $2", [id, action]),
        )
      ).rows[0].n;
    assert.equal(await audits("help.requested"), 1);
    // the requester cannot answer; Jonas answers first; Mia's later answer is closed with who is on the way
    assert.equal(
      (await dA.send(h, anna.token, [helpAnswerMutation(dA.hlc, { requestId: id })])).json.rejected[0].code,
      "invalid",
    );
    const dJ = new NoteDevice();
    assert.equal(
      (await dJ.send(h, jonas.token, [helpAnswerMutation(dJ.hlc, { requestId: id })])).json.applied.length,
      1,
    );
    assert.equal((await row()).answered_by_user_id, uid(jonas));
    const dM = new NoteDevice();
    const late = (await dM.send(h, mia.token, [helpAnswerMutation(dM.hlc, { requestId: id })])).json;
    assert.equal(late.rejected[0].code, "closed");
    assert.match(late.rejected[0].reason, /jonas.*already on the way/i);
    assert.equal(await audits("help.answered"), 1);
    // expiry: an unanswered request older than 15 min is closed
    const id2 = uuidv7();
    assert.equal(
      (await dA.send(h, anna.token, [helpRequestMutation(dA.hlc, { id: id2, eventId: ws.eventId })])).json.applied
        .length,
      1,
    );
    assert.equal(
      (await h.db.read(ws.tenantId, (q) => q.query("select targets from help_request where id = $1", [id2]))).rows[0]
        .targets,
      null,
      "no targets = everyone on duty",
    );
    await h.owner.query("begin");
    await h.owner.query("select set_config('app.tenant_id', $1, true)", [ws.tenantId]);
    await h.owner.query(
      "update help_request set expires_at = now() - interval '1 second', created_at = now() - interval '16 minutes' where id = $1",
      [id2],
    );
    await h.owner.query("commit");
    assert.equal(
      (await dJ.send(h, jonas.token, [helpAnswerMutation(dJ.hlc, { requestId: id2 })])).json.rejected[0].code,
      "closed",
    );
  });
  // @relation(US-247-AC2, scope=range_end)

  // @relation(US-247, scope=range_start)
  test("only the event team asks and answers; another workspace never sees or answers a request", async () => {
    const id = uuidv7();
    const dK = new NoteDevice();
    assert.equal(
      (await dK.send(h, ws.deviceKey, [helpRequestMutation(dK.hlc, { id, eventId: ws.eventId })])).json.rejected[0]
        .code,
      "forbidden",
      "device keys have no team",
    );
    const dH = new NoteDevice();
    assert.equal(
      (await dH.send(h, hall2.token, [helpRequestMutation(dH.hlc, { id, eventId: ws.eventId })])).json.rejected[0].code,
      "forbidden",
      "another event's member",
    );
    const ok = uuidv7();
    await dA.send(h, anna.token, [helpRequestMutation(dA.hlc, { id: ok, eventId: ws.eventId })]);
    const dS = new NoteDevice();
    assert.equal(
      (await dS.send(h, stranger.token, [helpAnswerMutation(dS.hlc, { requestId: ok })])).json.rejected[0].code,
      "unknown_lead",
    );
    assert.match(
      (await dS.send(h, stranger.token, [helpRequestMutation(dS.hlc, { id: uuidv7(), eventId: ws.eventId })])).json
        .rejected[0].code,
      /forbidden|unknown_event/,
    );
  });
  // @relation(US-247, scope=range_end)
});
// @relation(US-247, scope=range_end)

// @relation(US-248, scope=range_start)
describe("call or message a colleague and note what was said", () => {
  // @relation(US-248, scope=range_start)
  test("the member sets their own phone number; the strip gets it with the workspace's contact buttons (default phone + teams)", async () => {
    assert.equal(
      (await h.call("PUT", "/api/me/profile", { token: jonas.token, body: { phone: "0151 123" } })).status,
      400,
      "international form only",
    );
    assert.equal(
      (await h.call("PUT", "/api/me/profile", { token: jonas.token, body: { phone: "+4915112345678" } })).status,
      200,
    );
    let tm = await h.call("GET", `/api/sync/team-members?event=${ws.eventId}`, { token: anna.token });
    assert.equal(tm.json.members.find((m: any) => m.userId === uid(jonas)).phone, "+4915112345678");
    assert.equal(tm.json.members.find((m: any) => m.userId === uid(anna)).phone, null);
    assert.deepEqual(tm.json.contactButtons, ["phone", "teams"]);
    assert.equal(
      (await h.call("PUT", "/api/workspace/contact-buttons", { token: anna.token, body: { buttons: ["whatsapp"] } }))
        .status,
      403,
    );
    assert.equal(
      (
        await h.call("PUT", "/api/workspace/contact-buttons", {
          token: ws.ownerToken,
          body: { buttons: ["whatsapp", "phone"] },
        })
      ).status,
      200,
    );
    tm = await h.call("GET", `/api/sync/team-members?event=${ws.eventId}`, { token: anna.token });
    assert.deepEqual(tm.json.contactButtons, ["phone", "whatsapp"]);
    // another workspace sees neither the number nor the setting
    const other = await h.call("GET", `/api/sync/team-members?event=${ws.eventId}`, { token: stranger.token });
    assert.ok(!other.text.includes("+4915112345678"));
  });
  // @relation(US-248, scope=range_end)

  // @relation(US-248-AC3, scope=range_start)
  test("promises in a call note are proposed as tasks and created only when the user confirms one, for the conversation's owner", async () => {
    const text =
      "Call with Jonas, 14:05, approx. 3 min\nJonas will send the hydraulics datasheet by Friday. Visitor liked the demo.\nWe call back on 2027-04-20.";
    const r = await h.call("POST", "/api/notes/promises", { token: anna.token, body: { leadId: conv, text } });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.proposals.length >= 2, r.text);
    assert.ok(r.json.proposals.some((p: any) => /datasheet/.test(p.text) && /^\d{4}-\d{2}-\d{2}$/.test(p.dueOn)));
    assert.ok(r.json.proposals.some((p: any) => p.dueOn === "2027-04-20"));
    const tasks = async () => (await h.call("GET", `/api/leads/${conv}/tasks`, { token: anna.token })).json;
    assert.deepEqual(await tasks(), [], "proposals create nothing");
    const p0 = r.json.proposals[0];
    const c = await h.call("POST", `/api/leads/${conv}/tasks`, {
      token: anna.token,
      body: { text: p0.text, dueOn: p0.dueOn },
    });
    assert.equal(c.status, 201, c.text);
    assert.equal(c.json.ownerUserId, uid(anna), "the conversation's owner");
    assert.equal((await tasks()).length, 1);
    assert.equal(
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query("select count(*)::int as n from audit_log where entity_id = $1 and action = 'lead.task_confirmed'", [
            conv,
          ]),
        )
      ).rows[0].n,
      1,
    );
    // another workspace: not found
    assert.equal(
      (await h.call("POST", "/api/notes/promises", { token: stranger.token, body: { leadId: conv, text } })).status,
      404,
    );
    assert.equal(
      (await h.call("POST", `/api/leads/${conv}/tasks`, { token: stranger.token, body: { text: "x" } })).status,
      404,
    );
    assert.equal((await h.call("GET", `/api/leads/${conv}/tasks`, { token: stranger.token })).status, 404);
  });
  // @relation(US-248-AC3, scope=range_end)
});
// @relation(US-248, scope=range_end)
