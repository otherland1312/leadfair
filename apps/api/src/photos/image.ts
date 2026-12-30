// @relation(US-125, scope=file)
// Member photo pipeline: the phone and the console send a PNG (they crop and convert on the device:
// expo-image-manipulator / canvas). The server decodes it with the bounded PNG decoder of the logo pipeline,
// crops it to the centre square, flattens transparency on white, scales it down to at most 256 px (area average) and
// re-encodes it as a baseline JPEG. Only pixels pass: EXIF, GPS, XMP, text chunks and colour profiles of the source
// never reach the stored file.
import { createHash } from "node:crypto";
import { crop, decodePng, isPng, PngError, type Image } from "../branding/png.ts";
import { encodeJpeg } from "./jpeg.ts";

/** decoded upload cap (a 1024 px PNG photo is about 1.5-2.5 MB) */
export const PHOTO_MAX_INPUT_BYTES = 3 * 1024 * 1024;
/** stored side length (2x the largest avatar, 96 dp on the phone profile) */
export const PHOTO_SIDE = 256;
export const PHOTO_MIN_SIDE = 64;
/** a 256 px photo at quality 82 is 10-30 KB; anything above this is refused */
export const PHOTO_MAX_STORED_BYTES = 128 * 1024;
export const PHOTO_QUALITY = 82;

export class PhotoError extends Error {
  readonly status: 400 | 413 | 422;
  readonly code: string;
  constructor(status: 400 | 413 | 422, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface PreparedPhoto {
  sha: string;
  bytes: Buffer;
  width: number;
  height: number;
}

/** centre square of the image */
export function centreSquare(img: Image): Image {
  const s = Math.min(img.width, img.height);
  if (img.width === s && img.height === s) return img;
  return crop(img, { x: Math.floor((img.width - s) / 2), y: Math.floor((img.height - s) / 2), w: s, h: s });
}

/** composite on white (an avatar has no transparency) */
export function flatten(img: Image): Image {
  const out = new Uint8Array(img.rgba.length);
  for (let i = 0; i < img.rgba.length; i += 4) {
    const a = img.rgba[i + 3]! / 255;
    for (let c = 0; c < 3; c++) out[i + c] = Math.round(img.rgba[i + c]! * a + 255 * (1 - a));
    out[i + 3] = 255;
  }
  return { width: img.width, height: img.height, rgba: out };
}

/** area-average downscale of a square image to `side` (no upscaling) */
export function downscale(img: Image, side: number): Image {
  if (img.width <= side) return img;
  const src = img.width;
  const out = new Uint8Array(side * side * 4);
  const f = src / side;
  for (let y = 0; y < side; y++) {
    const y0 = y * f,
      y1 = (y + 1) * f;
    for (let x = 0; x < side; x++) {
      const x0 = x * f,
        x1 = (x + 1) * f;
      const acc = [0, 0, 0, 0];
      let wsum = 0;
      for (let sy = Math.floor(y0); sy < Math.min(src, Math.ceil(y1)); sy++) {
        const wy = Math.min(y1, sy + 1) - Math.max(y0, sy);
        for (let sx = Math.floor(x0); sx < Math.min(src, Math.ceil(x1)); sx++) {
          const wgt = wy * (Math.min(x1, sx + 1) - Math.max(x0, sx));
          const o = (sy * src + sx) * 4;
          for (let c = 0; c < 4; c++) acc[c]! += img.rgba[o + c]! * wgt;
          wsum += wgt;
        }
      }
      for (let c = 0; c < 4; c++) out[(y * side + x) * 4 + c] = Math.round(acc[c]! / wsum);
    }
  }
  return { width: side, height: side, rgba: out };
}

/** Upload bytes -> the stored JPEG (or a PhotoError with an HTTP status and a reason a person can act on). */
export function preparePhoto(raw: Buffer): PreparedPhoto {
  if (!raw.length) throw new PhotoError(400, "photo_empty", "The file is empty.");
  if (raw.length > PHOTO_MAX_INPUT_BYTES)
    throw new PhotoError(413, "photo_too_large", "The photo is larger than 3 MB.");
  if (!isPng(raw))
    throw new PhotoError(400, "photo_type", "Send the photo as PNG (the app and the console convert it).");
  let img: Image;
  try {
    img = decodePng(raw);
  } catch (e) {
    throw new PhotoError(400, "photo_unreadable", e instanceof PngError ? e.message : "The photo cannot be read.");
  }
  const sq = centreSquare(img);
  if (sq.width < PHOTO_MIN_SIDE)
    throw new PhotoError(
      422,
      "photo_too_small",
      `The photo must be at least ${PHOTO_MIN_SIDE} px on its shorter side.`,
    );
  const out = downscale(flatten(sq), PHOTO_SIDE);
  const bytes = encodeJpeg(out, PHOTO_QUALITY);
  if (bytes.length > PHOTO_MAX_STORED_BYTES)
    throw new PhotoError(422, "photo_too_large", "The photo cannot be stored small enough.");
  return { sha: createHash("sha256").update(bytes).digest("hex"), bytes, width: out.width, height: out.height };
}
