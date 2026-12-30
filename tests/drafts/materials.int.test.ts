// The event's material list. The event manager keeps it in the event settings (console
// PATCH /api/events/:id, /v1 updateEvent: same body, same rule); a follow-up draft without confirmed double opt-in
// (reply mode) names a requested listed material by name, and still strikes amounts, % and offer words in the line.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { member } from "../sync/sync-helpers.ts";

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Member = Awaited<ReturnType<typeof member>>;
let ws: Ws;
let ws2: Ws;
let manager: Member;
let anna: Member;
const uid = (m: Member) => m.ref.slice(5);

before(async () => {
  process.env.LLM_MODE = "mock";
  process.env.LEADFAIR_ENV ??= "test";
  h = await harness();
  ws = await h.workspace("Materials");
  ws2 = await h.workspace("Materials2");
  manager = await member(h, ws.ownerToken, "event_manager", [ws.eventId], "em");
  anna = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "anna");
});
after(async () => h?.stop());

let noteSeq = 1;
async function teamNote(leadId: string, author: Member, body: string) {
  const hlc = `${String(Date.now() + noteSeq++).padStart(15, "0")}.000000.server`;
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q(
      `insert into note_entry (tenant_id, id, lead_id, author_principal, author_user_id, author_label, body, created_at, hlc, field_hlc, version, visibility)
       values ($1, gen_random_uuid(), $2, $3, $4, $5, $6, now(), $7, '{}', 1, 'team')`,
      [ws.tenantId, leadId, author.ref, uid(author), uid(author).slice(0, 8), body, hlc],
    ),
  );
}

describe("material list", () => {
  // @relation(US-346-AC3, scope=range_start)
  test("the event manager sets the material list (console and /v1, same rule); refused names come back with the reason; other roles and workspaces cannot", async () => {
    const r = await h.call("PATCH", `/api/events/${ws.eventId}`, {
      token: manager.token,
      body: { materials: ["Preisliste", "  Datenblatt   DR-40 ", "Katalog"] },
    });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.materials, ["Preisliste", "Datenblatt DR-40", "Katalog"], "stored trimmed, single spaces");
    assert.deepEqual((await h.call("GET", `/api/events/${ws.eventId}`, { token: manager.token })).json.materials, [
      "Preisliste",
      "Datenblatt DR-40",
      "Katalog",
    ]);
    const bad = await h.call("PATCH", `/api/events/${ws.eventId}`, {
      token: manager.token,
      body: { materials: ["Preisliste", "Sonderpreisliste", "Preisliste 10 % Rabatt", "Gratismuster", "preisliste"] },
    });
    assert.equal(bad.status, 422, bad.text);
    assert.equal(bad.json.error, "material_names");
    assert.deepEqual(
      bad.json.problems.map((p: { index: number; problem: string }) => [p.index, p.problem]),
      [
        [1, "commercial"],
        [2, "commercial"],
        [3, "commercial"],
        [4, "duplicate"],
      ],
    );
    // /v1 parity: the same body and rule through the public API
    const v1bad = await h.call("PATCH", `/v1/events/${ws.eventId}`, {
      token: manager.token,
      body: { materials: ["Rabattliste"] },
    });
    assert.equal(v1bad.status, 422, v1bad.text);
    const v1 = await h.call("PATCH", `/v1/events/${ws.eventId}`, {
      token: manager.token,
      body: { materials: ["Preisliste", "Datenblatt DR-40"] },
    });
    assert.equal(v1.status, 200, v1.text);
    assert.equal(
      (
        await h.call("PATCH", `/api/events/${ws.eventId}`, {
          token: manager.token,
          body: { materials: Array.from({ length: 31 }, (_, i) => `Liste ${String.fromCharCode(65 + (i % 26))}${i}`) },
        })
      ).status,
      400,
      "at most 30",
    );
    assert.equal(
      (await h.call("PATCH", `/api/events/${ws.eventId}`, { token: anna.token, body: { materials: ["Preisliste"] } }))
        .status === 200,
      false,
      "booth staff cannot",
    );
    assert.notEqual(
      (
        await h.call("PATCH", `/api/events/${ws.eventId}`, {
          token: ws2.ownerToken,
          body: { materials: ["Preisliste"] },
        })
      ).status,
      200,
      "another workspace cannot",
    );
    const audit = (
      await h.db.read(ws.tenantId, (q) =>
        q.query(
          "select diff from audit_log where tenant_id = $1 and action = 'event.updated' and entity_id = $2 order by seq desc limit 1",
          [ws.tenantId, ws.eventId],
        ),
      )
    ).rows[0];
    assert.deepEqual(audit?.diff?.fields, ["materials"]);
    // a clone keeps the list (follow-up settings)
    const cl = await h.call("POST", `/api/events/${ws.eventId}/clone`, {
      token: ws.ownerToken,
      body: { slug: "materials-clone", name: "Materials Clone" },
    });
    assert.equal(cl.status, 201, cl.text);
    assert.deepEqual((await h.call("GET", `/api/events/${cl.json.id}`, { token: ws.ownerToken })).json.materials, [
      "Preisliste",
      "Datenblatt DR-40",
    ]);
  });
  // @relation(US-346-AC3, scope=range_end)

  // @relation(US-346-AC3, scope=range_start)
  test("a reply-mode draft names a requested listed material by name; the same material with an amount, % or offer word is still struck", async () => {
    assert.equal(
      (
        await h.call("PATCH", `/api/events/${ws.eventId}`, {
          token: manager.token,
          body: { materials: ["Preisliste", "Datenblatt DR-40"] },
        })
      ).status,
      200,
    );
    const l = h.lead(ws.eventId, {
      contact: { firstName: "Vera", lastName: "Visitor", company: "Visit AG", email: "vera@visit.test" },
      locale: "de-DE",
    });
    assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
    assert.equal(
      (await h.call("POST", `/api/leads/${l.id}/owner`, { token: ws.ownerToken, body: { ownerUserId: uid(anna) } }))
        .status,
      200,
    );
    await teamNote(l.id, anna, "Fragt nach der Preisliste für den DR-40.");
    await teamNote(l.id, anna, "Möchte die Preisliste mit 10 % Rabatt.");
    await teamNote(l.id, anna, "Wünscht ein Gratismuster.");
    const r = await h.call("POST", `/api/leads/${l.id}/drafts`, { token: anna.token, body: {} });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.review.mode, "reply");
    assert.match(r.json.body, /Sie hatten nach Folgendem gefragt:\n- Preisliste für den DR-40/);
    assert.ok(!/Rabatt|10 %|Gratismuster/.test(r.json.body), r.json.body);
    const struck = JSON.stringify(r.json.review);
    assert.match(struck, /Preisliste mit 10 % Rabatt/, "the struck line is shown with its reason");
    assert.match(struck, /offer_without_consent/);
    // without the list the same request is struck again (strict filter)
    assert.equal(
      (await h.call("PATCH", `/api/events/${ws.eventId}`, { token: manager.token, body: { materials: [] } })).status,
      200,
    );
    const r2 = await h.call("POST", `/api/leads/${l.id}/drafts`, { token: anna.token, body: {} });
    assert.equal(r2.status, 201, r2.text);
    assert.ok(!/Preisliste/.test(r2.json.body), r2.json.body);
  });
  // @relation(US-346-AC3, scope=range_end)
});
