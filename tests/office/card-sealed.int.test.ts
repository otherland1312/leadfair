// @relation(US-301-AC2, scope=file)
// The card image kept after the CRM push is sealed with the workspace's
// data key. The office still shows it, the Art. 15 copy contains it, and the retention sweep and an
// erasure remove the sealed copy too.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const sql = (tenantId: string, text: string, params: unknown[]) => h.db.read(tenantId, (q) => q.query(text, params));

async function pushedCard(ws: Awaited<ReturnType<Harness["workspace"]>>, over: Record<string, unknown> = {}) {
  const l = h.lead(ws.eventId, {
    source: "card",
    contact: { lastName: "Sealed", email: "sealed@card.test", company: "Card AG" },
    cardImage: PNG,
    ...over,
  });
  assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
  await h.until(
    async () => (await sql(ws.tenantId, "select status from lead where id = $1", [l.id])).rows[0]?.status === "synced",
    20_000,
  );
  return l;
}

// @relation(US-301-AC2, scope=range_start)
test("after the push the card is sealed at rest; the lead page shows it, the Art. 15 copy contains it", async () => {
  const ws = await h.workspace("Sealed");
  const l = await pushedCard(ws);
  const row = (await sql(ws.tenantId, "select card_image, card_image_sealed from lead where id = $1", [l.id])).rows[0];
  assert.equal(row.card_image, null, "no plaintext copy after the push");
  assert.ok(Buffer.isBuffer(row.card_image_sealed) && !row.card_image_sealed.toString("latin1").includes("iVBOR"));
  const card = await h.call("GET", `/api/office/leads/${l.id}/card`, { token: ws.ownerToken });
  assert.equal(card.status, 200, card.text);
  assert.equal(card.json.dataUrl, PNG);
  assert.equal((await h.call("GET", `/api/office/leads/${l.id}`, { token: ws.ownerToken })).json.hasCard, true);
  const dsar = await h.call("POST", "/api/privacy/dsar", {
    token: ws.ownerToken,
    body: {
      kind: "access",
      leadIds: [l.id],
      subject: { email: "sealed@card.test" },
      verification: { method: "email_reply", reference: "ticket 7" },
    },
  });
  assert.equal(dsar.status, 200, dsar.text);
  assert.equal(dsar.json.leads.find((x: any) => x.id === l.id).cardImage, PNG);
  // another workspace's key cannot open it (AAD binds tenant + lead)
  const other = await h.workspace("Other");
  await assert.rejects(h.keyring.open(other.tenantId, "lead.card_image", l.id, row.card_image_sealed));
});
// @relation(US-301-AC2, scope=range_end)

// @relation(US-403-AC1, US-401, scope=range_start)
test("the retention sweep and an erasure remove the sealed card", async () => {
  const ws = await h.workspace("SealedGone");
  const rules = (await h.call("GET", "/api/privacy/retention", { token: ws.ownerToken })).json.rules;
  await h.call("PUT", "/api/privacy/retention", { token: ws.ownerToken, body: { ...rules, cardImagesDays: 30 } });
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q("update retention_policy set pending_effective_at = now() - interval '1 minute' where tenant_id = $1", [
      ws.tenantId,
    ]),
  );
  const old = await pushedCard(ws, {
    capturedAt: new Date(Date.now() - 40 * 86_400_000).toISOString(),
    contact: { lastName: "Old", email: "old@card.test", company: "Card AG" },
  });
  const keep = await pushedCard(ws, { contact: { lastName: "Keep", email: "keep@card.test", company: "Card AG" } });
  const run = await h.call("POST", "/api/privacy/retention/run", { token: ws.ownerToken });
  assert.equal(run.status, 200, run.text);
  const has = async (id: string) =>
    (await sql(ws.tenantId, "select card_image_sealed is not null as s from lead where id = $1", [id])).rows[0].s;
  assert.equal(await has(old.id), false, "past N days: gone");
  assert.equal(await has(keep.id), true, "younger: kept");
  const er = await h.call("POST", "/api/privacy/dsar", {
    token: ws.ownerToken,
    body: {
      kind: "erasure",
      confirm: "ERASE",
      leadIds: [keep.id],
      subject: { email: "keep@card.test" },
      verification: { method: "email_reply", reference: "ticket 8" },
    },
  });
  assert.ok(er.status < 300, er.text);
  await h.until(async () => (await has(keep.id)) === false, 20_000);
});
// @relation(US-403-AC1, US-401, scope=range_end)
