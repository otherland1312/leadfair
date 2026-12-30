// @relation(US-222, US-213, scope=file)
// Review wp5b C-B2: the lead form never erases a value the server (or a colleague) filled in
// while the form was open. Only fields the user changed are written; untouched fields follow the live row.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { LeadRepo, contactOf, openDevice, parseJson } from "@leadfair/capture-core";
import { SqliteLocalDb } from "../../../../packages/capture-core/src/testing/sqlite.ts";
import { MAIN_FIELDS, MORE_FIELDS, fieldsToSave, mergeDraft, questionKeyboard } from "./form.ts";

// @relation(US-222, scope=range_start)
test("C-B2 untouched fields follow the live row; dirty fields keep the user's text", () => {
  const draft = { firstName: "", lastName: "Wag", email: "" };
  const live = { firstName: "Maximilian", lastName: "Wagner", email: "m@w.de", company: "W GmbH" };
  assert.deepEqual(mergeDraft(draft, live, new Set(["lastName"])), {
    firstName: "Maximilian",
    lastName: "Wag",
    email: "m@w.de",
    company: "W GmbH",
  });
});
// @relation(US-222, scope=range_end)

// @relation(US-222, scope=range_start)
test("C-B2 only dirty fields that differ from the row are saved; a tap-and-blur writes nothing", () => {
  const live = { firstName: "Maximilian", lastName: "Wagner" };
  assert.deepEqual(
    fieldsToSave({ firstName: "", lastName: "Wagner" }, live, new Set()),
    {},
    "the stale empty draft of an untouched field is never written",
  );
  assert.deepEqual(fieldsToSave({ firstName: "Max", lastName: "Wagner" }, live, new Set(["firstName", "lastName"])), {
    firstName: "Max",
  });
  assert.deepEqual(
    fieldsToSave({ firstName: "" }, live, new Set(["firstName"])),
    { firstName: "" },
    "a field the user cleared on purpose is saved",
  );
});
// @relation(US-222, scope=range_end)

test("C-B2 a server value that arrived while the form was open survives leaving the form (no user clock on it)", async () => {
  const db = new SqliteLocalDb();
  const device = await openDevice(db, {
    clock: { now: () => Date.now() },
    random: (k) => new Uint8Array(randomBytes(k)),
  });
  const repo = new LeadRepo(device);
  const id = await repo.create({ eventId: "e1", source: "card", capturedBy: "jonas" });
  const draft = contactOf((await repo.get(id))!); // the form opened: empty fields
  await repo.updateContact(id, { firstName: "Maximilian", lastName: "Wagner" }); // the server read lands
  const before = parseJson<{ c: Record<string, string> }>((await repo.get(id))!.edit_meta, { c: {} });
  const dirty = new Set<string>(); // the user only tapped First name and Last name
  const patch = fieldsToSave(draft, contactOf((await repo.get(id))!), dirty);
  if (Object.keys(patch).length) await repo.updateContact(id, patch);
  const after = (await repo.get(id))!;
  assert.equal(after.first_name, "Maximilian");
  assert.equal(after.last_name, "Wagner");
  assert.deepEqual(parseJson<{ c: Record<string, string> }>(after.edit_meta, { c: {} }), before, "no new edit stamped");
});

// @relation(US-213-AC2, scope=range_start)
test("keyboard types match field types (contact fields and number questions)", () => {
  const kb = Object.fromEntries([...MAIN_FIELDS, ...MORE_FIELDS].map((f) => [f.key, f.keyboard ?? "default"]));
  assert.deepEqual(kb, {
    firstName: "default",
    lastName: "default",
    company: "default",
    email: "email-address",
    jobTitle: "default",
    phone: "phone-pad",
    mobile: "phone-pad",
    website: "url",
    city: "default",
    country: "default",
  });
  // addresses are typed as written: no auto-capitalisation for e-mail and website; names start upper case
  const caps = Object.fromEntries([...MAIN_FIELDS, ...MORE_FIELDS].map((f) => [f.key, f.caps]));
  assert.equal(caps.email, "none");
  assert.equal(caps.website, "none");
  assert.equal(caps.lastName, "words");
  assert.equal(questionKeyboard("number"), "numeric");
  for (const t of ["text", "single", "multi", "yesno"]) assert.equal(questionKeyboard(t), undefined, t);
});
// @relation(US-213-AC2, scope=range_end)
