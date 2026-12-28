import { test } from "node:test";
import assert from "node:assert/strict";
import { format, placeholders } from "./format.ts";
import { CONTACT_TYPE, CONTACT_TYPES, NEEDS_ANSWERS, RATINGS, SYNC_STATE, SYNC_STATES } from "./vocab.ts";
import { loadTokens, themeColors, themeNames } from "./lib.ts";

test("ICU plural subset: one/other, =0, # with locale digits, nested placeholders", () => {
  const m = "{n, plural, =0 {No lead} one {# lead on {where}} other {# leads on {where}}}";
  assert.equal(format("en", m, { n: 0, where: "phone" }), "No lead");
  assert.equal(format("en", m, { n: 1, where: "phone" }), "1 lead on phone");
  assert.equal(format("en", m, { n: 1200, where: "phone" }), "1,200 leads on phone");
  assert.equal(format("de", m, { n: 1200, where: "Telefon" }), "1.200 leads on Telefon");
  assert.equal(format("en", "Hi {name}", {}), "Hi {name}", "unknown placeholder stays visible");
  assert.deepEqual(placeholders(m), ["n", "where"]);
  assert.deepEqual(placeholders(NEEDS_ANSWERS.en), ["n"]);
  assert.equal(format("de", NEEDS_ANSWERS.de, { n: 2 }), "2 Antworten fehlen");
});

test("sync vocabulary: every state has a colour role in every theme, both languages, an icon per platform", () => {
  const tokens = loadTokens();
  for (const s of SYNC_STATES) {
    const spec = SYNC_STATE[s];
    for (const th of themeNames(tokens)) {
      const c = themeColors(tokens, th);
      assert.ok(
        c[spec.role] && c[`${spec.role}-subtle`] && c[`on-${spec.role}`],
        `${th}: ${spec.role} pair incomplete`,
      );
    }
    for (const l of ["en", "de"] as const) assert.ok(spec.label[l].phone && spec.label[l].console);
    assert.ok(spec.icon.native && spec.icon.web);
  }
  assert.equal(SYNC_STATE.error.booth, false, "the booth never sees CRM errors");
  assert.notEqual(SYNC_STATE.paused.role, "danger", "paused is neutral, not danger");
});

test("XG-TR-5 ratings are neutral letters; contact types carry no letter that could read as a rating", () => {
  assert.deepEqual([...RATINGS], ["A", "B", "C"]);
  for (const ty of CONTACT_TYPES) {
    assert.ok(!("letter" in CONTACT_TYPE[ty]), `${ty} still has a letter`);
    for (const l of ["en", "de"] as const)
      assert.ok(!(RATINGS as readonly string[]).includes(CONTACT_TYPE[ty].word[l]));
  }
  const icons = CONTACT_TYPES.map((t) => CONTACT_TYPE[t].icon.native);
  assert.equal(new Set(icons).size, icons.length, "each type has its own icon");
  assert.deepEqual(
    CONTACT_TYPES.filter((t) => CONTACT_TYPE[t].sales),
    ["prospect", "customer"],
  );
});

test("ICU plurals work without Intl.PluralRules (Hermes has only Collator, DateTimeFormat, NumberFormat)", async () => {
  const saved = Intl.PluralRules;
  // simulate the Hermes Intl surface
  delete (Intl as { PluralRules?: unknown }).PluralRules;
  try {
    assert.equal(typeof (Intl as { PluralRules?: unknown }).PluralRules, "undefined");
    const { format: fmt, pluralCategory } = await import(`./format.ts?hermes=${Date.now()}`);
    assert.equal(fmt("en", NEEDS_ANSWERS.en, { n: 1 }), "Needs 1 answer");
    assert.equal(fmt("en", NEEDS_ANSWERS.en, { n: 2 }), "Needs 2 answers");
    assert.equal(fmt("de", NEEDS_ANSWERS.de, { n: 1 }), "1 Antwort fehlt");
    assert.equal(fmt("de", "{n, plural, =0 {Keine} one {# Lead} other {# Leads}}", { n: 0 }), "Keine");
    assert.equal(pluralCategory("de-AT", 1.5), "other");
    assert.equal(pluralCategory("fr", 1), "one", "unknown language falls back without throwing");
  } finally {
    (Intl as { PluralRules?: unknown }).PluralRules = saved;
  }
});
