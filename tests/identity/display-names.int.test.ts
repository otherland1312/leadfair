// Owner labels carry the member's display name
// (app_user.display_name) on every path that sets them (capture default, manual assignment); the CRM owner
// lookup still uses the login e-mail.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { loadConversation } from "../../apps/api/src/crm/writemodel.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

describe("display names in owner labels", () => {
  test("a capture by a member with a display name is labelled with the name; the CRM owner e-mail stays the login's", async () => {
    const ws = await h.workspace("Names");
    const uid = (await h.owner.query("select id from app_user where email = $1", [ws.ownerEmail])).rows[0].id as string;
    await h.owner.query("update app_user set display_name = 'Jonas Weber' where id = $1", [uid]);
    const l = h.lead(ws.eventId);
    const put = await h.call("PUT", `/api/leads/${l.id}`, { token: ws.ownerToken, body: l });
    assert.equal(put.status, 200, put.text);
    const conv = await h.db.read(ws.tenantId, (q) => loadConversation(q, ws.tenantId, l.id));
    assert.deepEqual([conv.ownerUserId, conv.ownerLabel, conv.ownerEmail], [uid, "Jonas Weber", ws.ownerEmail]);
    // the manual assignment (needs-owner queue) labels with the display name too
    const r = await h.call("POST", `/api/leads/${l.id}/owner`, { token: ws.ownerToken, body: { ownerUserId: uid } });
    assert.equal(r.status, 200, r.text);
    assert.equal(
      (await h.db.read(ws.tenantId, (q) => loadConversation(q, ws.tenantId, l.id))).ownerLabel,
      "Jonas Weber",
    );
  });

  test("without a display name the label stays the e-mail (no change for existing members)", async () => {
    const ws = await h.workspace("Nonames");
    const l = h.lead(ws.eventId);
    assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.ownerToken, body: l })).status, 200);
    const conv = await h.db.read(ws.tenantId, (q) => loadConversation(q, ws.tenantId, l.id));
    assert.deepEqual([conv.ownerLabel, conv.ownerEmail], [ws.ownerEmail, ws.ownerEmail]);
  });
});
