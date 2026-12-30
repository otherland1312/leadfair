// @relation(US-124, scope=range_start)
// SVG sanitiser for customer logos. Allowlist, not blocklist: the input is tokenised and rebuilt from
// known-safe elements and attributes only. Removed: scripts and event handlers, foreignObject, embedded or external
// images, animation (it can rewrite attributes), links to anything but a fragment of the same file (`#id`), CSS
// imports / external url() / escapes, processing instructions, comments. A DOCTYPE or ENTITY is refused outright
// (entity expansion, XXE). The output is served only as an image (`<img>`, `image/svg+xml` with a sandbox CSP),
// never inlined into a page, so this is a second wall, not the only one.
export class SvgError extends Error {}
// @relation(US-124, scope=range_end)

export const SVG_MAX_BYTES = 512 * 1024;
const MAX_ELEMENTS = 20_000;
const MAX_DEPTH = 64;

const ELEMENTS = new Set([
  "svg",
  "g",
  "defs",
  "title",
  "desc",
  "symbol",
  "use",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "textPath",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "mask",
  "pattern",
  "style",
  "filter",
  "feBlend",
  "feColorMatrix",
  "feComponentTransfer",
  "feComposite",
  "feFlood",
  "feGaussianBlur",
  "feMerge",
  "feMergeNode",
  "feMorphology",
  "feOffset",
  "feFuncA",
  "feFuncR",
  "feFuncG",
  "feFuncB",
  "feDropShadow",
]);
/** wrappers whose children stay (the wrapper itself goes): links */
const UNWRAP = new Set(["a", "switch"]);
const ATTRS = new Set([
  "id",
  "class",
  "style",
  "transform",
  "d",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "fx",
  "fy",
  "fr",
  "width",
  "height",
  "points",
  "viewBox",
  "preserveAspectRatio",
  "version",
  "xmlns",
  "xmlns:xlink",
  "xml:space",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-opacity",
  "opacity",
  "clip-path",
  "clip-rule",
  "mask",
  "color",
  "display",
  "visibility",
  "vector-effect",
  "paint-order",
  "shape-rendering",
  "isolation",
  "mix-blend-mode",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "patternUnits",
  "patternContentUnits",
  "patternTransform",
  "maskUnits",
  "maskContentUnits",
  "clipPathUnits",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant",
  "text-anchor",
  "dominant-baseline",
  "alignment-baseline",
  "baseline-shift",
  "letter-spacing",
  "word-spacing",
  "text-decoration",
  "dx",
  "dy",
  "rotate",
  "textLength",
  "lengthAdjust",
  "startOffset",
  "href",
  "xlink:href",
  "filter",
  "filterUnits",
  "primitiveUnits",
  "in",
  "in2",
  "result",
  "mode",
  "operator",
  "k1",
  "k2",
  "k3",
  "k4",
  "stdDeviation",
  "flood-color",
  "flood-opacity",
  "values",
  "type",
  "tableValues",
  "slope",
  "intercept",
  "amplitude",
  "exponent",
  "radius",
  "edgeMode",
  "color-interpolation-filters",
]);
const NS_OK = new Set(["http://www.w3.org/2000/svg", "http://www.w3.org/1999/xlink"]);

const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    const k = e.toLowerCase();
    if (k === "amp") return "&";
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "quot") return '"';
    if (k === "apos") return "'";
    const n = k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
  });
const escText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string) => escText(s).replace(/"/g, "&quot;");

/** url(...) may only point into the same file (#id) */
const urlsSafe = (v: string) =>
  [...v.matchAll(/url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi)].every((m) => m[2]!.trim().startsWith("#"));
const BAD_CSS =
  /@import|@font-face|@namespace|expression\s*\(|behaviou?r\s*:|-moz-binding|javascript:|vbscript:|data:|\\|<\/?/i;

/** One declaration list (style attribute): drop each declaration that is not plainly safe. */
export function cleanDeclarations(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(";")
    .map((d) => d.trim())
    .filter((d) => {
      const m = /^([a-zA-Z-]+)\s*:\s*([\s\S]+)$/.exec(d);
      return (
        m &&
        !BAD_CSS.test(m[2]!) &&
        urlsSafe(m[2]!) &&
        !/url\s*\(/i.test(m[2]!.replace(/url\s*\(\s*['"]?#[^)]*\)/gi, ""))
      );
    })
    .join(";");
}

/** A style sheet (<style>): at-rules other than @media dropped, every declaration block cleaned. */
export function cleanStylesheet(css: string): string {
  let s = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--|-->/g, "");
  // @import / @charset / @namespace statements, @font-face and other blocks except @media
  s = s.replace(/@(?:import|charset|namespace)[^;]*;?/gi, "");
  s = s.replace(/@(?!media)[a-z-]+[^{]*\{(?:[^{}]*|\{[^{}]*\})*\}/gi, "");
  // declarations with an escape are dropped whole; what is left of escapes sits in selectors only
  return s.replace(/\{([^{}]*)\}/g, (_, body: string) => `{${cleanDeclarations(body)}}`).replace(/[<>\\]/g, "");
}

function cleanAttr(el: string, name: string, raw: string): string | null {
  if (!ATTRS.has(name) || /^on/i.test(name)) return null;
  const v = decode(raw).trim();
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v)) return null;
  if (name === "href" || name === "xlink:href") return v.startsWith("#") && /^#[\w:.-]+$/.test(v) ? v : null;
  if (name === "xmlns" || name === "xmlns:xlink") return NS_OK.has(v) ? v : null;
  if (name === "style") {
    const c = cleanDeclarations(v);
    return c || null;
  }
  if (/url\s*\(/i.test(v) && !urlsSafe(v)) return null;
  if (/javascript:|vbscript:|data:/i.test(v)) return null;
  void el;
  return v.slice(0, 100_000);
}

interface El {
  name: string;
  attrs: [string, string][];
  children: (El | string)[];
}

const TAG = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*(\/?)>/y;
const ATTR = /([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;

function parse(src: string): El {
  if (/<!DOCTYPE|<!ENTITY/i.test(src)) throw new SvgError("SVG with a DOCTYPE or entities is not accepted");
  const root: El = { name: "#root", attrs: [], children: [] };
  const stack: El[] = [root];
  let i = 0;
  let count = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    const text = src.slice(i, lt < 0 ? src.length : lt);
    if (text) stack[stack.length - 1]!.children.push(decode(text));
    if (lt < 0) break;
    if (src.startsWith("<!--", lt)) {
      const e = src.indexOf("-->", lt + 4);
      if (e < 0) throw new SvgError("unterminated comment");
      i = e + 3;
      continue;
    }
    if (src.startsWith("<?", lt)) {
      const e = src.indexOf("?>", lt + 2);
      if (e < 0) throw new SvgError("unterminated processing instruction");
      i = e + 2;
      continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const e = src.indexOf("]]>", lt + 9);
      if (e < 0) throw new SvgError("unterminated CDATA");
      stack[stack.length - 1]!.children.push(src.slice(lt + 9, e));
      i = e + 3;
      continue;
    }
    TAG.lastIndex = lt;
    const m = TAG.exec(src);
    if (!m) throw new SvgError("the file is not well-formed SVG");
    i = TAG.lastIndex;
    const [, close, name, rawAttrs, selfClose] = m;
    if (close) {
      const top = stack[stack.length - 1]!;
      if (top.name !== name) throw new SvgError(`mismatched closing tag </${name}>`);
      stack.pop();
      continue;
    }
    if (++count > MAX_ELEMENTS) throw new SvgError("the SVG has too many elements");
    const attrs: [string, string][] = [];
    for (const a of rawAttrs!.matchAll(ATTR)) attrs.push([a[1]!, a[2] ?? a[3] ?? ""]);
    const el: El = { name: name!, attrs, children: [] };
    stack[stack.length - 1]!.children.push(el);
    if (!selfClose) {
      if (stack.length > MAX_DEPTH) throw new SvgError("the SVG is nested too deeply");
      stack.push(el);
    }
  }
  if (stack.length !== 1) throw new SvgError("the file is not well-formed SVG (unclosed element)");
  return root;
}

function serialise(el: El, out: string[], counts: { shapes: number }) {
  const name = el.name;
  if (UNWRAP.has(name)) {
    for (const c of el.children) if (typeof c !== "string") serialise(c, out, counts);
    return;
  }
  if (!ELEMENTS.has(name)) return; // with its whole subtree: script, foreignObject, image, animate, feImage, namespaced editor data
  if (["path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "use"].includes(name))
    counts.shapes++;
  const attrs = el.attrs
    .map(([k, v]) => [k, cleanAttr(name, k, v)] as const)
    .filter((a): a is readonly [string, string] => a[1] !== null);
  out.push(`<${name}${attrs.map(([k, v]) => ` ${k}="${escAttr(v)}"`).join("")}>`);
  for (const c of el.children) {
    if (typeof c === "string") {
      if (name === "style") out.push(escText(cleanStylesheet(c)));
      else if (["title", "desc", "text", "tspan", "textPath"].includes(name)) out.push(escText(c));
    } else serialise(c, out, counts);
  }
  out.push(`</${name}>`);
}

const num = (s: string | undefined) => {
  if (s === undefined) return NaN;
  const m = /^\s*([0-9.]+(?:e[+-]?\d+)?)\s*(px)?\s*$/i.exec(s);
  return m ? Number(m[1]) : NaN;
};

export interface CleanSvg {
  svg: string;
  /** the viewBox after trimming: the intrinsic size (aspect ratio) */
  width: number;
  height: number;
}

/**
 * Sanitise an SVG. `trim` (optional, in viewBox units, from the console's raster of the file) replaces the viewBox
 * with the bounding box of the visible content; it must lie inside the original viewBox.
 */
export function sanitizeSvg(
  input: string | Uint8Array,
  trim?: { x: number; y: number; w: number; h: number } | null,
): CleanSvg {
  const src = typeof input === "string" ? input : Buffer.from(input).toString("utf8");
  if (Buffer.byteLength(src) > SVG_MAX_BYTES) throw new SvgError("the SVG is larger than 512 KB");
  const root = parse(src.replace(/^﻿/, ""));
  const top = root.children.filter((c): c is El => typeof c !== "string");
  if (top.length !== 1 || top[0]!.name !== "svg") throw new SvgError("the file is not an SVG image (no <svg> root)");
  const svg = top[0]!;
  const get = (k: string) => svg.attrs.find(([n]) => n === k)?.[1];
  let vb = (get("viewBox") ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (vb.length !== 4 || vb.some((n) => !Number.isFinite(n)) || vb[2]! <= 0 || vb[3]! <= 0) {
    const w = num(get("width")),
      h = num(get("height"));
    if (!(w > 0 && h > 0)) throw new SvgError("the SVG needs a viewBox (or a width and height in px)");
    vb = [0, 0, w, h];
  }
  if (trim) {
    const ok = [trim.x, trim.y, trim.w, trim.h].every(Number.isFinite) && trim.w > 0 && trim.h > 0;
    const eps = Math.max(vb[2]!, vb[3]!) * 0.001;
    if (
      !ok ||
      trim.x < vb[0]! - eps ||
      trim.y < vb[1]! - eps ||
      trim.x + trim.w > vb[0]! + vb[2]! + eps ||
      trim.y + trim.h > vb[1]! + vb[3]! + eps
    )
      throw new SvgError("the trim box lies outside the image");
    vb = [trim.x, trim.y, trim.w, trim.h];
  }
  const round = (n: number) => Math.round(n * 1000) / 1000;
  vb = vb.map(round);
  // the root: a fixed viewBox, size = viewBox (unitless), the SVG namespace; everything else from the allowlist
  svg.attrs = [
    ["xmlns", "http://www.w3.org/2000/svg"],
    ...(src.includes("xlink:href") ? ([["xmlns:xlink", "http://www.w3.org/1999/xlink"]] as [string, string][]) : []),
    ...svg.attrs.filter(
      ([k]) => !["viewBox", "width", "height", "x", "y", "xmlns", "xmlns:xlink", "preserveAspectRatio"].includes(k),
    ),
    ["viewBox", vb.join(" ")],
    ["width", String(vb[2])],
    ["height", String(vb[3])],
  ];
  const out: string[] = [];
  const counts = { shapes: 0 };
  serialise(svg, out, counts);
  if (!counts.shapes) throw new SvgError("the SVG has no drawable content (embedded raster images are removed)");
  return { svg: out.join(""), width: Math.max(1, Math.round(vb[2]!)), height: Math.max(1, Math.round(vb[3]!)) };
}
