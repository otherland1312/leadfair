// Every logo file the build writes: path (repo-relative), pixel size, what it is. tools/brand/build.ts renders
// from this list; brand.test.ts checks each file exists with this size and that every configured icon path
// (app.json, console index.html, the API's /brand route) is one of them.
import { tokens } from "../../packages/design-tokens/dist/tokens.ts";
import { LOCKUP_WIDTH, MARK_SIZE } from "../../packages/design-tokens/src/brand.ts";

const B = tokens.brand;
export type Colors = { ink: string; accent: string };
export const COLOR: Colors = { ink: B.ink, accent: B.accent };
export const MONO: Colors = { ink: B.onDark, accent: B.onDark };

export interface Raster {
  file: string;
  kind: "mark" | "lockup";
  colors: Colors;
  /** pixel width x height */
  w: number;
  h: number;
  /** share of the canvas height the 64-unit mark box takes (sets the padding) */
  fill: number;
  /** solid background (no transparency), else transparent */
  background?: string;
  use: string;
}

/** Pixel width of a raster of height h: the canvas is the logo box plus equal padding on all sides. */
const width = (kind: "mark" | "lockup", h: number, fill: number) => {
  const pad = (MARK_SIZE / fill - MARK_SIZE) / 2;
  return Math.round((((kind === "lockup" ? LOCKUP_WIDTH : MARK_SIZE) + 2 * pad) * h) / (MARK_SIZE + 2 * pad));
};

const M = "apps/mobile/assets/brand";
const C = "apps/console/public";
const S = "packages/design-tokens/brand/png";

/**
 * Safe areas: Android adaptive icon 108 dp canvas, visible circle 66 dp: fill 0.54 keeps the bracket corners
 * (34.8 units from the centre) at 31.7 dp < 33 dp. Android 12+ splash icon: content inside a circle of 2/3 of
 * the canvas: fill 0.6. Notification icon: 24 dp with a 22 dp live area: fill 0.92. iOS icon: full-bleed
 * square, the system rounds the corners: fill 0.64.
 */
export const RASTERS: Raster[] = [
  // phone (app.json)
  {
    file: `${M}/icon.png`,
    kind: "mark",
    colors: COLOR,
    w: 1024,
    h: 1024,
    fill: 0.64,
    background: B.iconBg,
    use: "iOS icon, legacy Android icon (app.json icon / ios.icon)",
  },
  {
    file: `${M}/adaptive-foreground.png`,
    kind: "mark",
    colors: COLOR,
    w: 1024,
    h: 1024,
    fill: 0.54,
    use: "Android adaptive icon foreground (background colour brand.icon-bg)",
  },
  {
    file: `${M}/adaptive-monochrome.png`,
    kind: "mark",
    colors: MONO,
    w: 1024,
    h: 1024,
    fill: 0.54,
    use: "Android 13+ themed icon (monochromeImage)",
  },
  {
    file: `${M}/splash-icon.png`,
    kind: "mark",
    colors: COLOR,
    w: 1024,
    h: 1024,
    fill: 0.6,
    use: "splash, light (expo-splash-screen image)",
  },
  {
    file: `${M}/splash-icon-dark.png`,
    kind: "mark",
    colors: MONO,
    w: 1024,
    h: 1024,
    fill: 0.6,
    use: "splash, dark (expo-splash-screen dark.image)",
  },
  {
    file: `${M}/notification-icon.png`,
    kind: "mark",
    colors: MONO,
    w: 96,
    h: 96,
    fill: 0.92,
    use: "Android notification small icon (white silhouette, expo-notifications icon)",
  },
  // console (index.html)
  { file: `${C}/favicon-16.png`, kind: "mark", colors: COLOR, w: 16, h: 16, fill: 1, use: "favicon fallback" },
  { file: `${C}/favicon-32.png`, kind: "mark", colors: COLOR, w: 32, h: 32, fill: 1, use: "favicon fallback" },
  {
    file: `${C}/favicon-48.png`,
    kind: "mark",
    colors: COLOR,
    w: 48,
    h: 48,
    fill: 1,
    use: "favicon fallback (Windows, Google)",
  },
  {
    file: `${C}/apple-touch-icon.png`,
    kind: "mark",
    colors: COLOR,
    w: 180,
    h: 180,
    fill: 0.7,
    background: B.iconBg,
    use: "iOS home-screen bookmark",
  },
  // API static (/brand/<file>) for e-mails and other servers: opaque white so dark-mode mail clients keep it legible
  {
    file: `${S}/leadfair-mail.png`,
    kind: "lockup",
    colors: COLOR,
    w: width("lockup", 120, 0.8),
    h: 120,
    fill: 0.8,
    background: B.iconBg,
    use: "e-mail header/footer logo (shown 131 x 40 px)",
  },
  {
    file: `${S}/leadfair-mark-256.png`,
    kind: "mark",
    colors: COLOR,
    w: 256,
    h: 256,
    fill: 0.8,
    background: B.iconBg,
    use: "avatar / social / store listing helper",
  },
  {
    file: `${S}/leadfair-lockup-512.png`,
    kind: "lockup",
    colors: COLOR,
    w: width("lockup", 512, 1),
    h: 512,
    fill: 1,
    use: "lockup raster, transparent (slides, documents)",
  },
  {
    file: `${S}/leadfair-lockup-mono-512.png`,
    kind: "lockup",
    colors: MONO,
    w: width("lockup", 512, 1),
    h: 512,
    fill: 1,
    use: "monochrome lockup raster, transparent (dark backgrounds)",
  },
];

/** Vector sources (generated from packages/design-tokens/src/brand.ts; edit the geometry there). */
export const SVGS = {
  "packages/design-tokens/brand/leadfair-lockup.svg": { kind: "lockup", colors: COLOR },
  "packages/design-tokens/brand/leadfair-lockup-mono.svg": { kind: "lockup", colors: MONO },
  "packages/design-tokens/brand/leadfair-mark.svg": { kind: "mark", colors: COLOR },
  "packages/design-tokens/brand/leadfair-mark-mono.svg": { kind: "mark", colors: MONO },
  "packages/design-tokens/brand/leadfair-app-icon.svg": {
    kind: "mark",
    colors: COLOR,
    fill: 0.64,
    background: B.iconBg,
  },
} as const;

/** Files the API serves under /brand/ (mail images reference these by absolute URL). */
export const API_BRAND_FILES = [
  "leadfair-mail.png",
  "leadfair-mark-256.png",
  "leadfair-lockup.svg",
  "leadfair-mark.svg",
] as const;
