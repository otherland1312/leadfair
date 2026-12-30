// Step journal: every CRM write of a push is a step that is begun before the write and committed
// after it, so a lost response is never blindly repeated.
import { ConnectorError } from "../errors.ts";
import type { RemoteRef } from "../types.ts";

export interface JournalEntry {
  state: "begun" | "committed";
  ref?: RemoteRef;
  action?: "created" | "updated";
  patched?: string[];
  /** epoch ms of the latest begin (a lost create may have been applied at any time since) */
  begunAt?: number;
  owner?: string;
}
/**
 * The journal of one worker (owner). Fencing: `begin` refuses a step another owner holds with
 * a live lease (ConnectorError with deferMs) and takes over an expired one; `commit` and `abort`
 * only work for the current owner, so a worker that lost its step cannot record a stale result.
 */
export interface StepJournal {
  get(key: string): Promise<JournalEntry | undefined>;
  begin(key: string): Promise<void>;
  commit(key: string, e: { ref: RemoteRef; action: "created" | "updated"; patched?: string[] }): Promise<void>;
  /** the write certainly did not happen (a definite 4xx): forget the begun step */
  abort(key: string): Promise<void>;
  /** extend the leases of this owner's begun steps (heartbeat) */
  renew?(): Promise<void>;
  // @relation(REQ-F-062, scope=range_start)
  /**
   * this owner stopped writing (its push returned or threw): its begun steps may be taken over
   * at once. A begun step stays begun (the next owner searches before it writes); only the
   * wait for the lease ends, so a retry after a lost response does not stall for a whole lease.
   */
  release?(): Promise<void>;
  // @relation(REQ-F-062, scope=range_end)
}

export const stepHeld = (ms: number) =>
  new ConnectorError(`step held by another worker; retry in ${ms} ms`, true, undefined, {
    code: "STEP_HELD",
    deferMs: Math.max(250, ms),
  });
export const stepLost = () =>
  new ConnectorError("the step was taken over by another worker; its result is not recorded", true, undefined, {
    code: "STEP_LOST",
    deferMs: 1_000,
  });

/** A 4xx answer means the CRM rejected the write: nothing was created, the step can start fresh. */
export const definitelyNotWritten = (e: unknown) =>
  e instanceof ConnectorError &&
  !e.ambiguous &&
  e.status !== undefined &&
  e.status >= 400 &&
  e.status < 500 &&
  !e.rateLimited;
export class MemoryJournal implements StepJournal {
  map: Map<string, JournalEntry & { leaseUntil?: number }>;
  readonly owner: string;
  private readonly o: { now: () => number; leaseMs: number };
  constructor(
    o: {
      now?: () => number;
      leaseMs?: number;
      owner?: string;
      map?: Map<string, JournalEntry & { leaseUntil?: number }>;
    } = {},
  ) {
    this.o = { now: o.now ?? (() => Date.now()), leaseMs: o.leaseMs ?? 60_000 };
    this.owner = o.owner ?? "local";
    this.map = o.map ?? new Map();
  }
  /** the same journal seen by another worker */
  as(owner: string) {
    return new MemoryJournal({ now: this.o.now, leaseMs: this.o.leaseMs, owner, map: this.map });
  }
  async get(k: string) {
    const e = this.map.get(k);
    return e ? { ...e } : undefined;
  }
  async begin(k: string) {
    const e = this.map.get(k);
    const now = this.o.now();
    if (e?.state === "committed") return;
    if (e && e.owner !== this.owner && (e.leaseUntil ?? 0) > now) throw stepHeld((e.leaseUntil ?? now) - now);
    this.map.set(k, { state: "begun", owner: this.owner, begunAt: now, leaseUntil: now + this.o.leaseMs });
  }
  async commit(k: string, e: { ref: RemoteRef; action: "created" | "updated"; patched?: string[] }) {
    const cur = this.map.get(k);
    // refused only while another owner holds a live lease, or committed the step to another record
    if (cur && cur.owner !== this.owner) {
      const live = cur.state === "begun" && (cur.leaseUntil ?? 0) > this.o.now();
      const other = cur.state === "committed" && cur.ref?.id !== e.ref.id;
      if (live || other) throw stepLost();
    }
    this.map.set(k, { state: "committed", owner: this.owner, ...e });
  }
  async abort(k: string) {
    const cur = this.map.get(k);
    if (cur?.state === "begun" && cur.owner === this.owner) this.map.delete(k);
  }
  async renew() {
    const now = this.o.now();
    for (const e of this.map.values())
      if (e.state === "begun" && e.owner === this.owner) e.leaseUntil = now + this.o.leaseMs;
  }
  async release() {
    for (const e of this.map.values()) if (e.state === "begun" && e.owner === this.owner) e.leaseUntil = 0;
  }
}
