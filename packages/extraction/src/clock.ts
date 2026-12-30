// @relation(REQ-NF-004, scope=file)
// Time source for latency budgets. Production uses the monotonic clock; the burst
// load-shape test injects a virtual clock so queueing behaviour is simulated deterministically.

export interface Clock {
  /** monotonic milliseconds */
  now(): number;
  /** resolves after ms; rejects with an AbortError when the signal aborts */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });

export const systemClock: Clock = {
  now: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const t = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        reject(abortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
};

export class DeadlineError extends Error {
  readonly ms: number;
  constructor(ms: number) {
    super(`deadline of ${ms} ms exceeded`);
    this.ms = ms;
  }
}

/**
 * Run `op` with a deadline. On expiry the op's AbortController fires (so the HTTP call is
 * cancelled) and DeadlineError is thrown. The timer is cancelled when the op settles first.
 */
export async function withDeadline<T>(
  clock: Clock,
  ms: number | undefined,
  op: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ac = new AbortController();
  if (ms === undefined || !Number.isFinite(ms)) return op(ac.signal);
  if (ms <= 0) throw new DeadlineError(0);
  const timer = new AbortController();
  const expired = clock.sleep(ms, timer.signal).then(
    () => {
      ac.abort();
      throw new DeadlineError(ms);
    },
    () => new Promise<never>(() => {}), // timer cancelled: never settles
  );
  try {
    return await Promise.race([op(ac.signal), expired]);
  } finally {
    timer.abort();
  }
}

/** Process-wide cap on in-flight synchronous extractions (quota protection, SPEC-08 202 queued). */
export class AdmissionGate {
  readonly max: number;
  private inFlight = 0;
  constructor(max: number) {
    this.max = max;
  }
  get active() {
    return this.inFlight;
  }
  tryAcquire(): (() => void) | null {
    if (this.inFlight >= this.max) return null;
    this.inFlight++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.inFlight--;
      }
    };
  }
}
