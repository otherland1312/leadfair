// @relation(TST-064, REQ-NF-023, scope=file)
// Both UI catalogues have the same keys, no empty strings, the same placeholders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { placeholders } from "@leadfair/design-tokens/format";
import { RETIRED_STATUS_WORDS } from "@leadfair/design-tokens/vocab";
import { NAMESPACES, de, en } from "./catalogue.ts";

// @relation(TST-064, REQ-NF-023, scope=range_start)
test("EN and DE catalogues are complete and consistent", () => {
  assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
  for (const [k, v] of Object.entries(en)) {
    assert.ok(v.trim(), `en ${k} is empty`);
    const d = (de as Record<string, string>)[k]!;
    assert.ok(d.trim(), `de ${k} is empty`);
    assert.deepEqual(placeholders(d), placeholders(v), `placeholders differ for ${k}`);
  }
});
// @relation(TST-064, REQ-NF-023, scope=range_end)

// @relation(TST-064, REQ-NF-023, scope=range_start)
test("every t('key') used in the console exists in the catalogue", () => {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(n) && !n.endsWith(".test.ts")) files.push(p);
    }
  };
  walk(join(import.meta.dirname, ".."));
  const used = new Set<string>();
  for (const f of files)
    for (const m of readFileSync(f, "utf8").matchAll(/\bt\(\s*"([a-zA-Z0-9_.]+)"/g)) used.add(m[1]!);
  assert.ok(used.size > 100, `found ${used.size} keys`);
  const missing = [...used].filter((k) => !(k in en));
  assert.deepEqual(missing, [], "keys used but not in the catalogue");
});
// @relation(TST-064, REQ-NF-023, scope=range_end)

// @relation(TST-064, scope=range_start)
test("i18n split: no key in two namespaces; each namespace keeps to its own key prefixes", () => {
  const owner = new Map<string, string>();
  const prefixOwner = new Map<string, string>();
  for (const [ns, [nsEn, nsDe]] of Object.entries(NAMESPACES)) {
    assert.deepEqual(Object.keys(nsDe).sort(), Object.keys(nsEn).sort(), `${ns}: de/en keys differ`);
    for (const k of Object.keys(nsEn)) {
      assert.ok(!owner.has(k), `${k} is in ${owner.get(k)} and ${ns}`);
      owner.set(k, ns);
      const p = k.split(".")[0]!;
      assert.ok((prefixOwner.get(p) ?? ns) === ns, `prefix "${p}" used by ${prefixOwner.get(p)} and ${ns}`);
      prefixOwner.set(p, ns);
    }
  }
});
// @relation(TST-064, scope=range_end)

test("one status vocabulary: no catalogue value is a retired v0.1 status word, no sync.* word keys left", () => {
  for (const [name, cat] of Object.entries({ en, de }))
    for (const [k, v] of Object.entries(cat))
      assert.ok(!RETIRED_STATUS_WORDS.includes(v), `${name}.${k} = "${v}" is a retired status word`);
  assert.deepEqual(
    Object.keys(en).filter((k) => /^sync\.(pending|synced|error|review)$/.test(k)),
    [],
  );
});
