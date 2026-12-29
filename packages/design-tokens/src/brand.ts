// The leadfair logo as geometry (concept "viewfinder + card"), redrawn by hand
// from shapes, not traced from the sketch. One source for every place that draws it: tools/brand/build.ts
// writes the SVG files and rasters from it, the phone (react-native-svg) and the console (inline SVG) render it
// directly, the API inlines it in its pages. Colours come from tokens.json `brand.*` (logo roles per theme:
// `theme.*.logo-ink` / `logo-accent`). docs/design/brand.md has clear space, minimum sizes and the rules.
//
// Units: the mark is a 64 x 64 box. Four viewfinder brackets (round caps and joins) frame a business card
// tilted -28 deg. The card is split along one diagonal into an ink part (lower left) and an accent corner
// (upper right) with a narrow gap between them: the gap keeps the corner readable when the mark is a single
// colour (monochrome, Android themed icon, notification silhouette), so every variant shares one geometry.
import { WORDMARK } from "./brand-wordmark.ts";

export { WORDMARK };

/** Mark box size (units). */
export const MARK_SIZE = 64;
/** Bracket stroke width (units): 1.25 px at the 16 px favicon. */
export const BRACKET_STROKE = 5;

const f = (n: number) => String(Math.round(n * 100) / 100);

// ---- brackets ---------------------------------------------------------------------------
// Frame square (stroke centre line) 8..56; arms 13 long; inner corner radius 4.
const LO = 8,
  HI = 56,
  ARM = 13,
  R = 4;
const bracket = (sx: 1 | -1, sy: 1 | -1) => {
  const cx = sx === 1 ? LO : HI,
    cy = sy === 1 ? LO : HI;
  const sweep = sx * sy === 1 ? 1 : 0;
  return `M${f(cx)} ${f(cy + sy * ARM)}V${f(cy + sy * R)}A${R} ${R} 0 0 ${sweep} ${f(cx + sx * R)} ${f(cy)}H${f(cx + sx * ARM)}`;
};
/** The four corner brackets as one stroked path (stroke = ink, width BRACKET_STROKE, round caps and joins). */
export const BRACKETS = [bracket(1, 1), bracket(-1, 1), bracket(1, -1), bracket(-1, -1)].join("");

// ---- card -------------------------------------------------------------------------------
// Card 32 x 20, corner radius 3, centred at (32, 32.5), rotated CARD_ANGLE. Local coordinates: origin at the
// card centre. The split line runs from the top edge (x = splitTop) to the bottom edge (x = splitBottom, just
// before the corner arc), so the accent is the card's upper-right corner, almost a triangle; each part stops
// GAP/2 short of the line. Both ends stay on the straight edges: the parts are plain lines and corner arcs.
export const CARD = {
  w: 32,
  h: 20,
  r: 3,
  cx: 32,
  cy: 32.5,
  angle: -28,
  splitTop: -3,
  splitBottom: 11.9,
  gap: 1.6,
} as const;
const card = () => {
  const { w, h, r, splitTop, splitBottom, gap } = CARD;
  const hw = w / 2,
    hh = h / 2;
  // horizontal shift of the split line moved gap/2 along its normal
  const shift = ((gap / 2) * Math.hypot(splitBottom - splitTop, h)) / h;
  const ink = `M${f(splitTop - shift)} ${f(-hh)}H${f(-hw + r)}A${r} ${r} 0 0 0 ${f(-hw)} ${f(-hh + r)}V${f(hh - r)}A${r} ${r} 0 0 0 ${f(-hw + r)} ${f(hh)}H${f(splitBottom - shift)}Z`;
  const accent = `M${f(splitTop + shift)} ${f(-hh)}H${f(hw - r)}A${r} ${r} 0 0 1 ${f(hw)} ${f(-hh + r)}V${f(hh - r)}A${r} ${r} 0 0 1 ${f(Math.max(hw - r, splitBottom + shift))} ${f(hh)}H${f(splitBottom + shift)}Z`;
  return { ink, accent };
};
const parts = card();
/** Ink part of the card (lower left), in card-local units: draw inside CARD_TRANSFORM. */
export const CARD_INK = parts.ink;
/** Accent corner of the card (upper right), card-local units. */
export const CARD_ACCENT = parts.accent;
/** SVG transform that places the card in the mark box. */
export const CARD_TRANSFORM = `translate(${CARD.cx} ${CARD.cy}) rotate(${CARD.angle})`;

// ---- lockup -----------------------------------------------------------------------------
/** Lockup = mark (box 0..64) + wordmark; width in units, height = MARK_SIZE. */
export const LOCKUP_WIDTH = Math.ceil(WORDMARK.right + 1);

export type LogoColors = { ink: string; accent: string };
export type LogoKind = "mark" | "lockup";

/** The logo as an SVG document (or fragment with `inner`). `size` = rendered height in px (optional). */
export function logoSvg(
  kind: LogoKind,
  c: LogoColors,
  o: { height?: number; title?: string; inner?: boolean; pad?: number; background?: string } = {},
): string {
  const pad = o.pad ?? 0;
  const w = (kind === "lockup" ? LOCKUP_WIDTH : MARK_SIZE) + 2 * pad;
  const h = MARK_SIZE + 2 * pad;
  const body =
    (o.background ? `<rect x="${-pad}" y="${-pad}" width="${w}" height="${h}" fill="${o.background}"/>` : "") +
    `<path d="${BRACKETS}" fill="none" stroke="${c.ink}" stroke-width="${BRACKET_STROKE}" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<g transform="${CARD_TRANSFORM}"><path d="${CARD_INK}" fill="${c.ink}"/><path d="${CARD_ACCENT}" fill="${c.accent}"/></g>` +
    (kind === "lockup" ? `<path d="${WORDMARK.d}" fill="${c.ink}"/>` : "");
  if (o.inner) return body;
  const title = o.title ?? "leadfair";
  const size = o.height ? ` width="${f((w / h) * o.height)}" height="${o.height}"` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-pad} ${-pad} ${w} ${h}"${size} role="img" aria-label="${title}"><title>${title}</title>${body}</svg>`;
}
