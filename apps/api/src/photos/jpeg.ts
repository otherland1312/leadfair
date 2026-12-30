// @relation(US-125, scope=file)
// Baseline JPEG encoder for member photos: 8-bit YCbCr 4:4:4, the Annex K quantisation tables scaled
// by a quality factor, the Annex K Huffman tables. No dependency. It writes only SOI, a JFIF APP0, DQT, SOF0, DHT,
// SOS and EOI: whatever metadata the source image carried (EXIF, GPS, XMP, ICC, comments) cannot reach the output,
// because the encoder only ever sees pixels.
import type { Image } from "../branding/png.ts";

/** ZIGZAG[k] = the natural (row-major) index of the k-th coefficient in zig-zag order */
export const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47,
  55, 62, 63,
];

// Annex K.1 / K.2, natural order
const LUM_Q = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51,
  87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
];
const CHR_Q = [
  17,
  18,
  24,
  47,
  99,
  99,
  99,
  99,
  18,
  21,
  26,
  66,
  99,
  99,
  99,
  99,
  24,
  26,
  56,
  99,
  99,
  99,
  99,
  99,
  47,
  66,
  99,
  99,
  99,
  99,
  99,
  99,
  ...new Array<number>(32).fill(99),
];

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
// Annex K.3: code-length counts (lengths 1..16) and symbols
export const DC_LUM = { bits: [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], vals: range(0, 11) };
export const DC_CHR = { bits: [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], vals: range(0, 11) };
export const AC_LUM = {
  bits: [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d],
  vals: [
    0x01,
    0x02,
    0x03,
    0x00,
    0x04,
    0x11,
    0x05,
    0x12,
    0x21,
    0x31,
    0x41,
    0x06,
    0x13,
    0x51,
    0x61,
    0x07,
    0x22,
    0x71,
    0x14,
    0x32,
    0x81,
    0x91,
    0xa1,
    0x08,
    0x23,
    0x42,
    0xb1,
    0xc1,
    0x15,
    0x52,
    0xd1,
    0xf0,
    0x24,
    0x33,
    0x62,
    0x72,
    0x82,
    0x09,
    0x0a,
    0x16,
    0x17,
    0x18,
    0x19,
    0x1a,
    0x25,
    0x26,
    0x27,
    0x28,
    0x29,
    0x2a,
    0x34,
    0x35,
    0x36,
    0x37,
    0x38,
    0x39,
    0x3a,
    ...range(0x43, 0x4a),
    ...range(0x53, 0x5a),
    ...range(0x63, 0x6a),
    ...range(0x73, 0x7a),
    ...range(0x83, 0x8a),
    ...range(0x92, 0x9a),
    ...range(0xa2, 0xaa),
    ...range(0xb2, 0xba),
    ...range(0xc2, 0xca),
    ...range(0xd2, 0xda),
    ...range(0xe1, 0xea),
    ...range(0xf1, 0xfa),
  ],
};
export const AC_CHR = {
  bits: [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77],
  vals: [
    0x00,
    0x01,
    0x02,
    0x03,
    0x11,
    0x04,
    0x05,
    0x21,
    0x31,
    0x06,
    0x12,
    0x41,
    0x51,
    0x07,
    0x61,
    0x71,
    0x13,
    0x22,
    0x32,
    0x81,
    0x08,
    0x14,
    0x42,
    0x91,
    0xa1,
    0xb1,
    0xc1,
    0x09,
    0x23,
    0x33,
    0x52,
    0xf0,
    0x15,
    0x62,
    0x72,
    0xd1,
    0x0a,
    0x16,
    0x24,
    0x34,
    0xe1,
    0x25,
    0xf1,
    0x17,
    0x18,
    0x19,
    0x1a,
    0x26,
    0x27,
    0x28,
    0x29,
    0x2a,
    0x35,
    0x36,
    0x37,
    0x38,
    0x39,
    0x3a,
    ...range(0x43, 0x4a),
    ...range(0x53, 0x5a),
    ...range(0x63, 0x6a),
    ...range(0x73, 0x7a),
    ...range(0x82, 0x8a),
    ...range(0x92, 0x9a),
    ...range(0xa2, 0xaa),
    ...range(0xb2, 0xba),
    ...range(0xc2, 0xca),
    ...range(0xd2, 0xda),
    ...range(0xe2, 0xea),
    ...range(0xf2, 0xfa),
  ],
};

interface Table {
  bits: number[];
  vals: number[];
}
/** canonical Huffman codes: symbol -> [code, length] */
export function huffCodes(t: Table): Map<number, [number, number]> {
  const out = new Map<number, [number, number]>();
  let code = 0,
    k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < t.bits[len - 1]!; i++) out.set(t.vals[k++]!, [code++, len]);
    code <<= 1;
  }
  return out;
}

/** IJG quality scaling of a base table, returned in zig-zag order (as DQT stores it) */
function scaled(base: number[], quality: number): number[] {
  const q = Math.min(100, Math.max(1, Math.round(quality)));
  const s = q < 50 ? 5000 / q : 200 - 2 * q;
  return ZIGZAG.map((n) => Math.min(255, Math.max(1, Math.floor((base[n]! * s + 50) / 100))));
}

// DCT basis: C[u][x] = c(u)/2 * cos((2x+1)u pi / 16)
const COS = Array.from({ length: 8 }, (_, u) =>
  Array.from({ length: 8 }, (_, x) => (u === 0 ? Math.SQRT1_2 : 1) * 0.5 * Math.cos(((2 * x + 1) * u * Math.PI) / 16)),
);

function fdct(block: Float64Array, out: Float64Array) {
  const tmp = new Float64Array(64);
  for (let y = 0; y < 8; y++)
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let x = 0; x < 8; x++) s += COS[u]![x]! * block[y * 8 + x]!;
      tmp[y * 8 + u] = s;
    }
  for (let u = 0; u < 8; u++)
    for (let v = 0; v < 8; v++) {
      let s = 0;
      for (let y = 0; y < 8; y++) s += COS[v]![y]! * tmp[y * 8 + u]!;
      out[v * 8 + u] = s;
    }
}

class BitWriter {
  private bytes: number[] = [];
  private acc = 0;
  private n = 0;
  put(code: number, len: number) {
    for (let i = len - 1; i >= 0; i--) {
      this.acc = (this.acc << 1) | ((code >> i) & 1);
      if (++this.n === 8) {
        this.bytes.push(this.acc);
        if (this.acc === 0xff) this.bytes.push(0); // byte stuffing
        this.acc = 0;
        this.n = 0;
      }
    }
  }
  /** pad the last byte with 1-bits */
  done(): number[] {
    if (this.n) this.put((1 << (8 - this.n)) - 1, 8 - this.n);
    return this.bytes;
  }
}

const sizeOf = (v: number) => (v === 0 ? 0 : 32 - Math.clz32(Math.abs(v)));
const bitsOf = (v: number, s: number) => (v >= 0 ? v : v + (1 << s) - 1);

/** Encode an RGBA image (alpha ignored: flatten first) as a baseline JPEG. */
export function encodeJpeg(img: Image, quality = 82): Buffer {
  const { width: w, height: h, rgba } = img;
  if (w < 1 || h < 1 || w > 65535 || h > 65535) throw new Error("bad image size");
  const qt = [scaled(LUM_Q, quality), scaled(CHR_Q, quality)];
  const qn = qt.map((z) => {
    const n = new Array<number>(64);
    ZIGZAG.forEach((nat, k) => (n[nat] = z[k]!));
    return n;
  });
  const dc = [huffCodes(DC_LUM), huffCodes(DC_CHR)];
  const ac = [huffCodes(AC_LUM), huffCodes(AC_CHR)];
  const bw = new BitWriter();
  const pred = [0, 0, 0];
  const block = new Float64Array(64);
  const coef = new Float64Array(64);
  const emit = (t: Map<number, [number, number]>, sym: number) => {
    const c = t.get(sym);
    if (!c) throw new Error(`no Huffman code for symbol ${sym}`);
    bw.put(c[0], c[1]);
  };
  for (let by = 0; by < h; by += 8)
    for (let bx = 0; bx < w; bx += 8)
      for (let comp = 0; comp < 3; comp++) {
        for (let y = 0; y < 8; y++)
          for (let x = 0; x < 8; x++) {
            // edge blocks repeat the last row / column
            const o = (Math.min(h - 1, by + y) * w + Math.min(w - 1, bx + x)) * 4;
            const r = rgba[o]!,
              g = rgba[o + 1]!,
              b = rgba[o + 2]!;
            const v =
              comp === 0
                ? 0.299 * r + 0.587 * g + 0.114 * b
                : comp === 1
                  ? -0.168736 * r - 0.331264 * g + 0.5 * b + 128
                  : 0.5 * r - 0.418688 * g - 0.081312 * b + 128;
            block[y * 8 + x] = v - 128;
          }
        fdct(block, coef);
        const t = comp === 0 ? 0 : 1;
        const q = ZIGZAG.map((nat) => Math.round(coef[nat]! / qn[t]![nat]!));
        const diff = q[0]! - pred[comp]!;
        pred[comp] = q[0]!;
        const ds = sizeOf(diff);
        emit(dc[t]!, ds);
        if (ds) bw.put(bitsOf(diff, ds), ds);
        let run = 0;
        for (let k = 1; k < 64; k++) {
          const v = q[k]!;
          if (v === 0) {
            run++;
            continue;
          }
          while (run > 15) {
            emit(ac[t]!, 0xf0);
            run -= 16;
          }
          const s = sizeOf(v);
          emit(ac[t]!, (run << 4) | s);
          bw.put(bitsOf(v, s), s);
          run = 0;
        }
        if (run) emit(ac[t]!, 0x00);
      }
  const scan = bw.done();
  const seg = (marker: number, data: number[]) => [
    0xff,
    marker,
    ((data.length + 2) >> 8) & 0xff,
    (data.length + 2) & 0xff,
    ...data,
  ];
  const dht = (cls: number, id: number, tb: Table) => [(cls << 4) | id, ...tb.bits, ...tb.vals];
  const head = [
    0xff,
    0xd8,
    ...seg(0xe0, [0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...seg(0xdb, [0x00, ...qt[0]!, 0x01, ...qt[1]!]),
    ...seg(0xc0, [8, (h >> 8) & 0xff, h & 0xff, (w >> 8) & 0xff, w & 0xff, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]),
    ...seg(0xc4, [...dht(0, 0, DC_LUM), ...dht(1, 0, AC_LUM), ...dht(0, 1, DC_CHR), ...dht(1, 1, AC_CHR)]),
    ...seg(0xda, [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]),
  ];
  return Buffer.concat([Buffer.from(head), Buffer.from(scan), Buffer.from([0xff, 0xd9])]);
}

/** The segment markers of a JPEG up to SOS (tests: nothing but the encoder's own segments). */
export function jpegMarkers(b: Uint8Array): { marker: number; length: number }[] {
  const out: { marker: number; length: number }[] = [];
  let off = 2;
  while (off + 4 <= b.length && b[off] === 0xff) {
    const marker = b[off + 1]!;
    const length = (b[off + 2]! << 8) | b[off + 3]!;
    out.push({ marker, length });
    if (marker === 0xda) break;
    off += 2 + length;
  }
  return out;
}
