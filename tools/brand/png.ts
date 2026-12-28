// PNG header reader (no dependency): width, height, colour type (2 = RGB, 6 = RGBA).
export function pngSize(buf: Buffer): { w: number; h: number; colorType: number } {
  const sig = "89504e470d0a1a0a";
  if (buf.subarray(0, 8).toString("hex") !== sig || buf.subarray(12, 16).toString("latin1") !== "IHDR")
    throw new Error("not a PNG");
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), colorType: buf[25]! };
}
