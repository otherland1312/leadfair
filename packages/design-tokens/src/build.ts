// @relation(REQ-NF-022, scope=file)
// Build: tokens.json -> dist/tokens.css, dist/tokens.ts, dist/tailwind-preset.cjs, dist/nativewind.css,
// and refresh the inlined tokens in docs/design/preview.html.
// Usage: node --experimental-strip-types src/build.ts [--check]
//   --check: write nothing; exit 1 if any output is stale (used by the test).
// The build refuses to emit when a contrast pair fails or the themes differ in roles.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  PKG,
  checkContrast,
  loadJson,
  loadTokens,
  parseHex,
  themeColors,
  themeNames,
  themeParity,
  type Dim,
  type Shadow,
  type Token,
} from "./lib.ts";

const tokens = loadTokens();
const PREVIEW = join(PKG, "../../docs/design/preview.html");
const HEADER =
  "Generated from packages/design-tokens/tokens.json by src/build.ts. Do not edit; edit tokens.json and run the build.";

// ---- guards ---------------------------------------------------------------------------
const parity = themeParity(tokens);
if (parity.length) fail(`theme roles differ: ${parity.join(", ")}`);
const results = checkContrast(tokens);
const failed = results.filter((r) => !r.pass);
if (failed.length) {
  // @relation(REQ-NF-022, scope=range_start)
  fail(
    "contrast check failed:\n" +
      failed.map((r) => `  [${r.theme}] ${r.fg} on ${r.bg}: ${r.ratio.toFixed(2)} < ${r.min} (${r.usedBy})`).join("\n"),
  );
  // @relation(REQ-NF-022, scope=range_end)
}

// skins (shape and type per theme): only existing base paths, only known themes, only bundled faces
const baseTokens = tokens.filter((t) => t.path[0] !== "skin");
const basePaths = new Set(baseTokens.map((t) => t.path.join(".")));
const skinNames = [...new Set(tokens.filter((t) => t.path[0] === "skin").map((t) => t.path[1]!))];
/** Skin tokens of one theme, re-rooted so they look like base tokens (skin.fair.radius.md -> radius.md). */
const skinOf = (name: string): Token[] =>
  tokens.filter((t) => t.path[0] === "skin" && t.path[1] === name).map((t) => ({ ...t, path: t.path.slice(2) }));
for (const name of skinNames) {
  if (!themeNames(tokens).includes(name)) fail(`skin.${name}: no theme.${name}`);
  for (const t of skinOf(name))
    if (!basePaths.has(t.path.join(".")))
      fail(`skin.${name}.${t.path.join(".")}: not a base token (a skin may only override existing paths)`);
}
const FONTS = join(PKG, "fonts");
const faces = [
  ...new Set(tokens.filter((t) => t.path.at(-2) === "face" && t.value !== "system").map((t) => t.value as string)),
].sort();
for (const f of faces)
  if (!existsSync(join(FONTS, `${f}.ttf`)))
    fail(`font face ${f}: no bundled file fonts/${f}.ttf (fonts are bundled, never fetched)`);

// ---- helpers --------------------------------------------------------------------------
let scope: Token[] = baseTokens;
const group = (...prefix: string[]) => scope.filter((t) => prefix.every((p, i) => t.path[i] === p));
/** Run `fn` with `group()` reading another token list (a re-rooted skin). */
const within = <T>(list: Token[], fn: () => T): T => {
  const prev = scope;
  scope = list;
  try {
    return fn();
  } finally {
    scope = prev;
  }
};
const key = (t: Token, depth: number) => t.path.slice(depth).join("-");
const dim = (v: unknown) => v as Dim;
const px = (v: unknown) => `${dim(v).value}${dim(v).unit}`;
const rem = (v: unknown) => `${+(dim(v).value / 16).toFixed(4)}rem`;
const bezier = (v: unknown) => `cubic-bezier(${(v as number[]).join(", ")})`;
const shadowCss = (s: Shadow) =>
  s.blur.value === 0 && s.offsetY.value === 0
    ? "none"
    : `${px(s.offsetX)} ${px(s.offsetY)} ${px(s.blur)} ${px(s.spread)} ${s.color}`;
const fontStack = (v: unknown) => (v as string[]).map((f) => (/\s/.test(f) ? `"${f}"` : f)).join(", ");

function cssVars(): string[] {
  const out: string[] = [];
  for (const t of group("palette")) out.push(`--lc-palette-${key(t, 1)}: ${t.value};`);
  for (const t of group("brand")) out.push(`--lc-brand-${key(t, 1)}: ${t.value};`);
  for (const t of group("font", "family")) out.push(`--lc-font-family-${key(t, 2)}: ${fontStack(t.value)};`);
  for (const t of group("font", "weight")) out.push(`--lc-font-weight-${key(t, 2)}: ${t.value};`);
  for (const t of group("font", "size")) out.push(`--lc-font-size-${key(t, 2)}: ${rem(t.value)};`);
  for (const t of group("font", "line-height")) out.push(`--lc-line-height-${key(t, 2)}: ${t.value};`);
  for (const t of group("font", "tracking")) out.push(`--lc-tracking-${key(t, 2)}: ${px(t.value)};`);
  for (const t of group("font", "case")) out.push(`--lc-font-case-${key(t, 2)}: ${t.value};`);
  for (const t of group("space")) out.push(`--lc-space-${key(t, 1)}: ${px(t.value)};`);
  for (const t of group("radius")) out.push(`--lc-radius-${key(t, 1)}: ${px(t.value)};`);
  for (const t of group("border-width")) out.push(`--lc-border-width-${key(t, 1)}: ${px(t.value)};`);
  for (const t of group("elevation")) out.push(`--lc-shadow-${key(t, 1)}: ${shadowCss(t.value as Shadow)};`);
  for (const t of group("motion", "duration")) out.push(`--lc-duration-${key(t, 2)}: ${px(t.value)};`);
  for (const t of group("motion", "easing")) out.push(`--lc-ease-${key(t, 2)}: ${bezier(t.value)};`);
  for (const t of group("motion", "press")) out.push(`--lc-press-${key(t, 2)}: ${t.value};`);
  for (const t of group("icon")) out.push(`--lc-icon-${key(t, 1)}: ${px(t.value)};`);
  for (const t of group("touch")) out.push(`--lc-touch-${key(t, 1)}: ${px(t.value)};`);
  for (const t of group("z")) out.push(`--lc-z-${key(t, 1)}: ${t.value};`);
  for (const t of group("type")) out.push(`--lc-type-${key(t, 1)}: ${rem(t.value)};`);
  for (const t of group("rhythm")) out.push(`--lc-rhythm-${key(t, 1)}: ${px(t.value)};`);
  for (const t of group("timing")) out.push(`--lc-timing-${key(t, 1)}: ${px(t.value)};`);
  for (const t of group("density")) out.push(`--lc-density-${key(t, 1)}: ${px(t.value)};`);
  for (const t of group("layout")) out.push(`--lc-layout-${key(t, 1)}: ${t.value};`);
  return out;
}
const colorVars = (mode: string) => Object.entries(themeColors(tokens, mode)).map(([k, v]) => `--lc-color-${k}: ${v};`);
const block = (sel: string, lines: string[], indent = "") =>
  `${indent}${sel} {\n${lines.map((l) => `${indent}  ${l}`).join("\n")}\n${indent}}`;

// ---- dist/tokens.css ------------------------------------------------------------------
const TIMERS = ["toast", "undo-window"]; // timers, not animations: never collapsed by reduced motion
const reduceMotion = group("motion", "duration")
  .filter((t) => !TIMERS.includes(t.path[2]!))
  .map((t) => `--lc-duration-${key(t, 2)}: 0ms;`);
const BUILTIN = ["light", "dark", "contrast"];
/** Stylized themes beyond light/dark/contrast: chosen in the app settings or the console menu, never by the OS. */
const extraThemes = themeNames(tokens).filter((m) => !BUILTIN.includes(m));
const themeDescription = (m: string) => {
  const d = (loadJson("tokens.json").theme as Record<string, { $description?: string }>)[m]?.$description ?? m;
  return d.split(":")[0]!;
};
const isDark = (m: string) => {
  const [r, g, b] = parseHex(themeColors(tokens, m).bg!);
  return r + g + b < 3 * 128;
};
const WEIGHTS: Record<string, number> = {
  Thin: 100,
  Light: 300,
  Book: 400,
  Regular: 400,
  Medium: 500,
  SemiBold: 600,
  Bold: 700,
  ExtraBold: 800,
};
/** Family names that the camel-case split gets wrong. */
const FAMILY: Record<string, string> = { JetBrainsMono: "JetBrains Mono" };
/** @font-face for every bundled face: "FiraSansCondensed-SemiBold" -> family "Fira Sans Condensed", weight 600. */
const fontFaces = faces.map((f) => {
  const [fam, w] = f.split("-") as [string, string];
  const family = FAMILY[fam] ?? fam.replace(/([a-z])([A-Z])/g, "$1 $2");
  if (!(w in WEIGHTS)) fail(`font face ${f}: unknown weight ${w}`);
  return `@font-face { font-family: "${family}"; font-weight: ${WEIGHTS[w]}; font-style: normal; font-display: swap; src: url("../fonts/${f}.ttf") format("truetype"); }`;
});
const css = [
  `/* ${HEADER} */`,
  ...(fontFaces.length
    ? [
        "/* Bundled OFL faces of the stylized themes (fonts/README.md); served with the app, never fetched from a CDN. */\n" +
          fontFaces.join("\n"),
      ]
    : []),
  '/* Theme: follows the OS by default; force with <html data-theme="light"> or data-theme="dark". */',
  block(":root", [...cssVars(), "color-scheme: light;", ...colorVars("light")]),
  "@media (prefers-color-scheme: dark) {\n" +
    block(':root:not([data-theme="light"])', ["color-scheme: dark;", ...colorVars("dark")], "  ") +
    "\n}",
  block(':root[data-theme="dark"]', ["color-scheme: dark;", ...colorVars("dark")]),
  ...(themeNames(tokens).includes("contrast")
    ? [
        "/* Outdoor / high-contrast theme (XG-AX-4): forced with data-theme=\"contrast\" or by the OS 'more contrast' setting. */",
        "@media (prefers-contrast: more) {\n" +
          block(
            ':root:not([data-theme="light"]):not([data-theme="dark"])',
            ["color-scheme: light;", ...colorVars("contrast")],
            "  ",
          ) +
          "\n}",
        block(':root[data-theme="contrast"]', ["color-scheme: light;", ...colorVars("contrast")]),
      ]
    : []),
  ...extraThemes.map(
    (m) =>
      `/* ${themeDescription(m)} */\n` +
      block(`:root[data-theme="${m}"]`, [
        `color-scheme: ${isDark(m) ? "dark" : "light"};`,
        ...colorVars(m),
        ...within(skinOf(m), cssVars),
      ]),
  ),
  "@media (prefers-reduced-motion: reduce) {\n" + block(":root", reduceMotion, "  ") + "\n}",
  "",
].join("\n\n");

// ---- dist/nativewind.css (only selectors NativeWind understands) ------------------------
const nativewindCss = [
  `/* ${HEADER} */`,
  "/* For NativeWind v4 global.css: colour roles as variables, dark via the OS setting. */",
  block(":root", colorVars("light")),
  "@media (prefers-color-scheme: dark) {\n" + block(":root", colorVars("dark"), "  ") + "\n}",
  "",
].join("\n\n");

// ---- dist/tokens.ts -------------------------------------------------------------------
const nest = (list: Token[], depth: number, map: (t: Token) => unknown) => {
  const o: Record<string, unknown> = {};
  for (const t of list) {
    let cur = o;
    const p = t.path.slice(depth);
    p.slice(0, -1).forEach((k) => (cur = (cur[k] ??= {}) as Record<string, unknown>));
    cur[p.at(-1)!] = map(t);
  }
  return o;
};
const camel = (s: string) => s.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const num = (t: Token) => dim(t.value).value;
const nativeShadow = (s: Shadow) => {
  const [r, g, b, a] = parseHex(s.color);
  const hex =
    "#" +
    [r, g, b]
      .map((c) => c.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();
  return {
    shadowColor: hex,
    shadowOpacity: +a.toFixed(3),
    shadowRadius: s.blur.value / 2,
    shadowOffset: { width: s.offsetX.value, height: s.offsetY.value },
    elevation: Math.round(s.offsetY.value / 1.5),
  };
};
const colorObj = (mode: string) =>
  Object.fromEntries(Object.entries(themeColors(tokens, mode)).map(([k, v]) => [camel(k), v]));
const camelKeys = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [camel(k), v]));

const shape = () => ({
  palette: nest(group("palette"), 1, (t) => t.value),
  brand: camelKeys(nest(group("brand"), 1, (t) => t.value)),
  font: {
    family: nest(group("font", "family"), 2, (t) => fontStack(t.value)),
    face: nest(group("font", "face"), 2, (t) => t.value),
    case: nest(group("font", "case"), 2, (t) => t.value),
    weight: nest(group("font", "weight"), 2, (t) => String(t.value)),
    size: nest(group("font", "size"), 2, num),
    lineHeight: nest(group("font", "line-height"), 2, (t) => t.value),
    tracking: nest(group("font", "tracking"), 2, num),
  },
  space: nest(group("space"), 1, num),
  radius: camelKeys(nest(group("radius"), 1, num)),
  borderWidth: camelKeys(nest(group("border-width"), 1, num)),
  elevation: nest(group("elevation"), 1, (t) => ({
    css: shadowCss(t.value as Shadow),
    native: nativeShadow(t.value as Shadow),
  })),
  motion: {
    duration: camelKeys(nest(group("motion", "duration"), 2, num)),
    press: camelKeys(nest(group("motion", "press"), 2, (t) => t.value)),
    sheet: camelKeys(nest(group("motion", "sheet"), 2, (t) => t.value)),
    easing: nest(group("motion", "easing"), 2, (t) => t.value),
  },
  icon: nest(group("icon"), 1, num),
  touch: nest(group("touch"), 1, num),
  z: nest(group("z"), 1, (t) => t.value),
  feedback: camelKeys(nest(group("feedback"), 1, (t) => t.value)),
  timing: camelKeys(nest(group("timing"), 1, num)),
  type: nest(group("type"), 1, num),
  rhythm: camelKeys(nest(group("rhythm"), 1, num)),
  layout: camelKeys(nest(group("layout"), 1, (t) => t.value)),
  density: camelKeys(nest(group("density"), 1, num)),
});
/** Drop empty groups so a skin carries only what it overrides. */
const prune = (o: unknown): unknown => {
  if (!o || typeof o !== "object" || Array.isArray(o)) return o;
  const out = Object.fromEntries(
    Object.entries(o)
      .map(([k, v]) => [k, prune(v)])
      .filter(([, v]) => !(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0)),
  );
  return out;
};
const tsObj = {
  color: Object.fromEntries(themeNames(tokens).map((m) => [m, colorObj(m)])),
  ...shape(),
  skin: Object.fromEntries(skinNames.map((m) => [m, prune(within(skinOf(m), shape))])),
};

const ts = `// ${HEADER}
// Numbers are density-independent pixels (React Native) or CSS px; font.tracking is in em;
// font.lineHeight is a multiplier (React Native: lineHeight = size * multiplier).

export const tokens = ${JSON.stringify(tsObj, null, 2)} as const;

export type Tokens = typeof tokens;
export type ThemeMode = keyof typeof tokens.color;
export type ColorRole = keyof typeof tokens.color.light;
/** Literal token types widened to number/string: a skin changes values, never keys. */
type Widen<T> = T extends number ? number : T extends string ? string : T extends readonly (infer U)[] ? readonly Widen<U>[] : { readonly [K in keyof T]: Widen<T[K]> };
export type Theme = Widen<Omit<Tokens, "color" | "skin">> & { font: { weight: Tokens["font"]["weight"] }; mode: ThemeMode; color: Widen<(typeof tokens.color)["light"]> };

/** Every theme in tokens.json order: light, dark, contrast, then the stylized themes. */
export const themeModes = Object.keys(tokens.color) as ThemeMode[];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const merge = (a: Obj, b: Obj | undefined): Obj => {
  if (!b) return a;
  const o: Obj = { ...a };
  for (const [k, v] of Object.entries(b)) o[k] = isObj(v) && isObj(a[k]) && !("css" in v) ? merge(a[k] as Obj, v) : v;
  return o;
};
const cache: Partial<Record<ThemeMode, Theme>> = {};

/** The resolved theme for one mode, skin (shape and type) merged: \`theme(useColorScheme() ?? "light").color.brand\`. */
export function theme(mode: ThemeMode): Theme {
  if (cache[mode]) return cache[mode];
  const { color, skin, ...base } = tokens;
  const t = { ...merge(base as unknown as Obj, (skin as Record<string, Obj>)[mode]), mode, color: color[mode] } as unknown as Theme;
  return (cache[mode] = t);
}

/** Colour roles as CSS variables, e.g. for NativeWind \`vars(cssVars(mode))\` or a web style attribute. */
export function cssVars(mode: ThemeMode): Record<\`--lc-color-\${string}\`, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tokens.color[mode])) out[\`--lc-color-\${k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())}\`] = v;
  return out as Record<\`--lc-color-\${string}\`, string>;
}

/** Line height in px for React Native. */
export const lineHeight = (size: keyof typeof tokens.font.size, lh: keyof typeof tokens.font.lineHeight = "normal"): number =>
  Math.round(tokens.font.size[size] * tokens.font.lineHeight[lh]);
`;

// ---- dist/tailwind-preset.cjs ---------------------------------------------------------
const v = (name: string) => `var(--lc-${name})`;
const preset = {
  theme: {
    extend: {
      colors: Object.fromEntries(Object.keys(themeColors(tokens, "light")).map((k) => [k, v(`color-${k}`)])),
      spacing: Object.fromEntries(group("space").map((t) => [key(t, 1), px(t.value)])),
      borderRadius: Object.fromEntries(group("radius").map((t) => [key(t, 1), px(t.value)])),
      borderWidth: Object.fromEntries(group("border-width").map((t) => [key(t, 1), px(t.value)])),
      fontFamily: Object.fromEntries(group("font", "family").map((t) => [key(t, 2), t.value])),
      fontWeight: Object.fromEntries(group("font", "weight").map((t) => [key(t, 2), String(t.value)])),
      fontSize: Object.fromEntries(group("font", "size").map((t) => [key(t, 2), rem(t.value)])),
      lineHeight: Object.fromEntries(group("font", "line-height").map((t) => [key(t, 2), String(t.value)])),
      boxShadow: Object.fromEntries(group("elevation").map((t) => [key(t, 1), shadowCss(t.value as Shadow)])),
      transitionDuration: Object.fromEntries(group("motion", "duration").map((t) => [key(t, 2), px(t.value)])),
      transitionTimingFunction: Object.fromEntries(group("motion", "easing").map((t) => [key(t, 2), bezier(t.value)])),
      zIndex: Object.fromEntries(group("z").map((t) => [key(t, 1), String(t.value)])),
      minHeight: Object.fromEntries(group("touch").map((t) => [`touch-${key(t, 1)}`, px(t.value)])),
      minWidth: Object.fromEntries(group("touch").map((t) => [`touch-${key(t, 1)}`, px(t.value)])),
      height: Object.fromEntries(group("density").map((t) => [`density-${key(t, 1)}`, px(t.value)])),
    },
  },
};
const tailwind = `// ${HEADER}
// Tailwind v3 / NativeWind v4 preset: presets: [require("@leadfair/design-tokens/tailwind")].
// Colours are CSS variables, so load dist/tokens.css (web) or dist/nativewind.css (NativeWind) once.
// No dark: variants needed: the variables switch with the theme.
module.exports = ${JSON.stringify(preset, null, 2)};
`;

// ---- preview.html refresh -------------------------------------------------------------
const pairsJson = JSON.stringify((loadJson("contrast-pairs.json") as { pairs: unknown[] }).pairs);
function refreshPreview(html: string): string {
  return html
    .replace(
      /(\/\* @tokens:start \*\/)[\s\S]*?(\/\* @tokens:end \*\/)/,
      (_, a: string, b: string) =>
        `${a}\n${css.replaceAll('url("../fonts/', 'url("../../packages/design-tokens/fonts/')}${b}`,
    )
    .replace(
      /(\/\* @pairs:start \*\/)[\s\S]*?(\/\* @pairs:end \*\/)/,
      (_, a: string, b: string) => `${a}${pairsJson}${b}`,
    );
}

// ---- write / check ----------------------------------------------------------------------
const outputs: [string, string][] = [
  [join(PKG, "dist/tokens.css"), css],
  [join(PKG, "dist/nativewind.css"), nativewindCss],
  [join(PKG, "dist/tokens.ts"), ts],
  [join(PKG, "dist/tailwind-preset.cjs"), tailwind],
];
if (existsSync(PREVIEW)) outputs.push([PREVIEW, refreshPreview(readFileSync(PREVIEW, "utf8"))]);

const check = process.argv.includes("--check");
const stale = outputs.filter(([f, c]) => !existsSync(f) || readFileSync(f, "utf8") !== c).map(([f]) => f);
if (check) {
  if (stale.length) fail(`stale outputs (run the build): ${stale.join(", ")}`);
  console.log("design-tokens: outputs are up to date");
} else {
  mkdirSync(join(PKG, "dist"), { recursive: true });
  for (const [f, c] of outputs) writeFileSync(f, c);
  const worst = Math.min(...results.map((r) => r.ratio));
  console.log(
    `design-tokens: ${tokens.length} tokens, ${results.length} contrast checks pass (lowest ${worst.toFixed(2)}:1); wrote ${outputs.length} files`,
  );
}

function fail(msg: string): never {
  console.error(`design-tokens: ${msg}`);
  process.exit(1);
}
