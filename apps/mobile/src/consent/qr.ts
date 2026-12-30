// @relation(US-233, scope=file)
// Minimal QR code encoder (ISO/IEC 18004) for the privacy-notice QR on the staff consent step (
// AC1). Byte mode, error correction level M, versions 1-10 (up to 213 bytes: any privacy URL), all eight
// masks with the standard penalty rules. Pure TS, no dependency (the app has no QR library).
// Verified module-by-module against the `qrcode` npm package in
// qr.test.ts. Follows the structure of Nayuki's reference implementation (MIT).

/** EC level M: [total codewords, ec codewords per block, blocks in group 1, data cw g1, blocks g2, data cw g2] */
const M_BLOCKS: readonly (readonly [number, number, number, number, number, number])[] = [
  [26, 10, 1, 16, 0, 0],
  [44, 16, 1, 28, 0, 0],
  [70, 26, 1, 44, 0, 0],
  [100, 18, 2, 32, 0, 0],
  [134, 24, 2, 43, 0, 0],
  [172, 16, 4, 27, 0, 0],
  [196, 18, 4, 31, 0, 0],
  [242, 22, 2, 38, 2, 39],
  [292, 22, 3, 36, 2, 37],
  [346, 26, 4, 43, 1, 44],
];
const ALIGN: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];
const EC_M_BITS = 0; // format bits of level M

export const QR_MAX_BYTES = 213;

const dataCapacity = (v: number) => {
  const b = M_BLOCKS[v - 1]!;
  return b[2] * b[3] + b[4] * b[5];
};

function utf8(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else {
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
  }
  return out;
}

// ---- Reed-Solomon over GF(256), polynomial 0x11D ----
function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}
function rsDivisor(degree: number): number[] {
  const r = new Array<number>(degree).fill(0);
  r[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < r.length; j++) {
      r[j] = gfMul(r[j]!, root);
      if (j + 1 < r.length) r[j] ^= r[j + 1]!;
    }
    root = gfMul(root, 0x02);
  }
  return r;
}
function rsRemainder(data: readonly number[], div: readonly number[]): number[] {
  const r = new Array<number>(div.length).fill(0);
  for (const b of data) {
    const f = b ^ r.shift()!;
    r.push(0);
    div.forEach((d, i) => (r[i] ^= gfMul(d, f)));
  }
  return r;
}

/** The data + EC codewords of `bytes`, interleaved (spec 7.6). */
function codewords(bytes: readonly number[], v: number): number[] {
  const bits: number[] = [];
  const put = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const cap = dataCapacity(v) * 8;
  put(0, Math.min(4, cap - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < cap; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));

  const [, ecLen, n1, d1, n2, d2] = M_BLOCKS[v - 1]!;
  const div = rsDivisor(ecLen);
  const blocks: { d: number[]; e: number[] }[] = [];
  let k = 0;
  for (let i = 0; i < n1 + n2; i++) {
    const len = i < n1 ? d1 : d2;
    const d = data.slice(k, k + len);
    k += len;
    blocks.push({ d, e: rsRemainder(d, div) });
  }
  const out: number[] = [];
  for (let i = 0; i < Math.max(d1, d2); i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]!);
  for (let i = 0; i < ecLen; i++) for (const b of blocks) out.push(b.e[i]!);
  return out;
}

export interface QrMatrix {
  size: number;
  version: number;
  mask: number;
  /** row-major, true = dark */
  dark(x: number, y: number): boolean;
  rows: boolean[][];
}

/** Encode `text` (UTF-8 bytes) as a QR code, level M. `version`/`mask` force a choice (tests). */
export function encodeQr(text: string, o: { version?: number; mask?: number } = {}): QrMatrix {
  const bytes = utf8(text);
  let v = o.version ?? 1;
  if (o.version === undefined) while (v <= 10 && dataCapacity(v) < bytes.length + (v < 10 ? 2 : 3)) v++;
  if (v > 10 || dataCapacity(v) < bytes.length + (v < 10 ? 2 : 3))
    throw new Error(`text too long for a QR code (${bytes.length} bytes, max ${QR_MAX_BYTES})`);
  const size = 17 + 4 * v;
  const m: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fn: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, d: boolean) => {
    m[y]![x] = d;
    fn[y]![x] = true;
  };

  // timing
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // finders + separators
  const finder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, dist !== 2 && dist !== 4);
      }
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);
  // alignment
  const al = ALIGN[v - 1]!;
  for (let i = 0; i < al.length; i++)
    for (let j = 0; j < al.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) set(al[i]! + dx, al[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  // format area reserved (drawn per mask below), dark module
  const drawFormat = (mask: number) => {
    const data = (EC_M_BITS << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((bits >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  drawFormat(0);
  if (v >= 7) {
    let rem = v;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (v << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const d = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, d);
      set(b, a, d);
    }
  }

  // data, zigzag
  const cw = codewords(bytes, v);
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++)
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!fn[y]![x] && i < cw.length * 8) {
          m[y]![x] = ((cw[i >>> 3]! >>> (7 - (i & 7))) & 1) !== 0;
          i++;
        }
      }
  }

  const applyMask = (mask: number) => {
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        if (fn[y]![x]) continue;
        let inv: boolean;
        switch (mask) {
          case 0:
            inv = (x + y) % 2 === 0;
            break;
          case 1:
            inv = y % 2 === 0;
            break;
          case 2:
            inv = x % 3 === 0;
            break;
          case 3:
            inv = (x + y) % 3 === 0;
            break;
          case 4:
            inv = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
            break;
          case 5:
            inv = ((x * y) % 2) + ((x * y) % 3) === 0;
            break;
          case 6:
            inv = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
            break;
          default:
            inv = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
        }
        if (inv) m[y]![x] = !m[y]![x];
      }
  };

  let mask = o.mask ?? -1;
  if (mask < 0) {
    let best = Infinity;
    for (let k = 0; k < 8; k++) {
      applyMask(k);
      drawFormat(k);
      const p = penalty(m);
      if (p < best) {
        best = p;
        mask = k;
      }
      applyMask(k); // XOR undoes it
    }
  }
  applyMask(mask);
  drawFormat(mask);
  return { size, version: v, mask, rows: m, dark: (x, y) => m[y]![x]! };
}

/** Mask penalty (spec 7.8.3): runs, 2x2 blocks, finder-like patterns, dark balance. */
function penalty(m: boolean[][]): number {
  const n = m.length;
  let p = 0;
  const line = (get: (i: number) => boolean) => {
    let run = 1;
    for (let i = 1; i <= n; i++) {
      if (i < n && get(i) === get(i - 1)) run++;
      else {
        if (run >= 5) p += 3 + (run - 5);
        run = 1;
      }
    }
    // 1:1:3:1:1 with 4 light modules on one side
    for (let i = 0; i + 7 <= n; i++) {
      const pat = [true, false, true, true, true, false, true];
      const ok = pat.every((d, k) => get(i + k) === d);
      if (!ok) continue;
      const before = i >= 4 && [1, 2, 3, 4].every((k) => !get(i - k));
      const after = i + 10 < n && [7, 8, 9, 10].every((k) => !get(i + k));
      if (before || after) p += 40;
    }
  };
  for (let y = 0; y < n; y++) line((x) => m[y]![x]!);
  for (let x = 0; x < n; x++) line((y) => m[y]![x]!);
  for (let y = 0; y + 1 < n; y++)
    for (let x = 0; x + 1 < n; x++) {
      const c = m[y]![x];
      if (c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) p += 3;
    }
  let dark = 0;
  for (const r of m) for (const d of r) if (d) dark++;
  const k = Math.ceil(Math.abs(dark * 20 - n * n * 10) / (n * n)) - 1;
  p += Math.max(0, k) * 10;
  return p;
}

/**
 * A URL as QR payload: non-ASCII characters percent-encoded as UTF-8 (no ECI header needed, every
 * scanner reads ASCII), null when it does not fit the encoder.
 */
export function qrUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let out = "";
  for (const ch of url) {
    const c = ch.codePointAt(0)!;
    out +=
      c > 0x20 && c < 0x7f
        ? ch
        : utf8(ch)
            .map((b) => "%" + b.toString(16).toUpperCase().padStart(2, "0"))
            .join("");
  }
  return out.length <= QR_MAX_BYTES ? out : null;
}

/** The host a visitor can check under the QR before scanning. */
export function urlHost(url: string): string {
  return /^https?:\/\/([^/?#]+)/i.exec(url)?.[1] ?? url;
}
