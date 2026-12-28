// Console user menu: theme choice (same token themes as the phone), persisted per browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONSOLE_THEMES, applyTheme, parseTheme, storedTheme } from "./theme.ts";

test("XG-VA-7 console themes: System plus every token theme; System removes data-theme, others set it and persist", () => {
  assert.deepEqual(CONSOLE_THEMES, [
    "system",
    "light",
    "dark",
    "contrast",
    "editorial",
    "fair",
    "nocturne",
    "nordic",
    "studio",
    "studio-dark",
  ]);
  const attrs = new Map<string, string>();
  const root = {
    setAttribute: (n: string, v: string) => void attrs.set(n, v),
    removeAttribute: (n: string) => void attrs.delete(n),
  };
  const mem = new Map<string, string>();
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  applyTheme("nocturne", root, storage);
  assert.equal(attrs.get("data-theme"), "nocturne");
  assert.equal(storedTheme(storage), "nocturne");
  applyTheme("system", root, storage);
  assert.equal(attrs.has("data-theme"), false);
  assert.equal(parseTheme("neon"), "system");
  assert.equal(storedTheme(undefined), "system");
});
