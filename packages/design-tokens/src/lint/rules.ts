// Design-system guards (XG-VA-1..3, XG-SM-2/4): tokens only, font-size budget,
// shared pressed style, spinner allow-list. Regex/line based on purpose: no ESLint/stylelint dependency,
// fast enough for test:unit. A line (or the line above it) with `ds-lint-allow <rule>` is exempt; say why.

export type Rule =
  | "raw-color"
  | "raw-size"
  | "font-budget"
  | "raw-pressable"
  | "spinner"
  | "hermes-intl"
  | "literal-string"
  | "primary-button"
  | "raw-icon"
  | "icon-align";
export interface Finding {
  file: string;
  line: number;
  rule: Rule;
  message: string;
}

/** React Native style properties whose numeric values must come from tokens. */
const SIZE_PROPS = [
  "fontSize",
  "lineHeight",
  "letterSpacing",
  "padding",
  "paddingTop",
  "paddingBottom",
  "paddingLeft",
  "paddingRight",
  "paddingHorizontal",
  "paddingVertical",
  "margin",
  "marginTop",
  "marginBottom",
  "marginLeft",
  "marginRight",
  "marginHorizontal",
  "marginVertical",
  "gap",
  "rowGap",
  "columnGap",
  "borderRadius",
  "borderTopLeftRadius",
  "borderTopRightRadius",
  "borderBottomLeftRadius",
  "borderBottomRightRadius",
  "borderWidth",
  "borderTopWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "borderRightWidth",
  "width",
  "height",
  "minWidth",
  "minHeight",
  "maxWidth",
  "maxHeight",
  "top",
  "left",
  "right",
  "bottom",
];
const SIZE_RE = new RegExp(`\\b(${SIZE_PROPS.join("|")})\\s*:\\s*(-?\\d+(?:\\.\\d+)?)\\b(?!\\s*[%*/+-])`, "g");
const ICON_SIZE_RE = /\bsize=\{(\d+)\}/g;
const HEX_RE = /(["'`])#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\1|\b(?:rgba?|hsla?)\(/g;
const FONT_RE =
  /\bfont\(\s*t\s*,\s*"([\w-]+)"|font\.size\.(\w+)|font\.size\[\s*"([\w-]+)"\s*\]|(?:type\.phone\.|typeRole\(\s*t\s*,\s*")(\w+)/g;
const PRESSABLE_RE = /<(Pressable|TouchableOpacity|TouchableHighlight|TouchableWithoutFeedback)\b/g;
const SPINNER_RE = /<ActivityIndicator\b/g;
/** icon glyphs only through the DS <Icon> (it aligns them optically to the text they label). */
const RAW_ICON_RE = /<(Ionicons|MaterialIcons|MaterialCommunityIcons|Feather|FontAwesome\w*)\b/g;
/** An <Icon …> element (one line) and whether it declares alignTo. */
const ICON_RE = /<Icon\b(?:[^<>]|=>)*?\/>/g;
const leadingJsx = (l: string) => /^\s*(?:\{[^<]*?(?:&&|\?|:)\s*)?\(?\s*<(\w+)/.exec(l)?.[1];
const indent = (l: string) => /^\s*/.exec(l)![0].length;
/** Is line i inside a row? The parent's opening tag (lines up to the first line indented less) sets flexDirection
 *  "row"; an opaque style (a variable or function) counts as a row, a visible style without it is a column. */
function inRow(lines: string[], i: number): boolean {
  const me = indent(lines[i]!);
  let k = i - 1;
  while (k >= 0 && (indent(lines[k]!) >= me || !/^\s*</.test(lines[k]!))) k--;
  const tag = lines.slice(Math.max(0, k), i).join("\n");
  if (/flexDirection:\s*"row"/.test(tag)) return true;
  if (/flexDirection:\s*"column"/.test(tag)) return false;
  return !/style=\{\{/.test(tag) && /style=\{/.test(tag);
}

const INTL_RE = /\bIntl\.(\w+)/g;
/** The Intl surface of Hermes (React Native): anything else crashes on the phone. */
export const HERMES_INTL = new Set(["Collator", "DateTimeFormat", "NumberFormat", "getCanonicalLocales"]);
/** Single-line JSX text with words in it: UI copy must come from the catalogue (string lint). */
const JSX_TEXT_RE =
  /(?:<[A-Za-z][\w.]*(?:\s[^<>]*)?|<\/[\w.]+)>([^<>{}=;()?:|&,]*[A-Za-zÄÖÜäöüß]{2,}[^<>{}=;()?:|&,]*)<\/?[A-Za-z]/g;
/** Language names are written in their own language (endonyms), never translated. */
const ENDONYMS = new Set(["English", "Deutsch"]);
const BUTTON_RE = /<Button\b([^>]*)>?/g;

/** The label role (section headers) is the support size in another face/case: it never adds a size. */
const roleOf = (r: string) => (r === "label" ? "support" : r);

/** Budget of distinct font sizes per screen (XG-VA-2). */
export const FONT_BUDGET = 4;

/** Resolve the size names a source uses to px (so `md` and `type.phone.body` count once). */
export function fontPx(
  src: string,
  sizes: Record<string, number>,
  typePhone: Record<string, number>,
): Map<number, string> {
  const out = new Map<number, string>();
  for (const m of src.matchAll(FONT_RE)) {
    const name = m[4] ? `type.${roleOf(m[4])}` : (m[1] ?? m[2] ?? m[3])!;
    const px = m[4] ? typePhone[roleOf(m[4])] : sizes[name];
    if (px !== undefined && !out.has(px)) out.set(px, name);
  }
  return out;
}

const allowed = (lines: string[], i: number, rule: Rule) =>
  [lines[i], lines[i - 1]].some((l) => l !== undefined && new RegExp(`ds-lint-allow\\b[^\\n]*\\b${rule}\\b`).test(l));
const stripComment = (l: string) =>
  /^\s*(\*|\/\*\*?)/.test(l) ? "" : l.replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, "");

/** TS/TSX source of a screen or component. `screen` = a route file (font budget applies). */
export function lintSource(
  file: string,
  src: string,
  opts: { screen: boolean; pressableBase?: boolean; iconBase?: boolean; phone?: boolean; fontPx?: Map<number, string> },
): Finding[] {
  const out: Finding[] = [];
  const lines = src.split("\n");
  const sizes = new Map<string, number>();
  lines.forEach((raw, i) => {
    const l = stripComment(raw);
    const at = (rule: Rule, message: string) =>
      !allowed(lines, i, rule) && out.push({ file, line: i + 1, rule, message });
    for (const m of l.matchAll(HEX_RE)) at("raw-color", `raw colour ${m[0]}: use a theme role (t.color.*)`);
    for (const m of l.matchAll(SIZE_RE))
      if (Number(m[2]) !== 0) at("raw-size", `${m[1]}: ${m[2]}: use a token (t.space/radius/touch/font)`);
    for (const m of l.matchAll(ICON_SIZE_RE)) at("raw-size", `icon size={${m[1]}}: use sizes(t).icon.*`);
    if (!opts.pressableBase)
      for (const m of l.matchAll(PRESSABLE_RE))
        at("raw-pressable", `raw <${m[1]}>: use PressableBase / Button (shared pressed style, XG-SM-2)`);
    for (const _ of l.matchAll(SPINNER_RE))
      at("spinner", "ActivityIndicator outside the allow-list: show a skeleton or a sentence (XG-SM-4)");
    if (!opts.iconBase && /\.tsx$/.test(file))
      for (const m of l.matchAll(RAW_ICON_RE))
        at("raw-icon", `raw <${m[1]}>: use the DS <Icon> (alignTo=<text role> when it sits next to text)`);
    // icon-align: an <Icon> without alignTo whose JSX sibling (same line, or the neighbouring line at the same
    // indentation) is a <Text>: a row of icon + label must share one optical centre
    for (const m of l.matchAll(ICON_RE)) {
      if (/\balignTo=/.test(m[0])) continue;
      const after = l.slice(m.index! + m[0].length);
      const before = l.slice(0, m.index!);
      // same line: a following / preceding <Text> sibling (not the other branch of `cond ? <Icon/> : <Text>`)
      const sameLine =
        /^\s*(?::\s*null\s*)?(?:\)|\}|\s)*\s*(?:\{[^<]*)?<Text\b/.test(after) ||
        /<\/Text>\s*(?:\}|\)|\s)*$/.test(before);
      const own = leadingJsx(raw) === "Icon" || /^\s*\{.*<Icon\b/.test(raw);
      const near =
        own &&
        [lines[i - 1], lines[i + 1]].some(
          (n) => n !== undefined && indent(n) === indent(raw) && leadingJsx(n) === "Text",
        ) &&
        inRow(lines, i);
      if (sameLine || near)
        at(
          "icon-align",
          '<Icon> next to a <Text> without alignTo: pass the label\'s role (alignTo="body" / [role, weight]) so both share one optical centre',
        );
    }
    if (opts.phone)
      for (const m of l.matchAll(INTL_RE))
        if (!HERMES_INTL.has(m[1]!))
          at("hermes-intl", `Intl.${m[1]} does not exist on Hermes (only ${[...HERMES_INTL].join(", ")})`);
    if (/\.tsx$/.test(file))
      for (const m of l.matchAll(JSX_TEXT_RE))
        if (m[1]!.trim() && !ENDONYMS.has(m[1]!.trim()))
          at("literal-string", `literal UI text "${m[1]!.trim().slice(0, 40)}": use the catalogue (t("…"))`);
    if (opts.screen)
      for (const m of l.matchAll(FONT_RE)) {
        const k = m[4] ? `type.${roleOf(m[4])}` : (m[1] ?? m[2] ?? m[3])!;
        if (!sizes.has(k)) sizes.set(k, i + 1);
      }
  });
  if (opts.screen && opts.fontPx && opts.fontPx.size > FONT_BUDGET) {
    const list = [...opts.fontPx.entries()].sort((a, b) => a[0] - b[0]).map(([px, n]) => `${px}px (${n})`);
    out.push({
      file,
      line: 1,
      rule: "font-budget",
      message: `${opts.fontPx.size} font sizes incl. the DS components it renders: ${list.join(", ")}; budget ${FONT_BUDGET} per screen (XG-VA-2)`,
    });
  } else if (opts.screen && !opts.fontPx && sizes.size > FONT_BUDGET) {
    out.push({
      file,
      line: [...sizes.values()][FONT_BUDGET]!,
      rule: "font-budget",
      message: `${sizes.size} font sizes (${[...sizes.keys()].join(", ")}); budget ${FONT_BUDGET} per screen (XG-VA-2)`,
    });
  }
  if (opts.screen) {
    const primaries =
      [...src.matchAll(BUTTON_RE)].filter((m) => !/variant=/.test(m[1]!) || /variant="primary"/.test(m[1]!)).length +
      [...src.matchAll(/testID="[\w-]*-primary"/g)].length;
    if (primaries > 1 && !allowed(lines, 0, "primary-button"))
      out.push({
        file,
        line: 1,
        rule: "primary-button",
        message: `${primaries} primary buttons in one screen file; one primary per screen (XG-CL-1)`,
      });
  }
  return out;
}

/** Console stylesheet: every colour and length through var(--lc-*). Media queries and 1px a11y utilities are exempt. */
export function lintCss(file: string, src: string): Finding[] {
  const out: Finding[] = [];
  const lines = src.split("\n");
  lines.forEach((raw, i) => {
    const l = raw.replace(/\/\*.*?\*\//g, "");
    if (/^\s*@media\b/.test(l) || /\.sr-only\b/.test(l) || allowed(lines, i, "raw-size")) return;
    for (const m of l.matchAll(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/g))
      if (!allowed(lines, i, "raw-color"))
        out.push({ file, line: i + 1, rule: "raw-color", message: `raw colour ${m[0]}: use var(--lc-color-*)` });
    for (const m of l.matchAll(/(?<![\w-])(\d*\.?\d+)(px|rem|em)\b/g))
      if (Number(m[1]) !== 0)
        out.push({ file, line: i + 1, rule: "raw-size", message: `raw length ${m[0]}: use var(--lc-*)` });
  });
  return out;
}
