// @relation(US-124-AC5, scope=file)
// Customer accent colour gate: a workspace may bring its own accent colour, but it is applied in a
// theme only when every contrast pair of contrast-pairs.json that uses an accent role still passes there; otherwise
// the theme keeps its own accent and the admin sees why. One function for the API (validation, console message),
// the console (CSS variables) and the phone (theme provider), so all three decide the same.
//
// Roles the customer colour replaces: `accent` and `visitor-accent` (marks, counters, the viewfinder frame, the
// visitor language switch). `on-accent` follows: the theme's own on-accent when it passes, else black or white,
// whichever has more contrast. The brand logo roles and the primary action colour (`brand`) never change.
// No imports from node: this file runs in React Native too. tokens.test.ts checks ACCENT_PAIRS against the JSON.
import { tokens, type ThemeMode } from "../dist/tokens.ts";

export type AccentLevel = "text" | "large" | "ui" | "booth";
export interface AccentPair {
  fg: string;
  bg: string;
  level: AccentLevel;
}
/** The rows of contrast-pairs.json that touch an accent role (kebab-case role names, as in the JSON). */
export const ACCENT_PAIRS: readonly AccentPair[] = [
  { fg: "on-accent", bg: "accent", level: "booth" },
  { fg: "accent", bg: "camera", level: "ui" },
  { fg: "visitor-accent", bg: "visitor-surface", level: "booth" },
];
/** Same levels as lib.ts MIN / CONTRAST_THEME_MIN (checked in tokens.test.ts). */
export const ACCENT_MIN: Record<AccentLevel, number> = { text: 4.5, large: 3, ui: 3, booth: 7 };
export const ACCENT_CONTRAST_THEME_MIN: Record<AccentLevel, number> = { text: 7, large: 7, ui: 4.5, booth: 7 };

export const ACCENT_RE = /^#[0-9A-Fa-f]{6}$/;

const lum = (hex: string) => {
  const h = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => {
    const s = parseInt(h.slice(i, i + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export function ratio(a: string, b: string): number {
  const [la, lb] = [lum(a), lum(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const camel = (k: string) => k.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());

export interface AccentFailure {
  fg: string;
  bg: string;
  level: AccentLevel;
  ratio: number;
  min: number;
}
export interface AccentThemeResult {
  ok: boolean;
  /** the colours applied when ok (camelCase roles, as in tokens.color) */
  colors: { accent: string; visitorAccent: string; onAccent: string } | null;
  failures: AccentFailure[];
}

/** The on-accent for a customer accent: the theme's own when it passes, else black or white (the higher ratio). */
function onAccentFor(mode: ThemeMode, accent: string): string {
  const own = (tokens.color[mode] as Record<string, string>).onAccent!;
  const min = (mode === "contrast" ? ACCENT_CONTRAST_THEME_MIN : ACCENT_MIN).booth;
  if (ratio(own, accent) >= min) return own;
  return ratio("#000000", accent) >= ratio("#FFFFFF", accent) ? "#000000" : "#FFFFFF";
}

/** The gate for one theme. */
export function accentFor(mode: ThemeMode, hex: string): AccentThemeResult {
  if (!ACCENT_RE.test(hex)) return { ok: false, colors: null, failures: [] };
  const accent = hex.toUpperCase();
  const base = tokens.color[mode] as Record<string, string>;
  const onAccent = onAccentFor(mode, accent);
  const colors: Record<string, string> = { ...base, accent, visitorAccent: accent, onAccent };
  const mins = mode === "contrast" ? ACCENT_CONTRAST_THEME_MIN : ACCENT_MIN;
  const failures: AccentFailure[] = [];
  for (const p of ACCENT_PAIRS) {
    const r = ratio(colors[camel(p.fg)]!, colors[camel(p.bg)]!);
    if (r < mins[p.level])
      failures.push({ fg: p.fg, bg: p.bg, level: p.level, ratio: Math.round(r * 100) / 100, min: mins[p.level] });
  }
  return {
    ok: failures.length === 0,
    colors: failures.length ? null : { accent, visitorAccent: accent, onAccent },
    failures,
  };
}

/** The gate for every theme (tokens order). */
export function accentGate(hex: string): Record<ThemeMode, AccentThemeResult> {
  const out = {} as Record<ThemeMode, AccentThemeResult>;
  for (const m of Object.keys(tokens.color) as ThemeMode[]) out[m] = accentFor(m, hex);
  return out;
}

/**
 * Themes with a dark page background (dark, nocturne, studio-dark): a customer logo shows its dark variant there, or the
 * light one on a white plate. One definition for the API's contrast check, the console and the phone.
 */
export function isDarkMode(mode: ThemeMode): boolean {
  const bg = (tokens.color[mode] as Record<string, string>).bg!;
  return lum(bg) < 0.2;
}
