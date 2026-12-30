// Colleagues appear by their display name, not by the e-mail's local part.
import { test } from "node:test";
import assert from "node:assert/strict";
import { colleagueFullName, colleagueName } from "./names-model.ts";

const team = [
  { userId: "u-n", displayName: "Nadine Kraft", label: "booth@demo.test" },
  { userId: "u-j", displayName: null, label: "jonas.weber@demo.test" },
];

// @relation(US-247, US-246, scope=range_start)
test("the display name's first word, never 'Booth' from booth@demo.test", () => {
  assert.equal(colleagueName(team, "u-n", "booth@demo.test"), "Nadine");
  assert.equal(colleagueName(team, null, "booth@demo.test"), "Nadine", "found by the login label too");
  assert.equal(colleagueName(team, "u-j", "jonas.weber@demo.test"), "Jonas Weber");
  assert.equal(colleagueName([], "u-x", "info@demo.test"), null, "a role mailbox without a name stays unnamed");
  assert.equal(colleagueFullName(team, "u-n", null), "Nadine Kraft");
});
// @relation(US-247, US-246, scope=range_end)
