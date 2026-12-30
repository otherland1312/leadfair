// @relation(REQ-NF-047, scope=file)
// Hybrid logical clock (SPEC-05, ADR-003). An HLC is (wall_ms, counter, node).
// Encoded as a fixed-width string so that string order = HLC order:
//   "<wall ms, 15 digits>.<counter, 6 digits>.<node id>"
// The node id breaks ties deterministically, so every replica picks the same winner.
// Physical time comes from an injected Clock; the device corrects it by the offset it measured
// against the server (skew handling), so offline edits on skewed devices still order correctly.

export interface Clock {
  /** milliseconds since the epoch */
  now(): number;
}
export const systemClock: Clock = { now: () => Date.now() };

export interface HlcParts {
  wall: number;
  counter: number;
  node: string;
}

const WALL_DIGITS = 15;
const COUNTER_DIGITS = 6;
const MAX_COUNTER = 10 ** COUNTER_DIGITS - 1;
const NODE = /^[A-Za-z0-9_-]{1,64}$/;
const HLC_RE = /^(\d{15})\.(\d{6})\.([A-Za-z0-9_-]{1,64})$/;

export function encodeHlc(h: HlcParts): string {
  if (!Number.isSafeInteger(h.wall) || h.wall < 0) throw new Error(`bad hlc wall ${h.wall}`);
  if (!Number.isInteger(h.counter) || h.counter < 0 || h.counter > MAX_COUNTER)
    throw new Error(`bad hlc counter ${h.counter}`);
  if (!NODE.test(h.node)) throw new Error(`bad hlc node ${h.node}`);
  return `${String(h.wall).padStart(WALL_DIGITS, "0")}.${String(h.counter).padStart(COUNTER_DIGITS, "0")}.${h.node}`;
}

export function decodeHlc(s: string): HlcParts {
  const m = HLC_RE.exec(s);
  if (!m) throw new Error(`malformed hlc ${JSON.stringify(s)}`);
  return { wall: Number(m[1]), counter: Number(m[2]), node: m[3]! };
}

export const isHlc = (s: unknown): s is string => typeof s === "string" && HLC_RE.test(s);

/** Total order. Returns <0, 0, >0. Plain string comparison is valid because of the fixed width. */
export function compareHlc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The writer (device or "server") that produced an HLC. */
export const hlcNode = (s: string) => decodeHlc(s).node;

export interface HlcState {
  wall: number;
  counter: number;
}

/**
 * One HLC per replica. `now()` stamps a local event; `receive()` merges a remote timestamp so
 * that the next local stamp is strictly greater than everything this replica has seen.
 */
export class HlcSource {
  readonly node: string;
  private readonly clock: Clock;
  private wall: number;
  private counter: number;
  /** correction added to the physical clock, measured against the server (ms) */
  private offsetMs: number;
  /** highest wall time received from another replica (kept across rebase) */
  private remote: HlcState = { wall: 0, counter: 0 };

  constructor(node: string, clock: Clock = systemClock, state?: HlcState, offsetMs = 0) {
    if (!NODE.test(node)) throw new Error(`bad hlc node ${node}`);
    this.node = node;
    this.clock = clock;
    this.wall = state?.wall ?? 0;
    this.counter = state?.counter ?? 0;
    this.offsetMs = offsetMs;
  }

  /** Corrected physical time. */
  physical(): number {
    return Math.round(this.clock.now() + this.offsetMs);
  }

  get offset(): number {
    return this.offsetMs;
  }

  setOffset(ms: number) {
    this.offsetMs = Math.round(ms);
  }

  now(): string {
    const pt = this.physical();
    if (pt > this.wall) {
      this.wall = pt;
      this.counter = 0;
    } else {
      this.bump();
    }
    return encodeHlc({ wall: this.wall, counter: this.counter, node: this.node });
  }

  receive(remote: string | null | undefined): void {
    if (!remote) return;
    const r = decodeHlc(remote);
    this.noteRemote(r);
    const pt = this.physical();
    const wall = Math.max(this.wall, r.wall, pt);
    if (wall === this.wall && wall === r.wall) this.counter = Math.max(this.counter, r.counter) + 1;
    else if (wall === this.wall) this.counter += 1;
    else if (wall === r.wall) this.counter = r.counter + 1;
    else this.counter = 0;
    this.wall = wall;
    if (this.counter > MAX_COUNTER) this.bumpWall();
  }

  /** Note a stamp of this replica that the server accepted: a later rebase never goes below it. */
  confirm(accepted: string): void {
    this.noteRemote(decodeHlc(accepted));
  }

  private noteRemote(r: HlcState) {
    if (r.wall > this.remote.wall || (r.wall === this.remote.wall && r.counter > this.remote.counter))
      this.remote = { wall: r.wall, counter: r.counter };
  }

  /**
   * Drop a wall time that ran ahead (the server refused it as clock skew): continue from the
   * corrected physical time. Only used after the server rejected the future stamps.
   */
  rebase(): void {
    // keep causality with everything received: never go below the highest remote stamp
    const pt = this.physical();
    const floor = pt > this.remote.wall ? { wall: pt, counter: 0 } : this.remote;
    if (floor.wall < this.wall) {
      this.wall = floor.wall;
      this.counter = floor.counter;
    }
  }

  state(): HlcState {
    return { wall: this.wall, counter: this.counter };
  }

  private bump() {
    this.counter += 1;
    if (this.counter > MAX_COUNTER) this.bumpWall();
  }

  private bumpWall() {
    // Counter overflow (a million stamps in one ms): borrow the next millisecond.
    this.wall += 1;
    this.counter = 0;
  }
}

// ---------------------------------------------------------------- clock skew

// @relation(REQ-NF-047, scope=range_start)
/** Skew tolerated on the wire before the server asks the device to re-stamp. */
export const MAX_FUTURE_SKEW_MS = 6 * 60_000; // the budget (+-5 min) plus measurement slack
// @relation(REQ-NF-047, scope=range_end)
/** Below this, a measured offset is treated as noise and not applied. */
export const OFFSET_NOISE_MS = 2_000;

/**
 * NTP-style offset estimate from one request: the server time is assumed to lie in the middle
 * of the round trip. Positive = the device clock is behind the server.
 */
export function estimateOffset(serverTimeMs: number, sentAtMs: number, receivedAtMs: number): number {
  return Math.round(serverTimeMs - (sentAtMs + receivedAtMs) / 2);
}

/** Apply a new offset only when it differs from the current one by more than the noise floor. */
export function nextOffset(current: number, measured: number): number {
  return Math.abs(measured - current) > OFFSET_NOISE_MS ? measured : current;
}

/** Server-side guard: an HLC far in the future would win every later edit, so it is refused. */
export function isTooFarAhead(hlc: string, serverNowMs: number, maxAheadMs = MAX_FUTURE_SKEW_MS): boolean {
  return decodeHlc(hlc).wall > serverNowMs + maxAheadMs;
}
