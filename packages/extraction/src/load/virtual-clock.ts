// Deterministic virtual time for load-shape simulations: sleep() registers a timer, run() advances
// time to the next timer once all microtasks have settled. No real waiting; same result every run.
import type { Clock } from "../clock.ts";

interface Timer {
  at: number;
  seq: number;
  resolve: () => void;
  cancelled: boolean;
}

export class VirtualClock implements Clock {
  private t = 0;
  private seq = 0;
  private heap: Timer[] = [];
  now() {
    return this.t;
  }
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      const timer: Timer = { at: this.t + Math.max(0, ms), seq: this.seq++, resolve, cancelled: false };
      this.push(timer);
      signal?.addEventListener(
        "abort",
        () => {
          if (timer.cancelled) return;
          timer.cancelled = true;
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        },
        { once: true },
      );
    });
  }
  /** Advance until no timers remain (or `until` is reached). */
  async run(until = Infinity) {
    for (;;) {
      await new Promise<void>((r) => setImmediate(r)); // let every pending microtask chain settle
      const next = this.pop();
      if (!next) return;
      if (next.at > until) {
        this.push(next);
        return;
      }
      this.t = next.at;
      next.cancelled = true;
      next.resolve();
    }
  }
  private less(a: Timer, b: Timer) {
    return a.at < b.at || (a.at === b.at && a.seq < b.seq);
  }
  private push(x: Timer) {
    const h = this.heap;
    h.push(x);
    for (let i = h.length - 1; i > 0;) {
      const p = (i - 1) >> 1;
      if (!this.less(h[i]!, h[p]!)) break;
      [h[i], h[p]] = [h[p]!, h[i]!];
      i = p;
    }
  }
  private pop(): Timer | undefined {
    const h = this.heap;
    while (h.length) {
      const top = h[0]!;
      const last = h.pop()!;
      if (h.length) {
        h[0] = last;
        for (let i = 0; ;) {
          const l = 2 * i + 1;
          const r = l + 1;
          let m = i;
          if (l < h.length && this.less(h[l]!, h[m]!)) m = l;
          if (r < h.length && this.less(h[r]!, h[m]!)) m = r;
          if (m === i) break;
          [h[i], h[m]] = [h[m]!, h[i]!];
          i = m;
        }
      }
      if (!top.cancelled) return top;
    }
    return undefined;
  }
}
