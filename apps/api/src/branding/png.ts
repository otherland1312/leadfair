// @relation(US-124, scope=file)
// PNG handling for customer logos: decode (no dependency; non-interlaced, all colour types and bit
// depths), trim to the bounding box of the visible pixels, re-encode (8-bit RGBA, metadata dropped), and measure how
// legible the logo is on a background colour. Bounded on purpose: dimension and pixel caps before inflating, and
// the inflate output capped at the exact expected size (no decompression bomb).
import { crc32, deflateSync, inflateSync } from "node:zlib";

export const PNG_MAX_SIDE = 4096;
export const PNG_MAX_PIXELS = 8_000_000;
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface Image {
  width: number;
  height: number;
  /** 8-bit RGBA, row-major */
  rgba: Uint8Array;
}

export class PngError extends Error {}

export const isPng = (b: Uint8Array) => b.length > 8 && Buffer.from(b.subarray(0, 8)).equals(SIG);

/** Width and height from IHDR without decoding. */
export function pngSize(b: Uint8Array): { width: number; height: number } | null {
  if (!isPng(b) || b.length < 24) return null;
  const v = Buffer.from(b);
  if (v.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: v.readUInt32BE(16), height: v.readUInt32BE(20) };
}

export function decodePng(input: Uint8Array): Image {
  const b = Buffer.from(input);
  if (!isPng(b)) throw new PngError("not a PNG file");
  let off = 8;
  let w = 0,
    h = 0,
    depth = 0,
    ctype = 0,
    interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  let seenEnd = false;
  while (off + 8 <= b.length) {
    const len = b.readUInt32BE(off);
    const type = b.toString("latin1", off + 4, off + 8);
    if (off + 12 + len > b.length) throw new PngError("truncated PNG");
    const data = b.subarray(off + 8, off + 8 + len);
    if (crc32(b.subarray(off + 4, off + 8 + len)) !== b.readUInt32BE(off + 8 + len))
      throw new PngError("damaged PNG (checksum)");
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      depth = data[8]!;
      ctype = data[9]!;
      interlace = data[12]!;
    } else if (type === "PLTE") palette = Buffer.from(data);
    else if (type === "tRNS") trns = Buffer.from(data);
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") {
      seenEnd = true;
      break;
    }
    off += 12 + len;
  }
  if (!seenEnd || !w || !h) throw new PngError("incomplete PNG");
  if (w > PNG_MAX_SIDE || h > PNG_MAX_SIDE || w * h > PNG_MAX_PIXELS)
    throw new PngError(`the image is too large (at most ${PNG_MAX_SIDE} px per side)`);
  if (interlace) throw new PngError("interlaced PNGs are not supported: save it without interlacing");
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[ctype];
  if (
    !channels ||
    ![1, 2, 4, 8, 16].includes(depth) ||
    (ctype !== 0 && ctype !== 3 && depth < 8) ||
    (ctype === 3 && depth > 8)
  )
    throw new PngError("unsupported PNG format");
  if (ctype === 3 && !palette) throw new PngError("PNG palette missing");
  const bpp = Math.max(1, (channels * depth) >> 3);
  const stride = Math.ceil((w * channels * depth) / 8);
  const expected = (stride + 1) * h;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  } catch {
    throw new PngError("damaged PNG data");
  }
  if (raw.length !== expected) throw new PngError("damaged PNG data");
  // unfilter in place
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[dst + x - bpp]! : 0;
      const up = y ? px[dst - stride + x]! : 0;
      const c = y && x >= bpp ? px[dst - stride + x - bpp]! : 0;
      const v = raw[src + x]!;
      let o: number;
      switch (f) {
        case 0:
          o = v;
          break;
        case 1:
          o = v + a;
          break;
        case 2:
          o = v + up;
          break;
        case 3:
          o = v + ((a + up) >> 1);
          break;
        case 4: {
          const p = a + up - c;
          const pa = Math.abs(p - a),
            pb = Math.abs(p - up),
            pc = Math.abs(p - c);
          o = v + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c);
          break;
        }
        default:
          throw new PngError("damaged PNG data (filter)");
      }
      px[dst + x] = o & 0xff;
    }
  }
  const rgba = new Uint8Array(w * h * 4);
  const sample = (row: number, i: number): number => {
    // i-th sample of the row, scaled to 8 bit
    if (depth === 8) return px[row * stride + i]!;
    if (depth === 16) return px[row * stride + i * 2]!;
    const per = 8 / depth;
    const byte = px[row * stride + Math.floor(i / per)]!;
    const shift = 8 - depth * ((i % per) + 1);
    return (byte >> shift) & ((1 << depth) - 1);
  };
  const raw16 = (row: number, i: number) => px.readUInt16BE(row * stride + i * 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (ctype === 3) {
        const idx = sample(y, x);
        rgba[o] = palette![idx * 3] ?? 0;
        rgba[o + 1] = palette![idx * 3 + 1] ?? 0;
        rgba[o + 2] = palette![idx * 3 + 2] ?? 0;
        rgba[o + 3] = trns && idx < trns.length ? trns[idx]! : 255;
      } else if (ctype === 0) {
        const s = sample(y, x);
        const g = depth < 8 ? Math.round((s * 255) / ((1 << depth) - 1)) : s;
        rgba[o] = rgba[o + 1] = rgba[o + 2] = g;
        const key = trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
        const rawv = depth === 16 ? raw16(y, x) : s;
        rgba[o + 3] = rawv === key ? 0 : 255;
      } else if (ctype === 4) {
        rgba[o] = rgba[o + 1] = rgba[o + 2] = sample(y, x * 2);
        rgba[o + 3] = sample(y, x * 2 + 1);
      } else if (ctype === 2) {
        rgba[o] = sample(y, x * 3);
        rgba[o + 1] = sample(y, x * 3 + 1);
        rgba[o + 2] = sample(y, x * 3 + 2);
        let a = 255;
        if (trns && trns.length >= 6) {
          const k = [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)];
          const v =
            depth === 16
              ? [raw16(y, x * 3), raw16(y, x * 3 + 1), raw16(y, x * 3 + 2)]
              : [rgba[o]!, rgba[o + 1]!, rgba[o + 2]!];
          if (v[0] === k[0] && v[1] === k[1] && v[2] === k[2]) a = 0;
        }
        rgba[o + 3] = a;
      } else {
        rgba[o] = sample(y, x * 4);
        rgba[o + 1] = sample(y, x * 4 + 1);
        rgba[o + 2] = sample(y, x * 4 + 2);
        rgba[o + 3] = sample(y, x * 4 + 3);
      }
    }
  }
  return { width: w, height: h, rgba };
}

export function encodePng(img: Image): Buffer {
  const { width: w, height: h, rgba } = img;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    SIG,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Does the image have any (partly) transparent pixel? */
export const hasAlpha = (img: Image) => {
  for (let i = 3; i < img.rgba.length; i += 4) if (img.rgba[i]! < 250) return true;
  return false;
};

/**
 * The bounding box of the visible content: pixels with alpha > 8; for a fully opaque image, pixels that differ from
 * the top-left corner colour (the logo's own background). null when nothing is visible.
 */
export function contentBox(img: Image): { x: number; y: number; w: number; h: number } | null {
  const { width: w, height: h, rgba } = img;
  const alpha = hasAlpha(img);
  const [r0, g0, b0] = [rgba[0]!, rgba[1]!, rgba[2]!];
  let x0 = w,
    y0 = h,
    x1 = -1,
    y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const vis = alpha
        ? rgba[o + 3]! > 8
        : Math.abs(rgba[o]! - r0) + Math.abs(rgba[o + 1]! - g0) + Math.abs(rgba[o + 2]! - b0) > 24;
      if (!vis) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  // an opaque image of one colour is all content (a solid mark)
  if (x1 < 0 && !alpha && w && h) return { x: 0, y: 0, w, h };
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

export function crop(img: Image, b: { x: number; y: number; w: number; h: number }): Image {
  const out = new Uint8Array(b.w * b.h * 4);
  for (let y = 0; y < b.h; y++)
    out.set(img.rgba.subarray(((b.y + y) * img.width + b.x) * 4, ((b.y + y) * img.width + b.x + b.w) * 4), y * b.w * 4);
  return { width: b.w, height: b.h, rgba: out };
}

/** Trim to the content box. Opaque logos keep a small margin of their own background (a plate). */
export function trim(img: Image): Image | null {
  const box = contentBox(img);
  if (!box) return null;
  if (!hasAlpha(img)) {
    const m = Math.round(Math.min(box.w, box.h) * 0.08);
    const x = Math.max(0, box.x - m),
      y = Math.max(0, box.y - m);
    return crop(img, {
      x,
      y,
      w: Math.min(img.width, box.x + box.w + m) - x,
      h: Math.min(img.height, box.y + box.h + m) - y,
    });
  }
  return crop(img, box);
}

const lin = (c: number) => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const lum = (r: number, g: number, b: number) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);

/**
 * Share of the logo's visible pixels that reach `min` contrast (WCAG 1.4.11 graphics: 3:1) against `bgHex`,
 * semi-transparent pixels composited over it. An opaque logo carries its own background (a plate): its content is
 * measured against its corner colour, whatever the page behind it.
 */
export function legibleShare(img: Image, bgHex: string, min = 3): number {
  const h = bgHex.replace("#", "");
  let [br, bg, bb] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
  const alpha = hasAlpha(img);
  if (!alpha) [br, bg, bb] = [img.rgba[0]!, img.rgba[1]!, img.rgba[2]!];
  const lb = lum(br, bg, bb);
  let seen = 0,
    ok = 0;
  for (let i = 0; i < img.rgba.length; i += 4) {
    const a = img.rgba[i + 3]! / 255;
    if (
      alpha
        ? a < 0.5
        : Math.abs(img.rgba[i]! - br) + Math.abs(img.rgba[i + 1]! - bg) + Math.abs(img.rgba[i + 2]! - bb) <= 24
    )
      continue;
    seen++;
    const r = img.rgba[i]! * a + br * (1 - a),
      g = img.rgba[i + 1]! * a + bg * (1 - a),
      b = img.rgba[i + 2]! * a + bb * (1 - a);
    const l = lum(r, g, b);
    if ((Math.max(l, lb) + 0.05) / (Math.min(l, lb) + 0.05) >= min) ok++;
  }
  if (!seen && !alpha) {
    // one opaque colour (a solid mark, or content that fills the trimmed box): the plate itself against the page
    const [pr, pg, pb] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
    const lp = lum(pr, pg, pb);
    return (Math.max(lp, lb) + 0.05) / (Math.min(lp, lb) + 0.05) >= min ? 1 : 0;
  }
  return seen ? ok / seen : 0;
}
