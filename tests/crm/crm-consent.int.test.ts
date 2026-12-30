// @relation(US-235-AC2, US-404-AC1, scope=file)
// The connector updateConsent that the crm.consent_update job calls. The
// CRM consent field (the mapping's consent.* fields) follows the derived marketing permission
// (lead_marketing_permission: booth consent + confirmed DOI, not withdrawn, not suppressed).
// Contributes to.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { boothConsent, confirmDoi, readyToSend } from "../helpers/mail-ready.ts";
import { queueCrmConsent } from "../../apps/api/src/mail/doi.ts";
import { allSynced } from "./crm-helpers.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

test("updateConsent: the CRM consent field turns 'yes' only with a confirmed DOI, and 'no' on withdrawal", async () => {
  const ws = await h.workspace("Consent");
  await readyToSend(h, ws);
  const l = h.lead(ws.eventId, {
    contact: {
      firstName: "Erika",
      lastName: "Muster",
      email: `erika-${Date.now()}@visitor.example`,
      company: "Muster AG",
    },
    consent: boothConsent(),
  });
  assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
  await allSynced(h, ws, [l.id]);
  const fake = h.fakeCrm(ws.tenantId);
  const person = () => [...fake.contacts.values()][0]!;
  assert.equal(person().marketingOptIn, "no", "booth consent alone is no marketing permission (DOI open)");
  const sys = { tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } };
  const done = (change: string) =>
    h.until(
      async () =>
        (
          await h.db.read(ws.tenantId, (q) =>
            q.query(
              "select status, detail from crm_consent_update where lead_id = $1 and change = $2 and status <> 'pending'",
              [l.id, change],
            ),
          )
        ).rows[0] ?? null,
    );

  // a "confirmed" signal while the DOI is not confirmed in the database: stays "no"
  await h.db.command(sys, (tx) => queueCrmConsent(tx, h.jobs, ws.tenantId, l.id, "confirmed"));
  assert.equal((await done("confirmed")).status, "done");
  assert.equal(
    person().marketingOptIn,
    "no",
    "permission comes from lead_marketing_permission, not from the signal alone",
  );

  await confirmDoi(h, ws, l.id);
  await h.db.command(sys, (tx) => tx.q("delete from crm_consent_update where lead_id = $1", [l.id]));
  await h.db.command(sys, (tx) => queueCrmConsent(tx, h.jobs, ws.tenantId, l.id, "confirmed"));
  await done("confirmed");
  assert.equal(
    person().marketingOptIn,
    "yes",
    "confirmed DOI: the CRM field says yes (overwrite: it is our own status)",
  );

  await h.db.command(sys, (tx) =>
    tx.q("update consent_record set withdrawn_at = now() where lead_id = $1 and purpose = 'marketing_email'", [l.id]),
  );
  await h.db.command(sys, (tx) => queueCrmConsent(tx, h.jobs, ws.tenantId, l.id, "withdrawn"));
  assert.equal((await done("withdrawn")).status, "done");
  assert.equal(person().marketingOptIn, "no", "withdrawal writes no");
  assert.equal(fake.contacts.size, 1, "an update, never a new record");
});
