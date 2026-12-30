// @relation(REQ-NF-023, scope=file)
// The mobile catalogue is complete in EN and DE, namespaces do not overlap, and every key
// sits in the namespace whose prefixes it uses (so parallel changes never edit the same file).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { placeholders } from "@leadfair/design-tokens/format";
import { RETIRED_STATUS_WORDS } from "@leadfair/design-tokens/vocab";
import { CATALOGUE, LANGS, NAMESPACES, translate } from "./catalogue.ts";

// @relation(REQ-NF-023, US-207, scope=range_start)
test("EN and DE have the same keys and placeholders; nothing is empty", () => {
  for (const lang of LANGS) {
    for (const [k, v] of Object.entries(CATALOGUE.en)) {
      const other = CATALOGUE[lang][k as keyof typeof CATALOGUE.en];
      assert.ok(other && other.trim(), `${lang}.${k} missing`);
      assert.deepEqual(placeholders(other), placeholders(v), `${lang}.${k} placeholders`);
    }
  }
  assert.equal(
    translate("de", "banner.offline", { n: 7 }),
    "Offline. 7 Leads sind sicher auf diesem Telefon. Sync startet automatisch.",
  );
  assert.equal(
    translate("en", "banner.offline", { n: 1 }),
    "Offline. 1 lead is safe on this phone. Sync starts by itself.",
    "ICU plural, not '1 leads'",
  );
});
// @relation(REQ-NF-023, US-207, scope=range_end)

test("i18n split: no key is defined in two namespaces; each namespace keeps to its own key prefixes", () => {
  const owner = new Map<string, string>();
  const prefixes = new Map<string, Set<string>>();
  for (const [ns, [en, de]] of Object.entries(NAMESPACES)) {
    assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort(), `${ns}: de/en keys differ`);
    for (const k of Object.keys(en)) {
      assert.ok(!owner.has(k), `${k} is in ${owner.get(k)} and ${ns}`);
      owner.set(k, ns);
      const p = k.split(".")[0]!;
      for (const [other, set] of prefixes)
        assert.ok(other === ns || !set.has(p), `prefix "${p}" used by ${other} and ${ns}`);
      (prefixes.get(ns) ?? prefixes.set(ns, new Set()).get(ns)!).add(p);
    }
  }
});

// @relation(REQ-NF-023, scope=range_start)
test("every literal t('key') used in the app exists in the catalogue", () => {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (n === "node_modules" || n === "i18n") continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(n) && !n.endsWith(".test.ts")) files.push(p);
    }
  };
  walk(join(import.meta.dirname, "../.."));
  const used = new Set<string>();
  for (const f of files)
    for (const m of readFileSync(f, "utf8").matchAll(/\b(?:tr|t|vt)\(\s*"([a-zA-Z0-9_.]+)"/g)) used.add(m[1]!);
  assert.ok(used.size > 50, `found ${used.size} keys`);
  assert.deepEqual(
    [...used].filter((k) => !(k in CATALOGUE.en)),
    [],
  );
});
// @relation(REQ-NF-023, scope=range_end)

test("one status vocabulary: no catalogue value is a retired v0.1 status word", () => {
  for (const lang of LANGS)
    for (const [k, v] of Object.entries(CATALOGUE[lang]))
      assert.ok(!RETIRED_STATUS_WORDS.includes(v), `${lang}.${k} = "${v}" is a retired status word`);
});
