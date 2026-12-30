// @relation(US-334-AC2, US-332-AC1, scope=file)
// unit: the CRM history of a lead in sentences, without internal identifiers.
// helper: the closest valid picklist value.
import { test } from "node:test";
import assert from "node:assert/strict";
import { historySentences } from "./history.ts";
import { closestValue } from "./suggest.ts";

const IDS =
  /[0-9a-f]{8}-[0-9a-f]{4}-|\b(00Q|003|001|00T|002|006)[A-Za-z0-9]{12,15}\b|fake-[a-z]?\d+|\b\d{4,}\b|lc-[0-9a-f]{6,}|[A-Z_]{6,}/;

// @relation(US-334-AC2, scope=range_start)
test("history sentences name what happened in words and never carry an internal identifier", () => {
  const s = historySentences(
    [
      {
        at: "2026-11-28T09:00:00Z",
        diff: {
          crm: "hubspot",
          object: "contacts",
          action: "created",
          organization: { action: "updated" },
          patchedFields: ["firstname", "lastname", "email", "company"],
          activity: "created",
          notes: { created: 2, updated: 0, deleted: 0 },
          deal: "created",
          conflicts: 0,
        },
      },
      {
        at: "2026-11-28T10:00:00Z",
        diff: {
          crm: "salesforce",
          object: "Contact",
          action: "updated",
          organization: { action: "created" },
          patchedFields: ["Phone", "Title", "MailingCity", "LeadSource"],
          activity: "updated",
          notes: { created: 0, updated: 1, deleted: 1 },
          conflicts: 1,
        },
      },
      { at: "2026-11-28T11:00:00Z", diff: { crm: "fake", object: "contact", action: "updated", replayed: true } },
    ],
    { company: "Kessler Antriebe" },
  );
  assert.deepEqual(s, [
    "created contact, linked company Kessler Antriebe, added the conversation, added 2 notes, opened a deal",
    "linked existing contact, created account Kessler Antriebe, filled 4 empty fields, added a conversation update, updated 1 note, removed 1 note, kept 1 CRM value changed in the CRM (your admin decides)",
    "already in the CRM, nothing written twice",
  ]);
  for (const line of s) assert.doesNotMatch(line, IDS, line);
});
// @relation(US-334-AC2, scope=range_end)

// @relation(US-334-AC2, scope=range_start)
test("a history built from raw audit diffs with ids in them still shows no id", () => {
  const s = historySentences(
    [
      {
        at: "x",
        diff: {
          crm: "salesforce",
          object: "Lead",
          action: "created",
          patchedFields: ["LastName"],
          organization: null,
          ...({
            crmId: "00Q000000000123AAA",
            localContact: "6f1c2b9e-1111-4222-8333-444455556666",
            mappingVersion: 3,
          } as object),
        },
      },
    ],
    { company: null },
  );
  assert.deepEqual(s, ["created lead"]);
  assert.doesNotMatch(s.join(" "), IDS);
});
// @relation(US-334-AC2, scope=range_end)

// @relation(US-332, scope=range_start)
test("closest picklist value: case and punctuation first, then a plausible edit distance, else none", () => {
  assert.equal(closestValue("trade show", ["Web", "Trade Show", "Other"]), "Trade Show");
  assert.equal(closestValue("Tradeshow 2026", ["Web", "Trade Show", "Other"]), "Trade Show");
  assert.equal(closestValue("Messe", ["Web", "Messe/Ausstellung", "Other"]), "Messe/Ausstellung");
  assert.equal(closestValue("Partner Referal", ["Web", "Partner Referral", "Other"]), "Partner Referral");
  assert.equal(closestValue("zzzz", ["Web", "Partner Referral"]), null);
});
// @relation(US-332, scope=range_end)
