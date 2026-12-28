// Settings → Appearance: theme choice, live resolution and persistence on the device.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  THEME_PREFERENCES,
  THEME_PREF_KEY,
  isDarkMode,
  loadPreference,
  parsePreference,
  resolveMode,
  savePreference,
  swatch,
  type PrefStore,
} from "./theme-prefs.ts";

const memStore = (init: Record<string, string> = {}): PrefStore & { data: Map<string, string> } => {
  const data = new Map(Object.entries(init));
  return { data, getItemAsync: async (k) => data.get(k) ?? null, setItemAsync: async (k, v) => void data.set(k, v) };
};

describe("theme preference", () => {
  test("XG-VA-7 XG-AX-4 the picker offers System, its Studio pair, Cobalt light/dark, High contrast and the four stylized themes; System is first", () => {
    assert.deepEqual(THEME_PREFERENCES, [
      "system",
      "studio",
      "studio-dark",
      "light",
      "dark",
      "contrast",
      "editorial",
      "fair",
      "nocturne",
      "nordic",
    ]);
  });

  test("XG-VA-7 System follows the OS light/dark with Studio (the default look); any other choice forces its theme", () => {
    assert.equal(resolveMode("system", "dark"), "studio-dark");
    assert.equal(resolveMode("system", "light"), "studio");
    assert.equal(resolveMode("system", null), "studio");
    assert.equal(resolveMode("light", "dark"), "light");
    assert.equal(resolveMode("dark", "light"), "dark");
    assert.equal(resolveMode("nocturne", "light"), "nocturne");
    assert.equal(resolveMode("contrast", "dark"), "contrast");
  });

  test("XG-VA-7 the choice persists on the device and survives a restart; unknown stored values fall back to System", async () => {
    const store = memStore();
    assert.equal(await loadPreference(store), "system", "default before any choice");
    await savePreference(store, "fair");
    assert.equal(store.data.get(THEME_PREF_KEY), "fair");
    assert.equal(await loadPreference(store), "fair", "read back after restart");
    assert.equal(await loadPreference(memStore({ [THEME_PREF_KEY]: "neon" })), "system");
    assert.equal(parsePreference(undefined), "system");
    const broken: PrefStore = {
      getItemAsync: () => Promise.reject(new Error("keystore")),
      setItemAsync: () => Promise.reject(new Error("keystore")),
    };
    assert.equal(await loadPreference(broken), "system");
    await savePreference(broken, "dark"); // never throws into the UI
  });

  test("XG-VA-7 status bar: dark and nocturne are dark surfaces, the paper and white themes are not; every swatch is four colours", () => {
    assert.equal(isDarkMode("dark"), true);
    assert.equal(isDarkMode("nocturne"), true);
    assert.equal(isDarkMode("studio-dark"), true);
    for (const m of ["light", "contrast", "editorial", "fair", "nordic", "studio"] as const)
      assert.equal(isDarkMode(m), false, m);
    for (const p of THEME_PREFERENCES)
      if (p !== "system") for (const c of swatch(p)) assert.match(c, /^#[0-9A-F]{6}$/i);
  });
});

test("XG-VA-1 D9: every font face a theme uses is bundled offline by the expo-font plugin (no network fetch)", async () => {
  const { readFileSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { theme, themeModes } = await import("@leadfair/design-tokens");
  const root = join(import.meta.dirname, "..");
  const app = JSON.parse(readFileSync(join(root, "app.json"), "utf8")) as { expo: { plugins: unknown[] } };
  const plugin = app.expo.plugins.find((p) => Array.isArray(p) && p[0] === "expo-font") as
    [string, { fonts: string[] }] | undefined;
  assert.ok(plugin, "expo-font plugin in app.json");
  const bundled = new Set(
    plugin[1].fonts.map((f) =>
      f
        .split("/")
        .pop()!
        .replace(/\.ttf$/, ""),
    ),
  );
  for (const f of plugin[1].fonts) assert.ok(existsSync(join(root, f)), f);
  const used = new Set(themeModes.flatMap((m) => Object.values(theme(m).font.face)).filter((f) => f !== "system"));
  assert.deepEqual([...used].sort(), [...bundled].sort());
});

test("XG-VA-1 D9: the dev-client font registry (src/fonts.ts) lists exactly the faces app.json bundles natively", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = join(import.meta.dirname, "..");
  const app = JSON.parse(readFileSync(join(root, "app.json"), "utf8")) as { expo: { plugins: unknown[] } };
  const plugin = app.expo.plugins.find((p) => Array.isArray(p) && p[0] === "expo-font") as [
    string,
    { fonts: string[] },
  ];
  const native = plugin[1].fonts
    .map((f) =>
      f
        .split("/")
        .pop()!
        .replace(/\.ttf$/, ""),
    )
    .sort();
  const src = readFileSync(join(root, "src/fonts.ts"), "utf8");
  const reg = [...src.matchAll(/"([\w-]+)": require\("[^"]*\/([\w-]+)\.ttf"\)/g)]
    .map((m) => (assert.equal(m[1], m[2]), m[1]!))
    .sort();
  assert.deepEqual(reg, native);
});
