// Signature path model (platform-free, unit-tested): SVG path data, strokes appended, capped below the
// domain limit (Consent.signature <= 60 000 chars; further points are ignored, B1C-M2).
export const SIGNATURE_MAX = 50_000;

/** The path with one more point ("M" starts a stroke, "L" continues it), or null when the cap is reached. */
export function appendPoint(path: string, cmd: "M" | "L", x: number, y: number): string | null {
  const v = `${path} ${cmd}${x.toFixed(1)} ${y.toFixed(1)}`.trim();
  return v.length > SIGNATURE_MAX ? null : v;
}
