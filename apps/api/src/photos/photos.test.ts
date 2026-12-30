// @relation(US-125, scope=file)
// unit: the member photo pipeline (PNG in -> centre square -> 256 px -> baseline JPEG; EXIF / GPS /
// text chunks never reach the output), the JPEG encoder's tables, and the signed short-lived photo URLs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { encodePng, type Image } from "../branding/png.ts";
import { AC_CHR, AC_LUM, DC_CHR, DC_LUM, encodeJpeg, huffCodes, jpegMarkers, ZIGZAG } from "./jpeg.ts";
import { centreSquare, downscale, flatten, PHOTO_SIDE, PhotoError, preparePhoto } from "./image.ts";
import { photoPath, photoSigOk, PHOTO_URL_STEP_S, PHOTO_URL_TTL_S } from "./routes.ts";

function img(w: number, h: number, paint: (x: number, y: number) => [number, number, number, number]): Image {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgba.set(paint(x, y), (y * w + x) * 4);
  return { width: w, height: h, rgba };
}
/** a PNG with extra ancillary chunks inserted after IHDR (EXIF with GPS, a text chunk) */
function withChunks(png: Buffer, chunks: [string, Buffer][]): Buffer {
  const ihdrEnd = 8 + 12 + 13;
  const parts = chunks.map(([type, data]) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  });
  return Buffer.concat([png.subarray(0, ihdrEnd), ...parts, png.subarray(ihdrEnd)]);
}
const EXIF = Buffer.concat([
  Buffer.from("MM\0*\0\0\0\x08", "latin1"),
  Buffer.from("GPSLatitude 52.3759 N GPSLongitude 9.7320 E Pixel 9 Pro SerialNumber 53081JEBF03373", "latin1"),
]);
const TEXT = Buffer.from("Comment\0GPS 52.3759,9.7320 home address Musterstr. 1", "latin1");
const portrait = (w: number, h: number) => img(w, h, (x, y) => [(x * 255) / w, (y * 255) / h, 128, 255]);

// @relation(US-125-AC1, scope=range_start)
test("stored small: any PNG becomes a 256 px square baseline JPEG; EXIF, GPS and text chunks are stripped", () => {
  const src = withChunks(encodePng(portrait(640, 480)), [
    ["eXIf", EXIF],
    ["tEXt", TEXT],
    ["iTXt", Buffer.from("XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta>GPS</x:xmpmeta>", "latin1")],
  ]);
  assert.ok(src.includes(Buffer.from("GPSLatitude")), "fixture carries GPS");
  const p = preparePhoto(src);
  assert.deepEqual([p.width, p.height], [PHOTO_SIDE, PHOTO_SIDE]);
  assert.deepEqual([...p.bytes.subarray(0, 2)], [0xff, 0xd8]);
  assert.deepEqual([...p.bytes.subarray(-2)], [0xff, 0xd9]);
  // only the encoder's own segments: APP0 (JFIF), DQT, SOF0, DHT, SOS. No APP1 (EXIF/XMP), APP2 (ICC), COM.
  assert.deepEqual(
    jpegMarkers(p.bytes).map((m) => m.marker.toString(16)),
    ["e0", "db", "c0", "c4", "da"],
  );
  const sof = p.bytes.indexOf(Buffer.from([0xff, 0xc0]));
  assert.deepEqual([p.bytes.readUInt16BE(sof + 5), p.bytes.readUInt16BE(sof + 7)], [256, 256], "SOF0 says 256 x 256");
  for (const needle of ["Exif", "GPS", "52.3759", "Musterstr", "xmpmeta", "53081JEBF03373"])
    assert.equal(p.bytes.includes(Buffer.from(needle, "latin1")), false, `${needle} must not survive`);
  assert.ok(p.bytes.length < 64 * 1024, `small: ${p.bytes.length} bytes`);
  assert.match(p.sha, /^[0-9a-f]{64}$/);
});
// @relation(US-125-AC1, scope=range_end)

// @relation(US-125-AC1, scope=range_start)
test("square crop: the centre square is kept, transparency is flattened on white, small images are not upscaled", () => {
  // left and right thirds red, centre blue: the centre square of a 300x100 image is all blue
  const wide = img(300, 100, (x) => (x >= 100 && x < 200 ? [0, 0, 255, 255] : [255, 0, 0, 255]));
  const sq = centreSquare(wide);
  assert.deepEqual([sq.width, sq.height], [100, 100]);
  assert.ok(
    [...sq.rgba].every((v, i) => (i % 4 === 0 ? v === 0 : i % 4 === 2 ? v === 255 : true)),
    "only the blue centre",
  );
  const clear = flatten(img(2, 1, () => [0, 0, 0, 0]));
  assert.deepEqual([...clear.rgba], [255, 255, 255, 255, 255, 255, 255, 255]);
  const half = downscale(
    img(4, 4, (x) => (x < 2 ? [0, 0, 0, 255] : [255, 255, 255, 255])),
    2,
  );
  assert.deepEqual([half.rgba[0], half.rgba[4]], [0, 255], "area average");
  assert.equal(preparePhoto(encodePng(portrait(100, 120))).width, 100, "no upscaling");
});
// @relation(US-125-AC1, scope=range_end)

// @relation(US-125-AC1, scope=range_start)
test("refusals say why: not a PNG (JPEG with EXIF), too small, empty, unreadable", () => {
  const code = (b: Buffer) => {
    try {
      preparePhoto(b);
      return "ok";
    } catch (e) {
      assert.ok(e instanceof PhotoError);
      return `${e.status} ${e.code}`;
    }
  };
  assert.equal(
    code(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 16, ...Buffer.from("Exif\0\0GPS......")])),
    "400 photo_type",
  );
  assert.equal(code(encodePng(portrait(50, 200))), "422 photo_too_small");
  assert.equal(code(Buffer.alloc(0)), "400 photo_empty");
  assert.equal(code(Buffer.concat([encodePng(portrait(80, 80)).subarray(0, 40)])), "400 photo_unreadable");
});
// @relation(US-125-AC1, scope=range_end)

// @relation(US-125, scope=range_start)
test("JPEG encoder: zig-zag is a permutation, the Annex K tables cover every symbol, edge blocks repeat", () => {
  assert.deepEqual(
    [...ZIGZAG].sort((a, b) => a - b),
    [...Array(64).keys()],
  );
  const want = new Set([0x00, 0xf0]);
  for (let r = 0; r < 16; r++) for (let s = 1; s <= 10; s++) want.add((r << 4) | s);
  for (const t of [AC_LUM, AC_CHR]) {
    assert.equal(
      t.bits.reduce((a, b) => a + b),
      t.vals.length,
    );
    assert.deepEqual(new Set(t.vals), want);
  }
  for (const t of [DC_LUM, DC_CHR]) assert.equal(huffCodes(t).size, 12);
  // no code is all ones (reserved) and the codes are prefix-free
  for (const t of [DC_LUM, DC_CHR, AC_LUM, AC_CHR]) {
    const codes = [...huffCodes(t).values()].map(([c, l]) => c.toString(2).padStart(l, "0"));
    for (const c of codes) assert.ok(c.includes("0"));
    for (const a of codes) for (const b of codes) if (a !== b) assert.ok(!b.startsWith(a));
  }
  const odd = encodeJpeg(img(13, 7, () => [10, 200, 30, 255]));
  const sof = odd.indexOf(Buffer.from([0xff, 0xc0]));
  assert.deepEqual([odd.readUInt16BE(sof + 5), odd.readUInt16BE(sof + 7)], [7, 13]);
});
// @relation(US-125, scope=range_end)

// @relation(US-125-AC4, scope=range_start)
test("signed photo URLs: short-lived, bound to tenant, member and photo; tampering or another tenant fails", () => {
  const secret = "s3cret";
  const t = "11111111-1111-4111-8111-111111111111",
    u = "22222222-2222-4222-8222-222222222222",
    sha = "a".repeat(64);
  const now = Date.UTC(2026, 10, 30, 12, 0, 0);
  const url = new URL(photoPath(secret, t, u, sha, now), "http://x");
  const file = url.pathname.split("/").pop()!;
  assert.equal(url.pathname, `/photo/m/${t}/${u}.${sha}.jpg`);
  const e = url.searchParams.get("e")!,
    s = url.searchParams.get("s")!;
  const exp = Number(e) - now / 1000;
  assert.ok(exp >= PHOTO_URL_TTL_S && exp <= PHOTO_URL_TTL_S + PHOTO_URL_STEP_S, `expires in ${exp} s`);
  assert.equal(
    photoPath(secret, t, u, sha, now + 1000),
    photoPath(secret, t, u, sha, now),
    "stable within the step (browser cache)",
  );
  assert.equal(photoSigOk(secret, t, file, e, s, now), true);
  assert.equal(photoSigOk(secret, t, file, e, s, Number(e) * 1000 + 1), false, "expired");
  assert.equal(photoSigOk(secret, "33333333-3333-4333-8333-333333333333", file, e, s, now), false, "another tenant");
  assert.equal(photoSigOk(secret, t, file.replace("a", "b"), e, s, now), false, "another photo");
  assert.equal(photoSigOk(secret, t, file, String(Number(e) + 600), s, now), false, "extended expiry");
  assert.equal(photoSigOk("other", t, file, e, s, now), false, "another server secret");
  assert.equal(
    photoSigOk(secret, t, file, String(Math.floor(now / 1000) + 86400 * 365), s, now),
    false,
    "far future refused before the signature",
  );
  assert.equal(photoSigOk(secret, t, file, undefined, s, now), false);
});
// @relation(US-125-AC4, scope=range_end)
