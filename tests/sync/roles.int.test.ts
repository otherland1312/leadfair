// @relation(US-416, REQ-F-097, scope=file)
// Roles per event. The role x action matrix for the conversation actions (team view,
// note append, console access, follow-up send) through the real API: the capabilities the console reads,
// the PowerSync token's team events, the team-view route, a note append, a follow-up request.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { syncTokenFor } from "../helpers/sync.ts";
import { decodeClaims } from "../helpers/sync-rules.ts";
import { member, NoteDevice } from "./sync-helpers.ts";
import { CAPTURING_ROLES } from "../../apps/api/src/billing/routes.ts";

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let ws: Ws;
let conv = "";

// expected, written independently of the GRANTS table: team view, note append, console, follow-up send
const MATRIX: Record<string, [boolean, boolean, boolean, boolean]> = {
  event_manager: [true, true, true, true],
  booth_staff: [true, true, false, true],
  expert: [true, true, false, false],
  reviewer: [true, false, true, false],
  viewer: [true, false, true, false],
};

before(async () => {
  h = await harness();
  ws = await h.workspace("Roles");
  const d = new NoteDevice();
  const c = d.create(ws.eventId, { contact: { lastName: "RoleConv", email: "role@conv.test" }, completed: true });
  assert.equal((await d.send(h, ws.deviceKey, [c])).json.applied.length, 1);
  conv = c.id;
});
after(async () => h?.stop());

// @relation(US-416, scope=range_start)
describe("roles per event", () => {
  // @relation(US-416-AC1, scope=range_start)
  test("role x action matrix (team view, note append, console access, follow-up send) through the API", async () => {
    for (const [role, [team, append, consoleAccess, followup]] of Object.entries(MATRIX)) {
      const u = await member(h, ws.ownerToken, role, [ws.eventId], `m${role}`);
      const caps = (await h.call("GET", "/api/sync/capabilities", { token: u.token })).json;
      assert.equal(caps.role, role);
      const has = (a: string) => (caps.actions as string[]).includes(a);
      assert.deepEqual(
        [has("team.read"), has("note.append"), has("console.access"), has("followup.send")],
        [team, append, consoleAccess, followup],
        `${role}: capabilities`,
      );
      // team view: token claim + route
      const claims = decodeClaims((await syncTokenFor(h, u.token)).json.token) as ReturnType<typeof decodeClaims> & {
        tevs: string[];
      };
      assert.deepEqual(claims.tevs, team ? [ws.eventId] : [], `${role}: tevs`);
      assert.equal(
        (await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: u.token })).status,
        team ? 200 : 403,
        `${role}: team route`,
      );
      // note append to a colleague's (the device key's) conversation
      const d = new NoteDevice();
      const r = await d.send(h, u.token, [d.note(conv, `${role} was here`)]);
      const appended = r.status === 200 && r.json.applied.length === 1;
      assert.equal(appended, append, `${role}: note append (${r.status} ${r.text})`);
      // follow-up send: refused by policy (403) or past the policy gate
      const fu = await h.call("POST", `/api/leads/${conv}/follow-up`, {
        token: u.token,
        body: { idempotencyKey: `roles-${role}` },
      });
      if (!followup) assert.equal(fu.status, 403, `${role}: follow-up ${fu.text}`);
      else
        assert.notEqual(
          fu.json?.error,
          "forbidden",
          `${role}: follow-up must pass the role gate (${fu.status} ${fu.text})`,
        );
    }
  });
  // @relation(US-416-AC1, scope=range_end)

  // @relation(US-416, scope=range_start)
  test("an event-scoped role has no team view, note append or lookup outside its events", async () => {
    const ev = await h.call("POST", "/api/events", {
      token: ws.ownerToken,
      body: { slug: "elsewhere", name: "Elsewhere", questionnaire: { id: "q", title: "Q", questions: [] } },
    });
    const u = await member(h, ws.ownerToken, "expert", [ev.json.id], "scoped");
    assert.equal((await h.call("GET", `/api/sync/team?event=${ws.eventId}`, { token: u.token })).status, 403);
    const d = new NoteDevice();
    assert.deepEqual(
      (await d.send(h, u.token, [d.note(conv, "no")])).json.rejected.map((x: any) => x.code),
      ["forbidden"],
    );
    assert.equal(
      (
        await h.call("POST", "/api/sync/person-lookup", {
          token: u.token,
          body: { event: ws.eventId, keys: ["0".repeat(64)] },
        })
      ).status,
      403,
    );
    const caps = (await h.call("GET", "/api/sync/capabilities", { token: u.token })).json;
    assert.deepEqual(caps.teamEvents, [ev.json.id]);
  });
  // @relation(US-416, scope=range_end)

  test("experts capture under a seat like booth staff (seat pool licensing)", () => {
    assert.ok(CAPTURING_ROLES.has("expert"));
    assert.ok(CAPTURING_ROLES.has("booth_staff"));
  });
});
// @relation(US-416, scope=range_end)
