// Token loading, alias resolution and WCAG contrast. No dependencies on purpose.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const PKG = join(import.meta.dirname, "..");

type Json = { [k: string]: unknown };
export type Dim = { value: number; unit: string };
export type Shadow = { color: string; offsetX: Dim; offsetY: Dim; blur: Dim; spread: Dim };
export type Token = { path: string[]; type: string; value: unknown; description?: string };
export type Pair = { fg: string; bg: string; level: "text" | "large" | "ui" | "booth"; usedBy: string };

export const loadJson = (file: string): Json => JSON.parse(readFileSync(join(PKG, file), "utf8")) as Json;

/** Flatten a DTCG tree into tokens; `$type` is inherited from the nearest group. */
export function flatten(tree: Json, path: string[] = [], inherited?: string): Token[] {
  const type = (tree.$type as string | undefined) ?? inherited;
  if ("$value" in tree) {
    if (!type) throw new Error(`token ${path.join(".")} has no $type`);
    return [{ path, type, value: tree.$value, description: tree.$description as string | undefined }];
  }
  return Object.entries(tree)
    .filter(([k]) => !k.startsWith("$"))
    .flatMap(([k, v]) => flatten(v as Json, [...path, k], type));
}

/** Resolve `{a.b.c}` aliases (recursively, with cycle guard). */
export function resolveAll(tokens: Token[]): Token[] {
  const byPath = new Map(tokens.map((t) => [t.path.join("."), t]));
  const resolve = (v: unknown, seen: string[]): unknown => {
    if (typeof v === "string") {
      const m = /^\{([^}]+)\}$/.exec(v);
      if (!m) return v;
      const ref = m[1]!;
      if (seen.includes(ref)) throw new Error(`alias cycle: ${[...seen, ref].join(" -> ")}`);
      const t = byPath.get(ref);
      if (!t) throw new Error(`unknown alias {${ref}}`);
      return resolve(t.value, [...seen, ref]);
    }
    return v;
  };
  return tokens.map((t) => ({ ...t, value: resolve(t.value, [t.path.join(".")]) }));
}

export function loadTokens(): Token[] {
  return resolveAll(flatten(loadJson("tokens.json")));
}

/** Theme names in tokens.json order (light, dark, and from v0.2 the outdoor `contrast` theme). */
export function themeNames(tokens: Token[]): string[] {
  return [...new Set(tokens.filter((t) => t.path[0] === "theme").map((t) => t.path[1]!))];
}

export function themeColors(tokens: Token[], mode: string): Record<string, string> {
  return Object.fromEntries(
    tokens
      .filter((t) => t.path[0] === "theme" && t.path[1] === mode)
      .map((t) => [t.path.slice(2).join("-"), t.value as string]),
  );
}

// ---- WCAG 2.x contrast -------------------------------------------------------------
export function parseHex(hex: string): [number, number, number, number] {
  const h = hex.replace("#", "");
  if (!/^([0-9a-f]{6}|[0-9a-f]{8})$/i.test(h)) throw new Error(`not a #rrggbb[aa] colour: ${hex}`);
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
}

export function luminance(hex: string): number {
  const [r, g, b] = parseHex(hex)
    .slice(0, 3)
    .map((c) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** text = WCAG 1.4.3 AA; large/ui = 3:1; booth = 7:1 for booth-critical text (XG-AX-4: status, toasts, consent, visitor). */
export const MIN: Record<Pair["level"], number> = { text: 4.5, large: 3, ui: 3, booth: 7 };
/** The outdoor/high-contrast theme must reach 7:1 for every text pair, 4.5:1 for every ui pair (XG-AX-4). */
export const CONTRAST_THEME_MIN: Record<Pair["level"], number> = { text: 7, large: 7, ui: 4.5, booth: 7 };

export type ContrastResult = Pair & {
  theme: string;
  fgHex: string;
  bgHex: string;
  ratio: number;
  min: number;
  pass: boolean;
};

export function checkContrast(tokens = loadTokens()): ContrastResult[] {
  const { pairs } = loadJson("contrast-pairs.json") as { pairs: Pair[] };
  const out: ContrastResult[] = [];
  for (const theme of themeNames(tokens)) {
    const c = themeColors(tokens, theme);
    const mins = theme === "contrast" ? CONTRAST_THEME_MIN : MIN;
    for (const p of pairs) {
      const fgHex = c[p.fg];
      const bgHex = c[p.bg];
      if (!fgHex || !bgHex) throw new Error(`contrast pair ${p.fg}/${p.bg}: unknown role in ${theme}`);
      const ratio = contrast(fgHex, bgHex);
      out.push({ ...p, theme, fgHex, bgHex, ratio, min: mins[p.level], pass: ratio >= mins[p.level] });
    }
  }
  return out;
}

/** Every theme must define exactly the same roles as `light`. */
export function themeParity(tokens = loadTokens()): string[] {
  const l = Object.keys(themeColors(tokens, "light"));
  const out: string[] = [];
  for (const th of themeNames(tokens).filter((x) => x !== "light")) {
    const d = Object.keys(themeColors(tokens, th));
    out.push(
      ...l.filter((k) => !d.includes(k)).map((k) => `${th} lacks ${k}`),
      ...d.filter((k) => !l.includes(k)).map((k) => `light lacks ${k} (has ${th})`),
    );
  }
  return out;
}
