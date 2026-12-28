// Capture timing events (capture.shutter, capture.stored, toast.shown, camera.ready, ocr.done, server.fields),
// kept in memory for the fixture build's status line. In dev and fixture builds they also go to the device log as
// `LEADFAIR_INS {json}`, from which the capture device test computes the p50/p95 time from shutter to toast
// (XG-SM-5). A store build logs nothing.
import { CAPTURE_LOG } from "../../src/build-env";

type Ev = { name: string; t: number; key?: string; [k: string]: unknown };
const ring: Ev[] = [];

export function ins(name: string, attrs: Record<string, unknown> = {}, t = Date.now()): void {
  const e: Ev = { name, t, ...attrs };
  ring.push(e);
  if (ring.length > 500) ring.shift();
  // eslint-disable-next-line no-console
  if (CAPTURE_LOG) console.log(`LEADFAIR_INS ${JSON.stringify(e)}`);
}

/** p50/p95 of (to.t - from.t) over pairs with the same key. */
export function latency(from: string, to: string): { n: number; p50: number; p95: number } {
  const start = new Map<string, number>();
  const d: number[] = [];
  for (const e of ring) {
    if (!e.key) continue;
    if (e.name === from) start.set(e.key, e.t);
    else if (e.name === to && start.has(e.key)) {
      d.push(e.t - start.get(e.key)!);
      start.delete(e.key);
    }
  }
  d.sort((a, b) => a - b);
  const q = (p: number) => (d.length ? d[Math.min(d.length - 1, Math.ceil(p * d.length) - 1)]! : 0);
  return { n: d.length, p50: q(0.5), p95: q(0.95) };
}
