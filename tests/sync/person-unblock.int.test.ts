// Person-key block escape: an e-mail address blocked for two incompatible
// names becomes a person key again once no live conversation contradicts another (typo fixed, wrong
// conversation erased); a shared mailbox of two real people stays blocked.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const key = (email: string) => createHash("sha256").update(`email:${email}`).digest("hex");
const blocked = async (ws: Ws, email: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select 1 from person_key_block where tenant_id = $1 and key = $2", [ws.tenantId, key(email)]),
    )
  ).rowCount === 1;
const personOf = async (ws: Ws, id: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select person_id from lead where tenant_id = $1 and id = $2", [ws.tenantId, id]),
    )
  ).rows[0].person_id as string;
async function put(ws: Ws, l: Record<string, unknown>) {
  const r = await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
  assert.equal(r.status, 200, r.text);
}

describe("person-key block escape", () => {
  // @relation(US-208, scope=range_start)
  test("a typo that blocked an address is fixed: the address links the visitor's conversations again", async () => {
    const ws = await h.workspace("Unblock");
    const email = "anna.becker@kessler.example";
    const a = h.lead(ws.eventId, { contact: { firstName: "Anna", lastName: "Becker", email, company: "Kessler" } });
    await put(ws, a);
    // staff typed someone else's name into a conversation with Anna's address
    const b = h.lead(ws.eventId, { contact: { firstName: "Max", lastName: "Muster", email, company: "Kessler" } });
    await put(ws, b);
    assert.ok(await blocked(ws, email), "two incompatible names block the address");
    assert.notEqual(await personOf(ws, b.id), await personOf(ws, a.id));
    // the typo is fixed
    await put(ws, { ...b, contact: { firstName: "Anna", lastName: "Becker", email, company: "Kessler" } });
    assert.equal(await blocked(ws, email), false, "no contradiction left: the block is lifted");
    const c = h.lead(ws.eventId, { contact: { firstName: "Anna", lastName: "Becker", email, company: "Kessler" } });
    await put(ws, c);
    assert.equal(await personOf(ws, c.id), await personOf(ws, a.id), "a later conversation joins Anna's person");
  });
  // @relation(US-208, scope=range_end)

  test("a shared mailbox of two real people stays blocked", async () => {
    const ws = await h.workspace("Shared");
    const email = "sales.team@kessler.example";
    await put(ws, h.lead(ws.eventId, { contact: { firstName: "Anna", lastName: "Becker", email } }));
    await put(ws, h.lead(ws.eventId, { contact: { firstName: "Max", lastName: "Muster", email } }));
    const third = h.lead(ws.eventId, { contact: { firstName: "Anna", lastName: "Becker", email } });
    await put(ws, third);
    assert.ok(await blocked(ws, email), "Anna and Max both still use the address");
  });
});
