// Card images: request body caps and the check that runs before any model sees an image.
/** Request body caps: 8 MB for card images, 1 MB elsewhere. Decoded image cap 5 MB. */
export const BODY_LIMIT_IMAGE = 8 * 1024 * 1024;
export const BODY_LIMIT_DEFAULT = 1024 * 1024;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Validate a card image data URL before it reaches a model: allowed type, base64 alphabet,
 * decoded size, and magic bytes matching the declared type. Returns null when valid, else a reason.
 */
export function checkImage(
  dataUrl: string,
): { mediaType: "image/jpeg" | "image/png" | "image/webp"; base64: string } | string {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!m) return "image must be a base64 data URL (jpeg/png/webp)";
  const b64 = m[2]!;
  if (Math.floor((b64.length * 3) / 4) > IMAGE_MAX_BYTES) return "image larger than 5 MB";
  const head = Buffer.from(b64.slice(0, 24), "base64");
  const type = m[1] as "image/jpeg" | "image/png" | "image/webp";
  const ok =
    type === "image/jpeg"
      ? head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
      : type === "image/png"
        ? head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        : head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP";
  if (!ok) return "image content does not match its declared type";
  return { mediaType: type, base64: b64 };
}
