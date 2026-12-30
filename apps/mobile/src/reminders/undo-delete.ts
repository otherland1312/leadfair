// @relation(US-205, scope=range_start)
// Delete with a real Undo: the row is hidden at once and the tombstone is written
// only when the undo window closes (or the app goes to the background). Online, a tombstone that reached the
// server makes sync remove the row from the phone within about a second; deferring it keeps Undo trivial and
// race-free for its whole window. Pure, injected timers (undo-delete.test.ts).
type Timers = { set(fn: () => void, ms: number): unknown; clear(h: unknown): void };
// @relation(US-205, scope=range_end)
const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class PendingDeletes {
  private readonly pending = new Map<string, unknown>();
  private readonly listeners = new Set<() => void>();
  private readonly commit: (id: string) => Promise<void>;
  private readonly ms: number;
  private readonly timers: Timers;

  constructor(commit: (id: string) => Promise<void>, ms: number, timers: Timers = realTimers) {
    this.commit = commit;
    this.ms = ms;
    this.timers = timers;
  }

  has(id: string): boolean {
    return this.pending.has(id);
  }
  ids(): Set<string> {
    return new Set(this.pending.keys());
  }
  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }
  private changed() {
    for (const l of this.listeners) l();
  }

  delete(id: string): void {
    if (this.pending.has(id)) return;
    this.pending.set(
      id,
      this.timers.set(() => this.done(id), this.ms),
    );
    this.changed();
  }
  undo(id: string): boolean {
    const h = this.pending.get(id);
    if (h === undefined) return false;
    this.timers.clear(h);
    this.pending.delete(id);
    this.changed();
    return true;
  }
  /** commit everything now (app to the background, sign-out) */
  flush(): void {
    for (const id of [...this.pending.keys()]) {
      this.timers.clear(this.pending.get(id));
      this.done(id);
    }
  }
  private done(id: string) {
    if (!this.pending.delete(id)) return;
    this.changed();
    void this.commit(id).catch(() => {});
  }
}
