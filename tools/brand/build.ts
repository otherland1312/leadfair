// Brand build: logo geometry (packages/design-tokens/src/brand.ts) + brand colours (tokens.json brand.*) ->
// the SVG sources in packages/design-tokens/brand/, the console's SVG favicon, and every raster in
// tools/brand/assets.ts (app icon, adaptive layers, splash, notification icon, favicons, mail logo).
// Rasters: rsvg-convert (librsvg, offline); iOS / apple-touch icons are flattened to opaque RGB with ImageMagick.
//   node tools/brand/build.ts          write everything
//   node tools/brand/build.ts --check  write nothing; exit 1 if an SVG is stale or a raster is missing / wrong size
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BRACKETS,
  BRACKET_STROKE,
  CARD_ACCENT,
  CARD_INK,
  CARD_TRANSFORM,
  MARK_SIZE,
  logoSvg,
} from "../../packages/design-tokens/src/brand.ts";
import { tokens } from "../../packages/design-tokens/dist/tokens.ts";
import { COLOR, MONO, RASTERS, SVGS, type Raster } from "./assets.ts";
import { pngSize } from "./png.ts";

const ROOT = join(import.meta.dirname, "../..");
const check = process.argv.includes("--check");
const pad = (fill: number) => (MARK_SIZE / fill - MARK_SIZE) / 2;

/** SVG favicon: brand colours on light tabs, single colour white on dark tabs (prefers-color-scheme). */
export function faviconSvg(): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${MARK_SIZE} ${MARK_SIZE}">` +
    `<style>.i{fill:${COLOR.ink}}.s{stroke:${COLOR.ink}}.a{fill:${COLOR.accent}}@media (prefers-color-scheme:dark){.i,.a{fill:${MONO.ink}}.s{stroke:${MONO.ink}}}</style>` +
    `<path class="s" d="${BRACKETS}" fill="none" stroke-width="${BRACKET_STROKE}" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<g transform="${CARD_TRANSFORM}"><path class="i" d="${CARD_INK}"/><path class="a" d="${CARD_ACCENT}"/></g></svg>\n`
  );
}

const svgSources: [string, string][] = [
  ...Object.entries(SVGS).map(([file, s]): [string, string] => {
    const fill = "fill" in s ? s.fill : 1;
    const background = "background" in s ? s.background : undefined;
    return [file, logoSvg(s.kind, s.colors, { pad: pad(fill), ...(background ? { background } : {}) }) + "\n"];
  }),
  ["apps/console/public/favicon.svg", faviconSvg()],
];

function render(r: Raster, tmp: string) {
  const svg = logoSvg(r.kind, r.colors, { pad: pad(r.fill), ...(r.background ? { background: r.background } : {}) });
  const src = join(tmp, "in.svg");
  writeFileSync(src, svg);
  const out = join(ROOT, r.file);
  mkdirSync(dirname(out), { recursive: true });
  execFileSync("rsvg-convert", ["-w", String(r.w), "-h", String(r.h), "-o", out, src]);
  // iOS rejects icons with an alpha channel: flatten opaque rasters to RGB, strip metadata (stable bytes)
  if (r.background)
    execFileSync("magick", [
      out,
      "-background",
      r.background,
      "-alpha",
      "remove",
      "-alpha",
      "off",
      "-strip",
      `PNG24:${out}`,
    ]);
  else execFileSync("magick", [out, "-strip", `PNG32:${out}`]);
}

const problems: string[] = [];
for (const [file, content] of svgSources) {
  const abs = join(ROOT, file);
  if (check) {
    if (!existsSync(abs) || readFileSync(abs, "utf8") !== content)
      problems.push(`${file}: stale (run node tools/brand/build.ts)`);
  } else {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}
if (!check) {
  const tmp = mkdtempSync(join(tmpdir(), "leadfair-brand-"));
  try {
    for (const r of RASTERS) render(r, tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
for (const r of RASTERS) {
  const abs = join(ROOT, r.file);
  if (!existsSync(abs)) problems.push(`${r.file}: missing`);
  else {
    const s = pngSize(readFileSync(abs));
    if (s.w !== r.w || s.h !== r.h) problems.push(`${r.file}: ${s.w}x${s.h}, want ${r.w}x${r.h}`);
  }
}
if (problems.length) {
  console.error(`brand: ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(
  `brand: ${svgSources.length} SVGs and ${RASTERS.length} rasters ${check ? "up to date" : "written"} (ink ${tokens.brand.ink}, accent ${tokens.brand.accent})`,
);
