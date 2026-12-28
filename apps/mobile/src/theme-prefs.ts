// Theme choice (Settings → Appearance): which theme the phone shows and how the choice persists. Pure, no React,
// so node:test covers it. "system" follows the OS light/dark with the Studio pair (XG-VA-7;
// the dev-launcher look is the default); every other value forces one theme from @leadfair/design-tokens
// (contrast = outdoor XG-AX-4; editorial/fair/nocturne/nordic/studio = stylized token sets).
import { theme, themeModes, type ThemeMode } from "@leadfair/design-tokens";

export type ThemePreference = "system" | ThemeMode;

/** The pair "System" follows: the default look, light or dark like the phone. */
export const SYSTEM_PAIR = { light: "studio", dark: "studio-dark" } as const satisfies Record<
  "light" | "dark",
  ThemeMode
>;

/** Settings order: System first, then its Studio pair, then the other themes (tokens.json order). */
export const THEME_PREFERENCES: readonly ThemePreference[] = [
  "system",
  SYSTEM_PAIR.light,
  SYSTEM_PAIR.dark,
  ...themeModes.filter((m) => m !== SYSTEM_PAIR.light && m !== SYSTEM_PAIR.dark),
];
export const THEME_PREF_KEY = "lc.theme-preference";

/** A stored value back to a preference; unknown or missing (a theme removed in a later build) = "system". */
export function parsePreference(v: string | null | undefined): ThemePreference {
  return v && (THEME_PREFERENCES as readonly string[]).includes(v) ? (v as ThemePreference) : "system";
}

/** The theme to render: "system" picks Studio light or dark from the OS scheme; anything else is forced. */
export function resolveMode(p: ThemePreference, scheme: string | null | undefined): ThemeMode {
  return p === "system" ? (scheme === "dark" ? SYSTEM_PAIR.dark : SYSTEM_PAIR.light) : p;
}

/** Dark surfaces need light status-bar icons (a forced dark theme on a light OS too). */
export function isDarkMode(mode: ThemeMode): boolean {
  const h = theme(mode).color.bg.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
  return r + g + b < 3 * 128;
}

/** Device key/value store (expo-secure-store in the app, a Map in tests). */
export interface PrefStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
}

export async function loadPreference(store: PrefStore): Promise<ThemePreference> {
  try {
    return parsePreference(await store.getItemAsync(THEME_PREF_KEY));
  } catch {
    return "system";
  }
}

export async function savePreference(store: PrefStore, p: ThemePreference): Promise<void> {
  await store.setItemAsync(THEME_PREF_KEY, p).catch(() => {});
}

/** Four colours that stand for a theme in the picker swatch: page, card, action, accent. */
export function swatch(mode: ThemeMode): [string, string, string, string] {
  const c = theme(mode).color;
  return [c.bg, c.surface, c.brand, c.accent];
}
