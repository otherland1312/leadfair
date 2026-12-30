// @relation(US-202-AC3, scope=range_start)
// Quad geometry for the card fixture harness (on the device): IoU of two convex quads, the same
// algorithm as the native core (Iou.java), so the e2e run reports the crop quality it measured.
export type Quad = readonly number[]; // x0,y0,..,x3,y3
// @relation(US-202-AC3, scope=range_end)

function poly(q: Quad): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < q.length; i += 2) out.push([q[i]!, q[i + 1]!]);
  return out;
}

function area(p: [number, number][]): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i]!,
      b = p[(i + 1) % p.length]!;
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

function clip(subject: [number, number][], clipper: [number, number][]): [number, number][] {
  let out = subject;
  for (let i = 0; i < clipper.length && out.length; i++) {
    const c0 = clipper[i]!,
      c1 = clipper[(i + 1) % clipper.length]!;
    const side = (p: [number, number]) => (c1[0] - c0[0]) * (p[1] - c0[1]) - (c1[1] - c0[1]) * (p[0] - c0[0]);
    const input = out;
    out = [];
    for (let j = 0; j < input.length; j++) {
      const p = input[j]!,
        q = input[(j + 1) % input.length]!;
      const pi = side(p) >= 0,
        qi = side(q) >= 0;
      if (pi) out.push(p);
      if (pi !== qi) {
        const a1 = c1[1] - c0[1],
          b1 = c0[0] - c1[0],
          k1 = a1 * c0[0] + b1 * c0[1];
        const a2 = q[1] - p[1],
          b2 = p[0] - q[0],
          k2 = a2 * p[0] + b2 * p[1];
        const det = a1 * b2 - a2 * b1;
        out.push(Math.abs(det) < 1e-12 ? p : [(b2 * k1 - b1 * k2) / det, (a1 * k2 - a2 * k1) / det]);
      }
    }
  }
  return out;
}

/** Intersection over union of two convex quads (any winding). */
export function quadIou(a: Quad, b: Quad): number {
  let pa = poly(a),
    pb = poly(b);
  if (area(pa) < 0) pa = pa.reverse();
  if (area(pb) < 0) pb = pb.reverse();
  const inter = Math.abs(area(clip(pa, pb)));
  const u = Math.abs(area(pa)) + Math.abs(area(pb)) - inter;
  return u <= 0 ? 0 : inter / u;
}
