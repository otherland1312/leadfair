// Console theme choice (user menu): the same token themes as the phone. "system" leaves <html> without
// data-theme, so dist/tokens.css follows the OS (light/dark, "more contrast"); any other value forces
// [data-theme="<mode>"] (colours, radii, shadows, fonts of that theme). Persisted per browser.
import { themeModes, type ThemeMode } from "@leadfair/design-tokens";

export type ConsoleTheme = "system" | ThemeMode;
export const CONSOLE_THEMES: readonly ConsoleTheme[] = ["system", ...themeModes];
const KEY = "lc.console.theme";

export function parseTheme(v: string | null | undefined): ConsoleTheme {
  return v && (CONSOLE_THEMES as readonly string[]).includes(v) ? (v as ConsoleTheme) : "system";
}

export function storedTheme(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): ConsoleTheme {
  try {
    return parseTheme(storage?.getItem(KEY));
  } catch {
    return "system";
  }
}

/** Apply to <html> and remember it. */
export function applyTheme(
  t: ConsoleTheme,
  root: { setAttribute(n: string, v: string): void; removeAttribute(n: string): void } | undefined = globalThis.document
    ?.documentElement,
  storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage,
): void {
  if (root) {
    if (t === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", t);
  }
  try {
    storage?.setItem(KEY, t);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}
