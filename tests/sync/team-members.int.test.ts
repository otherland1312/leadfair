// @relation(US-216-AC5, US-356, scope=file)
// The Team tab's member strip reads GET /api/sync/team-members. The event team
// is the booth roles scoped to the event (or to every event), with display name, the owner label the team view carries,
// and role; no pending join, no member of another event, no owner/admin/viewer; `perPerson` follows the works-council
// switch, so the phone shows per-person counts only when it is on. Device keys (no team view) get 403.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { member } from "./sync-helpers.ts";

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let ws: Ws;
let e2 = "";

before(async () => {
  h = await harness();
  ws = await h.workspace("TeamMembers");
  e2 = (
    await h.call("POST", "/api/events", {
      token: ws.ownerToken,
      body: { slug: "hall-2", name: "Hall 2", questionnaire: { id: "q2", title: "Q2", questions: [] } },
    })
  ).json.id;
});

after(async () => {
  await h?.stop();
});

// @relation(US-216-AC5, US-356, US-248, scope=range_start)
test("the event team's members (name, label, role) for the Team tab strip; per-person counts only with the works-council switch", async () => {
  const jonas = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "jonas");
  const mia = await member(h, ws.ownerToken, "expert", null, "mia");
  const mgr = await member(h, ws.ownerToken, "event_manager", [ws.eventId], "manager");
  const other = await member(h, ws.ownerToken, "booth_staff", [e2], "hall2");
  const viewer = await member(h, ws.ownerToken, "viewer", null, "viewer");
  const r = await h.call("GET", `/api/sync/team-members?event=${ws.eventId}`, { token: jonas.token });
  assert.equal(r.status, 200, r.text);
  const byLabel = new Map(
    (
      r.json.members as {
        userId: string;
        displayName: string | null;
        label: string;
        role: string;
        phone: string | null;
      }[]
    ).map((m) => [m.label, m]),
  );
  assert.ok(byLabel.has(jonas.email) && byLabel.has(mia.email) && byLabel.has(mgr.email), r.text);
  assert.equal(byLabel.get(jonas.email)!.role, "booth_staff");
  assert.equal(byLabel.get(mia.email)!.role, "expert");
  assert.equal(
    `user:${byLabel.get(jonas.email)!.userId}`,
    jonas.ref,
    "the user id the team view carries as owner_user_id",
  );
  assert.equal(byLabel.get(jonas.email)!.displayName, null, "no display name set: the phone falls back to the label");
  assert.ok(!byLabel.has(other.email), "a member of another event is not in this event's team");
  assert.ok(!byLabel.has(viewer.email), "read-only roles are not booth team members");
  // + the member's own phone number (null until they set it); + photo, null without one; + teamsAddress
  for (const m of byLabel.values())
    assert.deepEqual(
      Object.keys(m).sort(),
      ["displayName", "label", "phone", "photo", "role", "teamsAddress", "userId"],
      "only the strip's columns",
    );
  assert.equal(r.json.perPerson, false, "off by default");
  assert.equal(
    (
      await h.call("PUT", "/api/privacy/analytics-setting", {
        token: ws.ownerToken,
        body: { perPerson: true, note: "BV 2027-01" },
      })
    ).status,
    200,
  );
  assert.equal(
    (await h.call("GET", `/api/sync/team-members?event=${ws.eventId}`, { token: mia.token })).json.perPerson,
    true,
  );
  // another event's member cannot read this event's team; a device key has no team view
  assert.equal((await h.call("GET", `/api/sync/team-members?event=${ws.eventId}`, { token: other.token })).status, 403);
  assert.equal(
    (await h.call("GET", `/api/sync/team-members?event=${ws.eventId}`, { token: ws.deviceKey })).status,
    403,
  );
  assert.equal((await h.call("GET", "/api/sync/team-members?event=nope", { token: jonas.token })).status, 400);
});
// @relation(US-216-AC5, US-356, US-248, scope=range_end)
