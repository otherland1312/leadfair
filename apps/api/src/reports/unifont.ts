// @relation(US-352, scope=file)
// The embedded fallback font of the report PDF. Text runs that
// WinAnsi cannot hold (Polish, Czech, Turkish, Romanian names ...) are set in LeadfairReportSans, a Latin subset of
// Liberation Sans (metric-compatible with Helvetica, fonts/README.md), embedded as a CIDFontType2 with Identity-H
// encoding (two bytes per glyph id) and a ToUnicode map. This module reads just what the PDF needs from the TrueType
// file: the Unicode cmap (format 4), the advance widths, the bounding box and the vertical metrics.
import { readFileSync } from "node:fs";

export interface UniFont {
  name: string;
  bytes: Buffer;
  /** code point -> glyph id (absent: not in the subset) */
  glyphOf: ReadonlyMap<number, number>;
  /** glyph id -> code point (the first one mapping to it), for ToUnicode and pdfTextRuns */
  unicodeOf: ReadonlyMap<number, number>;
  /** glyph id -> advance width in 1/1000 em */
  advance: (gid: number) => number;
  bbox: [number, number, number, number];
  ascent: number;
  descent: number;
  capHeight: number;
}

function parse(bytes: Buffer, name: string): UniFont {
  const tables = new Map<string, { off: number; len: number }>();
  const n = bytes.readUInt16BE(4);
  for (let i = 0; i < n; i++) {
    const r = 12 + i * 16;
    tables.set(bytes.toString("latin1", r, r + 4), { off: bytes.readUInt32BE(r + 8), len: bytes.readUInt32BE(r + 12) });
  }
  const t = (tag: string) => {
    const x = tables.get(tag);
    if (!x) throw new Error(`font ${name}: no ${tag} table`);
    return x.off;
  };
  const head = t("head");
  const upem = bytes.readUInt16BE(head + 18);
  const k = (v: number) => Math.round((v * 1000) / upem);
  const bbox: [number, number, number, number] = [
    k(bytes.readInt16BE(head + 36)),
    k(bytes.readInt16BE(head + 38)),
    k(bytes.readInt16BE(head + 40)),
    k(bytes.readInt16BE(head + 42)),
  ];
  const hhea = t("hhea");
  const ascent = k(bytes.readInt16BE(hhea + 4));
  const descent = k(bytes.readInt16BE(hhea + 6));
  const numHMetrics = bytes.readUInt16BE(hhea + 34);
  const hmtx = t("hmtx");
  const widths: number[] = [];
  for (let i = 0; i < numHMetrics; i++) widths.push(k(bytes.readUInt16BE(hmtx + i * 4)));
  const os2 = tables.get("OS/2");
  const capHeight = os2 && bytes.readUInt16BE(os2.off) >= 2 ? k(bytes.readInt16BE(os2.off + 88)) : ascent;

  // cmap: the Windows Unicode BMP subtable (3, 1), format 4
  const cmap = t("cmap");
  let sub = -1;
  for (let i = 0, m = bytes.readUInt16BE(cmap + 2); i < m; i++) {
    const r = cmap + 4 + i * 8;
    if (bytes.readUInt16BE(r) === 3 && bytes.readUInt16BE(r + 2) === 1) sub = cmap + bytes.readUInt32BE(r + 4);
  }
  if (sub < 0 || bytes.readUInt16BE(sub) !== 4) throw new Error(`font ${name}: no format-4 Unicode cmap`);
  const segX2 = bytes.readUInt16BE(sub + 6);
  const ends = sub + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const ranges = deltas + segX2;
  const glyphOf = new Map<number, number>();
  const unicodeOf = new Map<number, number>();
  for (let s = 0; s < segX2 / 2; s++) {
    const end = bytes.readUInt16BE(ends + s * 2);
    const start = bytes.readUInt16BE(starts + s * 2);
    const delta = bytes.readInt16BE(deltas + s * 2);
    const ro = bytes.readUInt16BE(ranges + s * 2);
    for (let c = start; c <= end && c !== 0xffff; c++) {
      let g: number;
      if (ro === 0) g = (c + delta) & 0xffff;
      else {
        g = bytes.readUInt16BE(ranges + s * 2 + ro + (c - start) * 2);
        if (g) g = (g + delta) & 0xffff;
      }
      if (!g) continue;
      glyphOf.set(c, g);
      if (!unicodeOf.has(g)) unicodeOf.set(g, c);
    }
  }
  return {
    name,
    bytes,
    glyphOf,
    unicodeOf,
    advance: (g) => widths[Math.min(g, widths.length - 1)] ?? 0,
    bbox,
    ascent,
    descent,
    capHeight,
  };
}

const cache: Partial<Record<"regular" | "bold", UniFont>> = {};
/** the fallback font (read and parsed once, on first use) */
export function uniFont(bold: boolean): UniFont {
  const key = bold ? "bold" : "regular";
  return (cache[key] ??= parse(
    readFileSync(new URL(`./fonts/LeadfairReportSans-${bold ? "Bold" : "Regular"}.ttf`, import.meta.url)),
    `LeadfairReportSans-${bold ? "Bold" : "Regular"}`,
  ));
}
