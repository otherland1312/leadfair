// @relation(US-242-AC2, scope=file)
// Per-user upload queue on a shared booth phone. PowerSync keeps one ordered upload
// queue (ps_crud). When a person signs out with unsent leads ("Sign out anyway"), the queue position at that
// moment becomes a segment owned by that person: their device id (the server binds a device id to one login)
// and their session token (kept in the keystore). Entries up to the segment end upload with that
// person's token and device id, the rest with the current person's. A finished segment is dropped.
// Platform-free: the app passes the PowerSync adapter, the tests the node:sqlite double.
import {
  HttpError,
  Uploader,
  UploadDeferred,
  crudToMutation,
  retryParked,
  type Device,
  type LeadRepo,
  type LocalDb,
  type LocalTx,
  type SyncApi,
  type UploadResult,
} from "@leadfair/capture-core";
import { HlcSource } from "@leadfair/sync-core";

export interface Segment {
  /** last ps_crud id written while this person was signed in */
  upTo: number;
  /**
   * the person's session ended (401): their entries are held as theirs (sync_issues code "held", reason = label)
   * until that person signs in again (releaseHeld) or an admin reassigns; never sent as the next person
   */
  held?: boolean;
  deviceId: string;
  /** keystore key of this person's session token */
  tokenKey: string;
  label: string;
}

export interface SegmentStore {
  load(): Promise<Segment[]>;
  save(s: Segment[]): Promise<void>;
}

export interface TokenVault {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Segments in the local-only kv table of the encrypted store (a wipe clears them with the queue). */
export function kvSegmentStore(db: LocalTx, key = "upload_segments"): SegmentStore {
  return {
    async load() {
      const r = await db.getOptional<{ value: string | null }>("SELECT value FROM local_kv WHERE id = ?", [key]);
      try {
        const v = JSON.parse(r?.value ?? "[]") as Segment[];
        return Array.isArray(v)
          ? v.filter(
              (s) => typeof s.upTo === "number" && typeof s.deviceId === "string" && typeof s.tokenKey === "string",
            )
          : [];
      } catch {
        return [];
      }
    },
    async save(s) {
      await db.execute("DELETE FROM local_kv WHERE id = ?", [key]);
      if (s.length) await db.execute("INSERT INTO local_kv (id, value) VALUES (?, ?)", [key, JSON.stringify(s)]);
    },
  };
}

export async function maxCrudId(db: LocalTx): Promise<number> {
  const r = await db.getOptional<{ n: number | null }>("SELECT max(id) AS n FROM ps_crud");
  return Number(r?.n ?? 0);
}

/** leads parked on this phone (refused or held), which are not sent either; optionally only one person's held ones */
export async function parkedCount(db: LocalTx, o: { heldFor?: string; excludeHeld?: boolean } = {}): Promise<number> {
  const r =
    o.heldFor !== undefined
      ? await db.getOptional<{ n: number }>(
          "SELECT count(DISTINCT lead_id) AS n FROM sync_issues WHERE code = 'held' AND reason = ?",
          [o.heldFor],
        )
      : await db.getOptional<{ n: number }>(
          `SELECT count(DISTINCT lead_id) AS n FROM sync_issues WHERE code NOT LIKE 'dropped:%'${o.excludeHeld ? " AND code <> 'held'" : ""}`,
        );
  return Number(r?.n ?? 0);
}

/** Leads with unsent writes, optionally only queue entries in (from, to] (one person's segment). */
export async function pendingLeads(db: LocalTx, range?: { from: number; to: number }): Promise<number> {
  const r = range
    ? await db.getOptional<{ n: number }>(
        "SELECT count(DISTINCT json_extract(data, '$.id')) AS n FROM ps_crud WHERE json_extract(data, '$.type') = 'leads' AND id > ? AND id <= ?",
        [range.from, range.to],
      )
    : await db.getOptional<{ n: number }>(
        "SELECT count(DISTINCT json_extract(data, '$.id')) AS n FROM ps_crud WHERE json_extract(data, '$.type') = 'leads'",
      );
  return Number(r?.n ?? 0);
}

/**
 * A view of the queue that ends at `upTo`. getCrudBatch re-fetches exactly the entries up to the end, so
 * complete() never removes an entry of the next person.
 */
export function boundedDb(db: LocalDb, upTo: number): LocalDb {
  return {
    execute: (s, p) => db.execute(s, p),
    getAll: (s, p) => db.getAll(s, p),
    getOptional: (s, p) => db.getOptional(s, p),
    writeTransaction: (fn) => db.writeTransaction(fn),
    async getCrudBatch(limit = 100) {
      const b = await db.getCrudBatch(limit);
      if (!b) return null;
      const n = b.crud.filter((e) => e.clientId <= upTo).length;
      if (n === 0) return null;
      if (n === b.crud.length) return b;
      const exact = await db.getCrudBatch(n);
      return exact ? { ...exact, haveMore: false } : null;
    },
  };
}

/** A device context for a signed-out person's segment: their id; clock state is never persisted over the current one. */
export function segmentDevice(current: Device, seg: Segment, db: LocalDb): Device {
  const hlc = new HlcSource(seg.deviceId, current.clock, undefined, current.hlc.offset);
  return {
    db,
    id: seg.deviceId,
    hlc,
    clock: current.clock,
    random: current.random,
    newId: current.newId,
    persistClock: async () => {},
  };
}

export interface QueueRouterOptions {
  db: LocalDb;
  segments: SegmentStore;
  vault: TokenVault;
  /** the signed-in person's uploader, or null when nobody is signed in */
  current: () => { uploader: Uploader; device: Device } | null;
  /** a device for segment uploads when nobody is signed in (the store's device context) */
  baseDevice: () => Device | null;
  api: (token: string) => SyncApi;
  appVersion?: string;
  /** a segment fully sent: the app tells the server (revokes that kept session) */
  onSegmentDone?: (seg: Segment, token: string | null) => Promise<void>;
}

export class QueueRouter {
  private readonly o: QueueRouterOptions;
  constructor(o: QueueRouterOptions) {
    this.o = o;
  }

  // @relation(US-242, scope=range_start)
  /** Close a person's part of the queue at sign-out ("Sign out anyway"). Returns null when nothing is queued. */
  async closeSegment(o: {
    deviceId: string;
    token: string | null;
    label: string;
    tokenKey: string;
    held?: boolean;
  }): Promise<Segment | null> {
    const upTo = await maxCrudId(this.o.db);
    const segs = await this.o.segments.load();
    const from = segs.length ? Math.max(...segs.map((s) => s.upTo)) : 0;
    if (upTo <= from) return null;
    const seg: Segment = {
      upTo,
      deviceId: o.deviceId,
      tokenKey: o.tokenKey,
      label: o.label,
      ...(o.held ? { held: true } : {}),
    };
    if (o.token) await this.o.vault.set(o.tokenKey, o.token);
    await this.o.segments.save([...segs, seg]);
    return seg;
  }
  // @relation(US-242, scope=range_end)

  /** Per-person unsent leads: the segments of signed-out people, then the current person. */
  async pendingByPerson(): Promise<{ label: string; pending: number; current: boolean }[]> {
    const segs = (await this.o.segments.load()).sort((a, b) => a.upTo - b.upTo);
    const out: { label: string; pending: number; current: boolean }[] = [];
    let from = 0;
    for (const s of segs) {
      out.push({ label: s.label, pending: await pendingLeads(this.o.db, { from, to: s.upTo }), current: false });
      from = s.upTo;
    }
    out.push({
      label: "",
      pending: await pendingLeads(this.o.db, { from, to: Number.MAX_SAFE_INTEGER }),
      current: true,
    });
    return out.filter((x) => x.current || x.pending > 0);
  }

  /** Upload one batch, as its owner. Null when there is nothing this phone may send now. */
  async uploadOnce(): Promise<UploadResult | null> {
    const segs = (await this.o.segments.load()).sort((a, b) => a.upTo - b.upTo);
    const head = await this.o.db.getCrudBatch(1);
    const headId = head?.crud[0]?.clientId ?? Number.POSITIVE_INFINITY;
    // segments the queue has moved past are done
    const done = segs.filter((s) => s.upTo < headId);
    if (done.length) {
      for (const s of done) {
        const tok = await this.o.vault.get(s.tokenKey);
        await this.o.onSegmentDone?.(s, tok).catch(() => {});
        await this.o.vault.delete(s.tokenKey);
      }
      await this.o.segments.save(segs.filter((s) => s.upTo >= headId));
    }
    if (!head) return null;
    const seg = segs.find((s) => s.upTo >= headId);
    if (!seg) {
      const cur = this.o.current();
      return cur ? cur.uploader.uploadOnce() : null;
    }
    const db = boundedDb(this.o.db, seg.upTo);
    if (seg.held) return this.hold(db, seg);
    const token = await this.o.vault.get(seg.tokenKey);
    const base = this.o.current()?.device ?? this.o.baseDevice();
    if (!base) return null;
    // the keystore lost the token (reinstall): hold the entries for that person, never a "server refusal"
    if (!token) return this.holdSegment(seg, db);
    const u = new Uploader(segmentDevice(base, seg, db), this.o.api(token), { appVersion: this.o.appVersion });
    try {
      return await u.uploadOnce();
    } catch (e) {
      // @relation(US-242, scope=range_start)
      // the kept session is gone (signed out elsewhere, removed past the grace): it cannot become valid again.
      // Hold the entries as that person's; they go out as them after their next sign-in.
      if (e instanceof UploadDeferred && e.cause instanceof HttpError && e.cause.status === 401)
        return this.holdSegment(seg, db);
      // @relation(US-242, scope=range_end)
      throw e;
    }
  }

  /** Turn a kept segment into a held one (its token is useless now) and hold its first batch. */
  private async holdSegment(seg: Segment, db: LocalDb): Promise<UploadResult | null> {
    const segs = await this.o.segments.load();
    await this.o.segments.save(
      segs.map((s) => (s.tokenKey === seg.tokenKey && s.upTo === seg.upTo ? { ...s, held: true } : s)),
    );
    await this.o.vault.delete(seg.tokenKey).catch(() => {});
    return this.hold(db, { ...seg, held: true });
  }

  /** move a held person's entries into sync_issues as theirs (payload kept), so the queue moves on */
  private async hold(db: LocalDb, seg: Segment): Promise<UploadResult | null> {
    const b = await db.getCrudBatch(100);
    if (!b) return null;
    const at = new Date().toISOString();
    await this.o.db.writeTransaction(async (tx) => {
      for (const e of b.crud) {
        const m = crudToMutation(e);
        if (!m) continue;
        await tx.execute("DELETE FROM sync_issues WHERE id = ?", [m.mutation_id]);
        await tx.execute(
          "INSERT INTO sync_issues (id, lead_id, code, reason, payload, at) VALUES (?, ?, 'held', ?, ?, ?)",
          [m.mutation_id, m.id, seg.label, JSON.stringify(m), at],
        );
      }
    });
    await b.complete();
    return { sent: 0, applied: 0, rejected: [], conflicts: 0, haveMore: b.haveMore };
  }

  /** Send everything this phone may send now (Send now, drain before sign-out). Stops at a deferral. */
  async drain(maxBatches = 1000): Promise<{ sent: number; deferred: UploadDeferred | null }> {
    let sent = 0;
    for (let i = 0; i < maxBatches; i++) {
      try {
        const r = await this.uploadOnce();
        if (!r) break;
        sent += r.sent;
      } catch (e) {
        if (e instanceof UploadDeferred) return { sent, deferred: e };
        throw e;
      }
    }
    return { sent, deferred: null };
  }
}

/** the person signed in again: their held leads go back into the queue as fresh writes (uploaded as them). */
export async function releaseHeld(repo: LeadRepo, label: string): Promise<number> {
  const rows = await repo.device.db.getAll<{ lead_id: string }>(
    "SELECT DISTINCT lead_id FROM sync_issues WHERE code = 'held' AND reason = ?",
    [label],
  );
  let n = 0;
  for (const r of rows) {
    // the local row may still carry the same values (an update then records no change): re-create it in full
    await repo.device.db.execute("DELETE FROM leads WHERE id = ?", [r.lead_id]);
    if (await retryParked(repo, r.lead_id)) n++;
  }
  return n;
}

/**
 * before a new device identity takes over the store (another person, or the same person on a new session),
 * queue entries the old identity wrote that no segment covers yet (writes after a 401 sign-out: a delete committed
 * later, a late on-device update) are held for the old person. Sent with the new device they would carry the old
 * device's clocks and be refused by the server ("every HLC must carry this device's id"), or worse, be attributed to
 * the next person. Null when nothing is left over.
 */
export function holdLeftovers(router: QueueRouter, o: { deviceId: string; label: string }): Promise<Segment | null> {
  return router.closeSegment({
    deviceId: o.deviceId,
    token: null,
    label: o.label,
    tokenKey: `leadfair.token.held.${Date.now()}`,
    held: true,
  });
}
