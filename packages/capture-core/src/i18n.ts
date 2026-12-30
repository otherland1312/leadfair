// @relation(REQ-NF-023, scope=range_start)
// UI language helpers. The EN/DE string catalogue itself moved to the app in design system
// v0.2: apps/mobile/src/i18n/<area>.{en,de}.ts (one namespace per area). This module keeps
// the platform-free parts: language list, OS-locale pick and the pseudo-locale for layout tests.
export type Lang = "en" | "de";
// @relation(REQ-NF-023, scope=range_end)
export const LANGS: readonly Lang[] = ["en", "de"];

/** First supported language from the OS preference list (e.g. ["de-DE", "en-US"]). */
export function pickLang(locales: readonly string[]): Lang {
  for (const l of locales) {
    const base = l.toLowerCase().split(/[-_]/)[0] as Lang;
    if (LANGS.includes(base)) return base;
  }
  return "en";
}

/** Pseudo-locale for layout tests: accented and ~35% longer, placeholders kept. */
export function pseudo(s: string): string {
  const map: Record<string, string> = {
    a: "á",
    e: "é",
    i: "í",
    o: "ö",
    u: "ü",
    A: "Å",
    E: "É",
    O: "Ö",
    U: "Ü",
    c: "ç",
    n: "ñ",
  };
  const body = s.replace(/\{\w+\}|./g, (m) => (m.length > 1 ? m : (map[m] ?? m)));
  return `[${body}${"·".repeat(Math.ceil(s.length * 0.35))}]`;
}
