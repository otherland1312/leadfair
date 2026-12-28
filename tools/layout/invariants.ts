// Layout invariants: pure checks over one probe of a screen (the layout probe of EN-1 builds).
// Bugs seen on a Pixel phone: shutter ~58 px off centre, scan tab at 1/3 width, the Team search
// placeholder not centred with its magnifier. One class of bug, so one checker for every screen:
//   row-align   an icon and the one-line text next to it (same native parent) share one optical centre
//   centre      an element that declares "centred" (nativeID `lc-layout:center` / `center-screen`) is centred
//   text-cut    no text is ellipsized, clipped by its own box or by an ancestor (unless it declares `trunc`)
//   touch       every interactive element is >= 48 dp (hit slop counts)
//   overlap     interactive elements never partly overlap (full containment = intended layering)
// Tolerance for alignment: ±1.5 dp. Optical centre of a text line = middle of its x-height band (cap-height band
// for text without lower-case letters), from the real span font; of an icon glyph = middle of its ink box.

export type Rect4 = [number, number, number, number];

export interface TextInfo {
  text: string;
  hint?: string;
  fontPad?: boolean;
  maxLines?: number;
  pad?: Rect4;
  boxH: number;
  boxW: number;
  lines: number;
  ellipsized: number;
  layoutH: number;
  lineW: number;
  lineX?: [number, number];
  vgrav?: string;
  baseline?: number;
  lineTop?: number;
  lineBottom?: number;
  size?: number;
  xh?: number;
  caph?: number;
  /** glyph ink of the first line, relative to the baseline (top < 0) */
  ink?: [number, number];
  fm?: [number, number, number, number];
}

export interface ProbeNode {
  i: number;
  p: number;
  d: number;
  win: number;
  cls: string;
  id?: string;
  nid?: string;
  label?: string;
  b: Rect4;
  vis?: Rect4;
  alpha?: number;
  scroll?: boolean;
  click?: boolean;
  edit?: boolean;
  image?: boolean;
  bg?: boolean;
  /** its background hides what is under it */
  opaque?: boolean;
  slop?: Rect4;
  tv?: TextInfo;
}

export interface Probe {
  density: number;
  screen: [number, number];
  windows?: number;
  activity?: string;
  nodes: ProbeNode[];
  error?: string;
}

export type Rule = "row-align" | "centre" | "text-cut" | "touch" | "overlap";

export interface Violation {
  rule: Rule;
  /** element ids (testID, else class#index) */
  elements: string[];
  /** measured offset or size in dp (signed where it has a direction) */
  measured: number;
  limit: number;
  message: string;
  /** screen px boxes to show in the cropped evidence */
  boxes: Rect4[];
  /** optional guide lines (screen px y) */
  guides?: number[];
}

export const TOL_DP = 1.5;
export const TOUCH_DP = 48;
export const ROW_GAP_DP = 24;
const INTENT = "lc-layout:";

export const intents = (n: ProbeNode): Set<string> =>
  new Set(
    (n.nid ?? "")
      .split(/[\s,]+/)
      .filter((s) => s.startsWith(INTENT))
      .map((s) => s.slice(INTENT.length)),
  );

/** Element name for reports: testID, else accessibility label, else class#index. */
export function nameOf(n: ProbeNode, nodes: ProbeNode[]): string {
  if (n.id) return n.id;
  // nearest ancestor with a testID gives context ("team-search>Text#41")
  let p = nodes[n.p];
  for (let k = 0; p && k < 4; k++, p = nodes[p.p]) if (p.id) return `${p.id}>${n.cls}#${n.i}`;
  return n.label ? `${n.cls}"${n.label.slice(0, 24)}"` : `${n.cls}#${n.i}`;
}

const PUA = (cp: number) => (cp >= 0xe000 && cp <= 0xf8ff) || cp >= 0xf0000;
/** An icon-font glyph (Ionicons etc.): one private-use code point. */
export function isIconGlyph(n: ProbeNode): boolean {
  const s = n.tv?.text ?? "";
  const cps = [...s];
  return cps.length === 1 && PUA(cps[0]!.codePointAt(0)!);
}
const shownText = (n: ProbeNode) => (n.tv ? n.tv.text || n.tv.hint || "" : "");
const area = (r: Rect4) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1]);
const inter = (a: Rect4, b: Rect4): Rect4 => [
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
  Math.min(a[2], b[2]),
  Math.min(a[3], b[3]),
];
export const contains = (a: Rect4, b: Rect4, e = 1) =>
  b[0] >= a[0] - e && b[1] >= a[1] - e && b[2] <= a[2] + e && b[3] <= a[3] + e;

/** Nodes drawn on top: visible, not transparent, in the topmost window (an open modal hides what is under it), not
 *  covered by an opaque view drawn later (a swipe action behind its row, a screen under another). */
export function shownNodes(p: Probe): ProbeNode[] {
  const vis = p.nodes.filter((n) => n.vis && area(n.vis) > 0);
  const top = Math.max(0, ...vis.filter((n) => n.win > 0 && (n.tv || n.click)).map((n) => n.win));
  const hidden = new Set<number>();
  const covers = vis.filter((m) => m.opaque && (m.alpha ?? 1) > 0.99 && m.win === top);
  // subtree end per node (DFS order: a subtree is a contiguous index range)
  const end = new Map<number, number>();
  for (let k = p.nodes.length - 1; k >= 0; k--) {
    const n = p.nodes[k]!;
    end.set(n.i, Math.max(end.get(n.i) ?? n.i, n.i));
    if (n.p >= 0) end.set(n.p, Math.max(end.get(n.p) ?? n.p, end.get(n.i)!));
  }
  for (const n of p.nodes) {
    if ((n.alpha ?? 1) < 0.05 || (n.p >= 0 && hidden.has(n.p))) {
      hidden.add(n.i);
      continue;
    }
    if (n.vis && covers.some((m) => m.i > end.get(n.i)! && contains(m.vis!, n.vis!, 0))) hidden.add(n.i);
  }
  return vis.filter((n) => n.win === top && !hidden.has(n.i));
}

/** Optical vertical centre (screen px) of a node: icon ink middle, text x-height (or cap-height) middle, else box middle. */
export function opticalCentreY(n: ProbeNode): number {
  const tv = n.tv;
  if (tv?.baseline !== undefined) {
    const base = n.b[1] + tv.baseline;
    if (isIconGlyph(n) && tv.ink) return base + (tv.ink[0] + tv.ink[1]) / 2;
    const s = shownText(n);
    const lower = /\p{Ll}/u.test(s);
    const h = lower ? tv.xh : tv.caph;
    if (h !== undefined) return base - h / 2;
  }
  return (n.b[1] + n.b[3]) / 2;
}

/** Horizontal extent of what is drawn: text lines (not the view box), else the box. */
export function contentX(n: ProbeNode): [number, number] {
  if (n.tv?.lineX && shownText(n)) return [n.b[0] + n.tv.lineX[0], n.b[0] + n.tv.lineX[1]];
  return [n.b[0], n.b[2]];
}

function isAncestor(nodes: ProbeNode[], a: ProbeNode, b: ProbeNode): boolean {
  for (let p = nodes[b.p]; p; p = nodes[p.p]) if (p.i === a.i) return true;
  return false;
}

const isIcon = (n: ProbeNode, density: number) =>
  isIconGlyph(n) || (!!n.image && n.b[2] - n.b[0] <= TOUCH_DP * density && n.b[3] - n.b[1] <= TOUCH_DP * density);

/** Texts stacked with `t` (x-overlap, vertical gap <= 8 dp, chained), `t` included, top to bottom. */
function stackOf(t: ProbeNode, texts: ProbeNode[], d: number): ProbeNode[] {
  const xo = (a: ProbeNode, b: ProbeNode) => Math.min(a.b[2], b.b[2]) - Math.max(a.b[0], b.b[0]) > 0;
  const out = [t];
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of texts) {
      if (out.includes(s)) continue;
      if (
        out.some(
          (o) =>
            xo(o, s) &&
            s.b[1] - o.b[3] <= 8 * d &&
            o.b[1] - s.b[3] <= 8 * d &&
            Math.min(o.b[3], s.b[3]) - Math.max(o.b[1], s.b[1]) <= 0.5 * d,
        )
      ) {
        out.push(s);
        grew = true;
      }
    }
  }
  return out.sort((a, b) => a.b[1] - b.b[1]);
}

/** (i) icon + one-line text siblings share one optical centre. */
export function rowAlign(p: Probe, shown = shownNodes(p)): Violation[] {
  const out: Violation[] = [];
  const d = p.density;
  const byParent = new Map<number, ProbeNode[]>();
  for (const n of shown) byParent.set(n.p, [...(byParent.get(n.p) ?? []), n]);
  for (const sibs of byParent.values()) {
    // only what is fully on screen: a row cut by a scroll viewport may hide the lines it aligns to
    const whole = (n: ProbeNode) => !!n.vis && contains(n.vis, n.b, 1);
    for (const icon of sibs.filter((n) => isIcon(n, d) && whole(n))) {
      let best: { n: ProbeNode; gap: number } | null = null;
      for (const s of sibs) {
        if (s === icon || isIcon(s, d) || !s.tv || !shownText(s) || s.tv.lines !== 1 || !whole(s)) continue;
        const overlapY = Math.min(icon.b[3], s.b[3]) - Math.max(icon.b[1], s.b[1]);
        if (overlapY <= 0) continue;
        const gap =
          s.b[0] >= icon.b[2] - 1 ? s.b[0] - icon.b[2] : icon.b[0] >= s.b[2] - 1 ? icon.b[0] - s.b[2] : Number.NaN;
        if (Number.isNaN(gap) || gap > ROW_GAP_DP * d) continue;
        if (!best || gap < best.gap) best = { n: s, gap };
      }
      if (!best) continue;
      // beside, not a badge or a caption above / below: the text box's middle lies within the icon's box
      const iconMid = (icon.b[1] + icon.b[3]) / 2;
      if (Math.abs((best.n.b[1] + best.n.b[3]) / 2 - iconMid) >= (icon.b[3] - icon.b[1]) / 2) continue;
      // a badge on the icon (a filled box around the text that overlaps the icon) is an overlay, not a row
      const t = best.n;
      if (sibs.some((s) => s.bg && !s.tv && contains(s.b, t.b) && s.b[0] < icon.b[2] && s.b[2] > icon.b[0])) continue;
      // a stacked text block (title + sub line, x-overlapping siblings <= 8 dp apart): the icon centres on the block
      const block = stackOf(
        best.n,
        sibs.filter(
          (s) => s.tv && shownText(s) && !isIcon(s, d) && Math.min(s.b[3], icon.b[3]) - Math.max(s.b[1], icon.b[1]) > 0,
        ),
        d,
      );
      const ic = opticalCentreY(icon);
      const tc =
        block.length > 1
          ? (Math.min(...block.map((x) => x.b[1])) + Math.max(...block.map((x) => x.b[3]))) / 2
          : opticalCentreY(best.n);
      const off = (tc - ic) / d;
      if (Math.abs(off) > TOL_DP) {
        out.push({
          rule: "row-align",
          elements: [nameOf(icon, p.nodes), nameOf(best.n, p.nodes)],
          measured: round(off),
          limit: TOL_DP,
          message: `text "${shownText(best.n).slice(0, 40)}" sits ${round(Math.abs(off))} dp ${off > 0 ? "below" : "above"} its icon's centre (limit ±${TOL_DP} dp)`,
          boxes: [icon.b, best.n.b],
          guides: [ic, tc],
        });
      }
    }
  }
  return out;
}

/** Content leaves of a container for the centring check (an intent-marked descendant counts as one leaf). */
function leaves(p: Probe, root: ProbeNode, shown: Set<number>): ProbeNode[] {
  const kids = new Map<number, ProbeNode[]>();
  for (const n of p.nodes) if (shown.has(n.i)) kids.set(n.p, [...(kids.get(n.p) ?? []), n]);
  const out: ProbeNode[] = [];
  const walk = (n: ProbeNode) => {
    for (const k of kids.get(n.i) ?? []) {
      const marked = intents(k).has("center") || intents(k).has("center-screen");
      const ch = kids.get(k.i) ?? [];
      if (marked || (k.tv && shownText(k)) || k.image || (k.bg && ch.length === 0)) out.push(k);
      else walk(k);
    }
  };
  walk(root);
  return out;
}

/** (ii) declared centring: `center-screen` = on the screen's centre line; `center` = each content row centred in the box. */
export function centring(p: Probe, shown = shownNodes(p)): Violation[] {
  const out: Violation[] = [];
  const d = p.density;
  const set = new Set(shown.map((n) => n.i));
  for (const n of shown) {
    const it = intents(n);
    if (it.has("center-screen")) {
      const off = ((n.b[0] + n.b[2]) / 2 - p.screen[0] / 2) / d;
      if (Math.abs(off) > TOL_DP)
        out.push({
          rule: "centre",
          elements: [nameOf(n, p.nodes)],
          measured: round(off),
          limit: TOL_DP,
          message: `centre is ${round(Math.abs(off))} dp ${off > 0 ? "right" : "left"} of the screen's centre line (limit ±${TOL_DP} dp)`,
          boxes: [n.b],
        });
    }
    if (it.has("center")) {
      const ls = leaves(p, n, set);
      // rows: leaves that overlap vertically by more than half the smaller height
      const rows: ProbeNode[][] = [];
      for (const l of [...ls].sort((a, b) => a.b[1] - b.b[1])) {
        const row = rows.find((r) =>
          r.some(
            (x) =>
              Math.min(x.b[3], l.b[3]) - Math.max(x.b[1], l.b[1]) > 0.5 * Math.min(x.b[3] - x.b[1], l.b[3] - l.b[1]),
          ),
        );
        if (row) row.push(l);
        else rows.push([l]);
      }
      const mid = (n.b[0] + n.b[2]) / 2;
      for (const r of rows) {
        const xs = r.map(contentX);
        const c = (Math.min(...xs.map((x) => x[0])) + Math.max(...xs.map((x) => x[1]))) / 2;
        const off = (c - mid) / d;
        if (Math.abs(off) > TOL_DP)
          out.push({
            rule: "centre",
            elements: [nameOf(n, p.nodes), ...r.map((x) => nameOf(x, p.nodes))],
            measured: round(off),
            limit: TOL_DP,
            message: `content row ${r.map((x) => (shownText(x) ? `"${shownText(x).slice(0, 24)}"` : x.cls)).join(" + ")} is ${round(Math.abs(off))} dp ${off > 0 ? "right" : "left"} of the centre of ${nameOf(n, p.nodes)} (limit ±${TOL_DP} dp)`,
            boxes: [n.b, ...r.map((x) => x.b)],
          });
      }
    }
  }
  return out;
}

/** Is any ancestor up to the root a scroll container (its clipping is scrolling, not a cut)? */
const inScroll = (n: ProbeNode) => !!n.scroll;

/** (iii) no cut-off text. */
export function textCut(p: Probe, shown = shownNodes(p)): Violation[] {
  const out: Violation[] = [];
  const d = p.density;
  const [sw, sh] = p.screen;
  for (const n of shown) {
    const tv = n.tv;
    const s = shownText(n);
    if (!tv || !s || isIconGlyph(n)) continue;
    const trunc = intents(n).has("trunc");
    const name = nameOf(n, p.nodes);
    const quote = `"${s.slice(0, 40)}${s.length > 40 ? "…" : ""}"`;
    if (tv.ellipsized > 0 && !trunc)
      out.push({
        rule: "text-cut",
        elements: [name],
        measured: tv.ellipsized,
        limit: 0,
        message: `${quote} is ellipsized (${tv.ellipsized} characters hidden)`,
        boxes: [n.b],
      });
    if (!n.edit && tv.layoutH - tv.boxH > 0.5 * d)
      out.push({
        rule: "text-cut",
        elements: [name],
        measured: round((tv.layoutH - tv.boxH) / d),
        limit: 0.5,
        message: `${quote}: ${tv.lines} line(s) need ${round(tv.layoutH / d)} dp but the box is ${round(tv.boxH / d)} dp: the last line is clipped`,
        boxes: [n.b],
      });
    // drawn width without trailing spaces (getLineWidth counts the space a wrapped line ends with)
    const drawnW = tv.lineX ? tv.lineX[1] - tv.lineX[0] : tv.lineW;
    const overflow = !n.edit && drawnW - tv.boxW > 1 * d;
    if (overflow)
      out.push({
        rule: "text-cut",
        elements: [name],
        measured: round((drawnW - tv.boxW) / d),
        limit: 1,
        message: `${quote} is ${round((drawnW - tv.boxW) / d)} dp wider than its box`,
        boxes: [n.b],
      });
    // clipped by an ancestor (overflow hidden), not by scrolling or the screen edge
    if (!overflow && n.vis && !inScroll(n) && n.b[0] >= 0 && n.b[1] >= 0 && n.b[2] <= sw && n.b[3] <= sh) {
      const cutH = n.b[3] - n.b[1] - (n.vis[3] - n.vis[1]);
      const cutW = n.b[2] - n.b[0] - (n.vis[2] - n.vis[0]);
      // only a cut through the drawn text counts (its box may be wider than the line)
      const [x0, x1] = contentX(n);
      const cutText = Math.max(0, n.vis[0] - x0) + Math.max(0, x1 - n.vis[2]);
      if (cutH > 1.5 * d || cutText > 1.5 * d)
        out.push({
          rule: "text-cut",
          elements: [name],
          measured: round(Math.max(cutH, cutW) / d),
          limit: 1.5,
          message: `${quote} is clipped by an ancestor (${round(cutW / d)} × ${round(cutH / d)} dp hidden)`,
          boxes: [n.b],
        });
    }
  }
  return out;
}

/** (iv) touch targets >= 48 dp (hit slop counts). */
export function touchTargets(p: Probe, shown = shownNodes(p)): Violation[] {
  const out: Violation[] = [];
  const d = p.density;
  for (const n of shown) {
    if (!n.click) continue;
    const s = n.slop ?? [0, 0, 0, 0];
    const w = (n.b[2] - n.b[0] + s[0] + s[2]) / d;
    const h = (n.b[3] - n.b[1] + s[1] + s[3]) / d;
    const min = Math.min(w, h);
    if (min < TOUCH_DP - 0.5)
      out.push({
        rule: "touch",
        elements: [nameOf(n, p.nodes)],
        measured: round(min),
        limit: TOUCH_DP,
        message: `touch target ${round(w)} × ${round(h)} dp (minimum ${TOUCH_DP} dp)`,
        boxes: [n.b],
      });
  }
  return out;
}

/** (v) interactive elements never partly overlap. */
export function overlaps(p: Probe, shown = shownNodes(p)): Violation[] {
  const out: Violation[] = [];
  const d = p.density;
  const cs = shown.filter((n) => n.click);
  for (let a = 0; a < cs.length; a++)
    for (let b = a + 1; b < cs.length; b++) {
      const A = cs[a]!;
      const B = cs[b]!;
      if (isAncestor(p.nodes, A, B) || isAncestor(p.nodes, B, A)) continue;
      // scrolled content against a fixed element: they move against each other, not a layout bug
      if (!!A.scroll !== !!B.scroll) continue;
      const r = inter(A.vis!, B.vis!);
      if (r[2] - r[0] <= d || r[3] - r[1] <= d) continue;
      // layered (one hidden behind or set on the other: >= 90 % of the smaller one covered) is intended, e.g. a swipe
      // action behind its row; a partial overlap leaves both tappable in the shared strip
      if (area(r) >= 0.9 * Math.min(area(A.vis!), area(B.vis!))) continue;
      out.push({
        rule: "overlap",
        elements: [nameOf(A, p.nodes), nameOf(B, p.nodes)],
        measured: round(Math.min(r[2] - r[0], r[3] - r[1]) / d),
        limit: 0,
        message: `interactive elements overlap by ${round((r[2] - r[0]) / d)} × ${round((r[3] - r[1]) / d)} dp`,
        boxes: [A.b, B.b],
      });
    }
  return out;
}

const round = (x: number) => Math.round(x * 10) / 10;

export function checkAll(p: Probe): Violation[] {
  if (p.error) throw new Error(`probe: ${p.error}`);
  const shown = shownNodes(p);
  return [
    ...rowAlign(p, shown),
    ...centring(p, shown),
    ...textCut(p, shown),
    ...touchTargets(p, shown),
    ...overlaps(p, shown),
  ];
}

/** Rough geometry signature: equal on two probes = the screen has settled (no animation, no late data). */
export const signature = (p: Probe) =>
  shownNodes(p)
    .map((n) => `${n.id ?? n.cls}:${n.b.join(",")}:${n.tv?.text ?? ""}`)
    .join("|");
