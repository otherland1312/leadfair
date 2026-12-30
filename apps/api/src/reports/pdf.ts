// @relation(US-352, scope=file)
// A small PDF 1.7 writer for the one-page management report: no headless browser and no
// third-party dependency in the API image. It knows exactly what the report needs: text in the standard fonts
// Helvetica / Helvetica-Bold (WinAnsi, so German umlauts, € and dashes work; nothing is embedded; runs outside WinAnsi
// use the embedded Latin subset font of unifont.ts), filled and
// stroked rectangles, lines, and RGB images with an alpha mask (the customer logo, PNG decoded by branding/png.ts).
// Coordinates are in points from the TOP-left corner (A4 = 595 x 842); the writer flips them for PDF.
// Content streams stay uncompressed (a page is a few KB), images are Flate-compressed.
import { deflateSync } from "node:zlib";
import { HELVETICA, HELVETICA_BOLD } from "./fonts.ts";
import { uniFont, type UniFont } from "./unifont.ts";

export const A4 = { width: 595.28, height: 841.89 } as const;
export type Rgb = readonly [number, number, number];

// ---------- WinAnsi (cp1252) encoding ----------
const CP1252_HIGH: Record<number, number> = {
  0x20ac: 0x80,
  0x201a: 0x82,
  0x0192: 0x83,
  0x201e: 0x84,
  0x2026: 0x85,
  0x2020: 0x86,
  0x2021: 0x87,
  0x02c6: 0x88,
  0x2030: 0x89,
  0x0160: 0x8a,
  0x2039: 0x8b,
  0x0152: 0x8c,
  0x017d: 0x8e,
  0x2018: 0x91,
  0x2019: 0x92,
  0x201c: 0x93,
  0x201d: 0x94,
  0x2022: 0x95,
  0x2013: 0x96,
  0x2014: 0x97,
  0x02dc: 0x98,
  0x2122: 0x99,
  0x0161: 0x9a,
  0x203a: 0x9b,
  0x0153: 0x9c,
  0x017e: 0x9e,
  0x0178: 0x9f,
};
/** look-alikes Intl and user text produce that WinAnsi lacks */
const FOLD: Record<number, number> = {
  0x202f: 0xa0,
  0x2009: 0x20,
  0x2007: 0x20,
  0x2002: 0x20,
  0x2003: 0x20,
  0x2212: 0x2d,
  0x2011: 0x2d,
  0x2010: 0x2d,
};

/** The WinAnsi bytes of a string; characters outside WinAnsi become "?" (control characters are dropped). */
export function winAnsi(s: string): Buffer {
  const out: number[] = [];
  for (const ch of s.normalize("NFC")) {
    let cp = ch.codePointAt(0)!;
    cp = FOLD[cp] ?? cp;
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp < 0xa0)) continue;
    if (cp < 0x80 || (cp >= 0xa0 && cp <= 0xff)) out.push(cp);
    else out.push(CP1252_HIGH[cp] ?? 0x3f);
  }
  return Buffer.from(out);
}

// ---------- text runs: WinAnsi (standard font) or the embedded fallback font ----------
/** no line of the report holds more; longer input is cut before any work (no cost proportional to input) */
const MAX_RUN = 2000;
const COMBINING = /\p{M}/u;

/** the WinAnsi byte of one code point (after folding), or null when WinAnsi lacks it; -1 for dropped control chars */
function winAnsiByte(cp: number): number | null {
  cp = FOLD[cp] ?? cp;
  if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp < 0xa0)) return -1;
  if (cp < 0x80 || (cp >= 0xa0 && cp <= 0xff)) return cp;
  return CP1252_HIGH[cp] ?? null;
}
/** the glyph of a code point in the fallback font: itself, else its base letter (NFD without marks), else 0 */
function uniGlyph(f: UniFont, ch: string): number {
  const cp = ch.codePointAt(0)!;
  const direct = f.glyphOf.get(FOLD[cp] ?? cp);
  if (direct) return direct;
  const base = [...ch.normalize("NFD")].filter((c) => !COMBINING.test(c)).join("");
  return base.length === 1 ? (f.glyphOf.get(base.codePointAt(0)!) ?? 0) : 0;
}

export interface Run {
  /** true: glyph ids of the fallback font (Identity-H), false: WinAnsi bytes */
  uni: boolean;
  /** one entry per printed character */
  codes: number[];
  /** advance width of each code in 1/1000 em */
  widths: number[];
}

/**
 * Encode a string for one text run. All WinAnsi: the standard font (nothing embedded). Otherwise, when the fallback
 * font can print at least one of the other characters, the whole run is set in it (glyphs outside the subset print
 * as their base letter or "?"); else WinAnsi with "?".
 */
export function encodeRun(s: string, bold = false): Run {
  const chars = [...s.normalize("NFC")].slice(0, MAX_RUN);
  const bytes = chars.map((ch) => winAnsiByte(ch.codePointAt(0)!));
  const helv = bold ? HELVETICA_BOLD : HELVETICA;
  if (bytes.some((b) => b === null)) {
    const f = uniFont(bold);
    if (chars.some((ch, i) => bytes[i] === null && uniGlyph(f, ch))) {
      const q = f.glyphOf.get(0x3f)!;
      const codes: number[] = [];
      for (let i = 0; i < chars.length; i++) if (bytes[i] !== -1) codes.push(uniGlyph(f, chars[i]!) || q);
      return { uni: true, codes, widths: codes.map((g) => f.advance(g)) };
    }
  }
  const codes = bytes.filter((b) => b !== -1).map((b) => (b === null ? 0x3f : b));
  return { uni: false, codes, widths: codes.map((b) => helv[b - 32] ?? 556) };
}

// ---------- measuring ----------
/** Width of a string in points. */
export function measure(s: string, size: number, bold = false): number {
  return (encodeRun(s, bold).widths.reduce((a, b) => a + b, 0) * size) / 1000;
}

/** The string, cut with "…" so that it fits into maxWidth points. Linear in the length (one pass over the widths). */
export function fit(s: string, size: number, maxWidth: number, bold = false): string {
  const chars = [...s.normalize("NFC")].slice(0, MAX_RUN);
  const run = encodeRun(chars.join(""), bold);
  const total = run.widths.reduce((a, b) => a + b, 0);
  if ((total * size) / 1000 <= maxWidth && chars.length < MAX_RUN) return s;
  const budget = (maxWidth * 1000) / size - (encodeRun("…", bold).widths[0] ?? 1000);
  // per-character widths in the run's font (dropped control characters have none)
  const f = run.uni ? uniFont(bold) : null;
  const helv = bold ? HELVETICA_BOLD : HELVETICA;
  let acc = 0;
  let cut = 0;
  for (; cut < chars.length; cut++) {
    const ch = chars[cut]!;
    const b = winAnsiByte(ch.codePointAt(0)!);
    if (b === -1) continue;
    const w = f ? f.advance(uniGlyph(f, ch) || f.glyphOf.get(0x3f)!) : (helv[(b ?? 0x3f) - 32] ?? 556);
    if (acc + w > budget) break;
    acc += w;
  }
  let out = chars.slice(0, cut).join("").trimEnd();
  // the cut text may switch to the standard font (Helvetica and the fallback share metrics): check, trim a little more
  while (out && measure(`${out}…`, size, bold) > maxWidth) out = [...out].slice(0, -1).join("").trimEnd();
  return out ? `${out}…` : "";
}

/** Greedy word wrap into lines of at most maxWidth points (long words are cut with fit()). */
export function wrap(s: string, size: number, maxWidth: number, bold = false): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const word of s
    .slice(0, 20 * MAX_RUN)
    .split(/\s+/)
    .filter(Boolean)) {
    const next = cur ? `${cur} ${word}` : word;
    if (measure(next, size, bold) <= maxWidth) cur = next;
    else {
      if (cur) lines.push(cur);
      cur = measure(word, size, bold) <= maxWidth ? word : fit(word, size, maxWidth, bold);
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

// ---------- page drawing ----------
const n = (v: number) => (Math.round(v * 100) / 100).toString();
const rgb = (c: Rgb) => c.map((x) => n(x)).join(" ");

export interface TextOpts {
  size?: number;
  bold?: boolean;
  color?: Rgb;
  align?: "left" | "right" | "center";
}

export class PdfPage {
  readonly ops: string[] = [];
  readonly images = new Set<string>();
  /** glyph ids of the fallback font used on this page (regular, bold) */
  readonly glyphs = { regular: new Set<number>(), bold: new Set<number>() };
  readonly height: number;
  constructor(height: number = A4.height) {
    this.height = height;
  }

  /** text with its baseline at y (from the top) */
  text(x: number, y: number, s: string, o: TextOpts = {}): number {
    const size = o.size ?? 10;
    const run = encodeRun(s, o.bold);
    const w = (run.widths.reduce((a, b) => a + b, 0) * size) / 1000;
    const left = o.align === "right" ? x - w : o.align === "center" ? x - w / 2 : x;
    const hex = run.codes.map((c) => c.toString(16).padStart(run.uni ? 4 : 2, "0")).join("");
    if (run.uni) for (const g of run.codes) this.glyphs[o.bold ? "bold" : "regular"].add(g);
    const font = run.uni ? (o.bold ? "F4" : "F3") : o.bold ? "F2" : "F1";
    if (hex)
      this.ops.push(
        `BT /${font} ${n(size)} Tf ${rgb(o.color ?? [0, 0, 0])} rg ${n(left)} ${n(this.height - y)} Td <${hex}> Tj ET`,
      );
    return w;
  }

  rect(x: number, y: number, w: number, h: number, o: { fill?: Rgb; stroke?: Rgb; lineWidth?: number } = {}) {
    const parts = [`${n(x)} ${n(this.height - y - h)} ${n(w)} ${n(h)} re`];
    if (o.fill) parts.unshift(`${rgb(o.fill)} rg`);
    if (o.stroke) parts.unshift(`${rgb(o.stroke)} RG ${n(o.lineWidth ?? 0.5)} w`);
    parts.push(o.fill && o.stroke ? "B" : o.fill ? "f" : "S");
    this.ops.push(`q ${parts.join(" ")} Q`);
  }

  line(x1: number, y1: number, x2: number, y2: number, o: { color?: Rgb; width?: number } = {}) {
    this.ops.push(
      `q ${rgb(o.color ?? [0, 0, 0])} RG ${n(o.width ?? 0.5)} w ${n(x1)} ${n(this.height - y1)} m ${n(x2)} ${n(this.height - y2)} l S Q`,
    );
  }

  /** draw a registered image (PdfImage name) into the box with its top-left corner at (x, y) */
  image(name: string, x: number, y: number, w: number, h: number) {
    this.images.add(name);
    this.ops.push(`q ${n(w)} 0 0 ${n(h)} ${n(x)} ${n(this.height - y - h)} cm /${name} Do Q`);
  }
}

export interface PdfImage {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel */
  rgba: Uint8Array;
}

export interface PdfDoc {
  pages: PdfPage[];
  images?: Record<string, PdfImage>;
  title: string;
  lang: string;
  /** fixed for reproducible output in tests */
  createdAt?: Date;
}

/** UTF-16BE hex string with BOM (document info: any Unicode title) */
const utf16 = (s: string) => {
  const b = Buffer.alloc(2 + s.length * 2);
  b.writeUInt16BE(0xfeff, 0);
  for (let i = 0; i < s.length; i++) b.writeUInt16BE(s.charCodeAt(i), 2 + i * 2);
  return `<${b.toString("hex")}>`;
};
const pdfDate = (d: Date) => `D:${d.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;

/** Serialise the document (objects, xref table, trailer). */
export function buildPdf(doc: PdfDoc): Buffer {
  const objs: Buffer[] = [];
  const add = (body: string | Buffer) => {
    objs.push(typeof body === "string" ? Buffer.from(body, "latin1") : body);
    return objs.length;
  };
  const stream = (dict: string, data: Buffer) =>
    Buffer.concat([
      Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, "latin1"),
      data,
      Buffer.from("\nendstream", "latin1"),
    ]);

  const catalog = add(""); // filled below
  const pagesObj = add("");
  const f1 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const f2 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  // the fallback font: embedded only when a page used it
  const uniRefs: Record<"F3" | "F4", number | null> = { F3: null, F4: null };
  for (const [key, bold] of [
    ["F3", false],
    ["F4", true],
  ] as const) {
    const used = new Set<number>();
    for (const p of doc.pages) for (const g of p.glyphs[bold ? "bold" : "regular"]) used.add(g);
    if (!used.size) continue;
    const f = uniFont(bold);
    const base = `LCREPA+${f.name}`;
    const file = add(stream(`/Length1 ${f.bytes.length} /Filter /FlateDecode`, deflateSync(f.bytes)));
    const desc = add(
      `<< /Type /FontDescriptor /FontName /${base} /Flags 32 /FontBBox [${f.bbox.join(" ")}] /ItalicAngle 0 /Ascent ${f.ascent} /Descent ${f.descent} /CapHeight ${f.capHeight} /StemV ${bold ? 140 : 80} /FontFile2 ${file} 0 R >>`,
    );
    const gids = [...used].sort((a, b) => a - b);
    const cid = add(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${base} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${desc} 0 R /DW 1000 /W [${gids.map((g) => `${g} [${f.advance(g)}]`).join(" ")}] /CIDToGIDMap /Identity >>`,
    );
    const hex4 = (v: number) => v.toString(16).padStart(4, "0");
    const utf16hex = (cp: number) => Buffer.from(String.fromCodePoint(cp), "utf16le").swap16().toString("hex");
    const bf: string[] = [];
    for (let i = 0; i < gids.length; i += 100) {
      const chunk = gids.slice(i, i + 100).filter((g) => f.unicodeOf.has(g));
      if (chunk.length)
        bf.push(
          `${chunk.length} beginbfchar\n${chunk.map((g) => `<${hex4(g)}> <${utf16hex(f.unicodeOf.get(g)!)}>`).join("\n")}\nendbfchar`,
        );
    }
    const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n${bf.join("\n")}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`;
    const tu = add(stream("", Buffer.from(cmap, "latin1")));
    uniRefs[key] = add(
      `<< /Type /Font /Subtype /Type0 /BaseFont /${base} /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${tu} 0 R >>`,
    );
  }
  const uniRes = (["F3", "F4"] as const)
    .filter((k) => uniRefs[k])
    .map((k) => ` /${k} ${uniRefs[k]} 0 R`)
    .join("");
  const imageRefs: Record<string, number> = {};
  for (const [name, img] of Object.entries(doc.images ?? {})) {
    const px = img.width * img.height;
    const rgbBuf = Buffer.alloc(px * 3);
    const alpha = Buffer.alloc(px);
    let opaque = true;
    for (let i = 0; i < px; i++) {
      rgbBuf[i * 3] = img.rgba[i * 4]!;
      rgbBuf[i * 3 + 1] = img.rgba[i * 4 + 1]!;
      rgbBuf[i * 3 + 2] = img.rgba[i * 4 + 2]!;
      alpha[i] = img.rgba[i * 4 + 3]!;
      if (alpha[i] !== 255) opaque = false;
    }
    const smask = opaque
      ? null
      : add(
          stream(
            `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`,
            deflateSync(alpha),
          ),
        );
    imageRefs[name] = add(
      stream(
        `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode${smask ? ` /SMask ${smask} 0 R` : ""}`,
        deflateSync(rgbBuf),
      ),
    );
  }
  const pageRefs: number[] = [];
  for (const p of doc.pages) {
    const content = add(stream("", Buffer.from(p.ops.join("\n"), "latin1")));
    const xo = [...p.images]
      .filter((k) => imageRefs[k])
      .map((k) => `/${k} ${imageRefs[k]} 0 R`)
      .join(" ");
    pageRefs.push(
      add(
        `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${n(A4.width)} ${n(p.height)}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R${uniRes} >>${xo ? ` /XObject << ${xo} >>` : ""} >> /Contents ${content} 0 R >>`,
      ),
    );
  }
  objs[pagesObj - 1] = Buffer.from(
    `<< /Type /Pages /Kids [${pageRefs.map((r) => `${r} 0 R`).join(" ")}] /Count ${pageRefs.length} >>`,
    "latin1",
  );
  objs[catalog - 1] = Buffer.from(
    `<< /Type /Catalog /Pages ${pagesObj} 0 R /Lang (${doc.lang.replace(/[^A-Za-z-]/g, "")}) >>`,
    "latin1",
  );
  const created = pdfDate(doc.createdAt ?? new Date());
  const info = add(`<< /Title ${utf16(doc.title)} /Producer (leadfair) /CreationDate (${created}) >>`);

  const chunks: Buffer[] = [Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  let offset = chunks[0]!.length;
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(offset);
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, "latin1"), body, Buffer.from("\nendobj\n", "latin1")]);
    chunks.push(b);
    offset += b.length;
  });
  const xref = [
    `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`,
    ...offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`),
  ].join("");
  chunks.push(
    Buffer.from(
      `${xref}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${offset}\n%%EOF\n`,
      "latin1",
    ),
  );
  return Buffer.concat(chunks);
}

/** The text a PDF made by buildPdf shows, in drawing order (one entry per text run). For tests and checks. */
export function pdfTextRuns(pdf: Buffer): string[] {
  const s = pdf.toString("latin1");
  const dec = new TextDecoder("windows-1252");
  return [...s.matchAll(/BT \/(F\d) [^\n]*?<([0-9a-f]*)> Tj ET/g)].map((m) => {
    if (m[1] === "F1" || m[1] === "F2") return dec.decode(Buffer.from(m[2]!, "hex"));
    const f = uniFont(m[1] === "F4");
    return (m[2]!.match(/.{4}/g) ?? [])
      .map((h) => String.fromCodePoint(f.unicodeOf.get(parseInt(h, 16)) ?? 0x3f))
      .join("");
  });
}
