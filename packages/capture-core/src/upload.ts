// Upload path of the device (SPEC-01, SPEC-05): queued local writes -> per-field patches ->
// POST /api/sync/mutations. The PowerSync connector calls `uploadOnce` from its uploadData hook;
// the chaos harness calls it directly with an injected network.
//
// Rules:
// - Entries leave the queue only after the server answered for them (batch.complete()).
// - A retryable failure (network, 5xx, 429, retryable rejection) keeps the whole batch queued and
//   is retried with exponential backoff + full jitter.
// - A permanent rejection is kept locally in `sync_issues` with its payload, then the entry is
//   completed, so a bad record never blocks the queue and is never silently lost.
// - Clock skew: every response carries the server time; the device updates its offset. If the
//   server refuses HLCs from the future, the device re-stamps them with the corrected clock once.
import {
  MAX_BATCH,
  MAX_BATCH_BYTES,
  estimateOffset,
  nextOffset,
  type Mutation,
  type MutationBatch,
  type MutationResponse,
  type Rejected,
} from "@leadfair/sync-core";
import type { Device } from "./device.ts";
import type { CrudEntry } from "./localdb.ts";
import { parseJson, type EditMeta } from "./repo.ts";
import { handoverCrudToMutation } from "./handover.ts";
import { helpCrudToMutation } from "./help.ts";
import { parseMentions } from "./notes.ts";
import { CONTACT_COLUMNS, JSON_COLUMNS, SCALAR_COLUMNS } from "./schema.ts";

/** Network seam. Throw HttpError for HTTP failures; any other throw counts as a network failure. */
export interface SyncApi {
  postMutations(batch: MutationBatch): Promise<MutationResponse>;
}

export class HttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
  get retryable() {
    return this.status === 401 || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

// @relation(REQ-F-039, scope=range_start)
/** The server refused the device as remotely wiped: the app clears its local store. */
export class DeviceWiped extends Error {}
// @relation(REQ-F-039, scope=range_end)

interface Issue {
  id: string;
  leadId: string;
  code: string;
  reason: string;
  payload: unknown;
}

/** Raised when the batch stays queued; the caller waits `delayMs` and tries again. */
export class UploadDeferred extends Error {
  readonly delayMs: number;
  readonly cause?: unknown;
  constructor(message: string, delayMs: number, cause?: unknown) {
    super(message);
    this.delayMs = delayMs;
    this.cause = cause;
  }
}

const PATH_OF: Record<string, string> = {
  ...SCALAR_COLUMNS,
  ...Object.fromEntries(Object.entries(CONTACT_COLUMNS).map(([c, k]) => [c, `contact.${k}`])),
};

/**
 * One CRUD entry -> one mutation. The entry's `edit_meta` names exactly the paths this write
 * changed and their HLCs; values come from the entry's column data.
 */
export function crudToMutation(e: CrudEntry): Mutation | null {
  if (e.table === "note_entries") return noteCrudToMutation(e);
  if (e.table === "handovers") return handoverCrudToMutation(e);
  if (e.table === "help_requests") return helpCrudToMutation(e);
  if (e.table !== "leads" || e.op === "DELETE") return null; // deletes are tombstones (deleted_at)
  const data = e.opData ?? {};
  const meta = parseJson<EditMeta | null>(data.edit_meta as string | undefined, null);
  if (!meta?.m || !meta.c) return null;
  const answers =
    data.answers === undefined ? undefined : parseJson<Record<string, unknown>>(data.answers as string | null, {});
  const patches: Mutation["patches"] = [];
  for (const [path, hlc] of Object.entries(meta.c).sort(([a], [b]) => (a < b ? -1 : 1))) {
    let value: unknown;
    if (path.startsWith("answers.")) {
      if (answers === undefined) continue; // answers column unchanged in this entry
      value = answers[path.slice(8)] ?? null;
    } else {
      const col = Object.keys(PATH_OF).find((c) => PATH_OF[c] === path);
      if (!col || !(col in data)) continue;
      const raw = data[col];
      value = JSON_COLUMNS.has(col) ? parseJson(raw as string | null, null) : (raw ?? null);
    }
    patches.push({ path, value, hlc, base: meta.b?.[path] ?? null });
  }
  if (!patches.length) return null;
  return { mutation_id: meta.m, entity: "lead", id: e.id, patches };
}

const NOTE_COLUMN: Record<string, string> = {
  leadId: "lead_id",
  createdAt: "created_at",
  body: "body",
  mentions: "mentions",
};

/**
 * A note_entries CRUD entry -> one `entity: "note_entry"` mutation (sync contract §4). The paths
 * and clocks come from `edit_meta`; leadId/createdAt/body from the columns, deletedAt/visibility from
 * `edit_meta.v`. The local DELETE that follows a tombstone is not sent (the PATCH before it carries it).
 */
export function noteCrudToMutation(e: CrudEntry): Mutation | null {
  if (e.op === "DELETE") return null;
  const data = e.opData ?? {};
  const meta = parseJson<EditMeta | null>(data.edit_meta as string | undefined, null);
  if (!meta?.m || !meta.c) return null;
  const patches: Mutation["patches"] = [];
  for (const [path, hlc] of Object.entries(meta.c).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const col = NOTE_COLUMN[path];
    let value: unknown;
    if (col) {
      if (!(col in data)) continue;
      value = col === "mentions" ? parseMentions(data[col] as string | null) : (data[col] ?? null);
    } else if (meta.v && path in meta.v) value = meta.v[path];
    else continue;
    patches.push({ path, value, hlc, base: meta.b?.[path] ?? null });
  }
  if (!patches.length) return null;
  return { mutation_id: meta.m, entity: "note_entry", id: e.id, patches };
}

/** Exponential backoff with full jitter (SPEC-01): delay in [0, min(max, base * 2^n)). */
export class Backoff {
  private n = 0;
  private readonly base: number;
  private readonly max: number;
  private readonly random: () => number;
  constructor(o: { baseMs?: number; maxMs?: number; random?: () => number } = {}) {
    this.base = o.baseMs ?? 1000;
    this.max = o.maxMs ?? 60_000;
    this.random = o.random ?? Math.random;
  }
  next(): number {
    const cap = Math.min(this.max, this.base * 2 ** this.n);
    this.n = Math.min(this.n + 1, 30);
    return Math.floor(this.random() * cap);
  }
  reset() {
    this.n = 0;
  }
  get attempts() {
    return this.n;
  }
}

export interface UploadResult {
  sent: number;
  applied: number;
  rejected: Rejected[];
  conflicts: number;
  haveMore: boolean;
}

export interface UploaderOptions {
  appVersion?: string;
  backoff?: Backoff;
  maxBatch?: number;
  maxBytes?: number;
  /** ids currently on the wire (drives the "Syncing" pill) */
  onUploading?: (ids: Set<string>) => void;
}

export class Uploader {
  readonly device: Device;
  readonly api: SyncApi;
  readonly backoff: Backoff;
  private readonly o: UploaderOptions;

  constructor(device: Device, api: SyncApi, o: UploaderOptions = {}) {
    this.device = device;
    this.api = api;
    this.backoff = o.backoff ?? new Backoff();
    this.o = o;
  }

  /** Upload one batch. Returns null when the queue is empty. Throws UploadDeferred to retry later. */
  async uploadOnce(): Promise<UploadResult | null> {
    const db = this.device.db;
    const limit = this.o.maxBatch ?? MAX_BATCH;
    let batch = await db.getCrudBatch(limit);
    if (!batch) return null;
    let mutations = batch.crud.map(crudToMutation);
    // Keep the request under the byte budget: re-fetch a shorter prefix (at least one entry).
    const budget = this.o.maxBytes ?? MAX_BATCH_BYTES;
    let size = 0;
    let fit = 0;
    for (const m of mutations) {
      size += m ? JSON.stringify(m).length : 0;
      if (size > budget && fit > 0) break;
      fit++;
    }
    if (fit < batch.crud.length) {
      batch = (await db.getCrudBatch(fit))!;
      mutations = batch.crud.map(crudToMutation);
    }
    const toSend = mutations.filter((m): m is Mutation => m !== null);
    if (!toSend.length) {
      await batch.complete();
      return { sent: 0, applied: 0, rejected: [], conflicts: 0, haveMore: batch.haveMore };
    }
    this.o.onUploading?.(new Set(toSend.map((m) => m.id)));
    try {
      let res = await this.send(toSend);
      if (res.rejected.some((r) => r.code === "clock_skew")) {
        // The offset was just updated from this response. Re-stamp every mutation the server
        // deferred (the skewed ones and the later edits of the same leads), in their original
        // order, and resend once.
        const ids = new Set(res.rejected.filter((r) => r.retryable).map((r) => r.mutation_id));
        this.device.hlc.rebase();
        const restamped = toSend
          .filter((m) => ids.has(m.mutation_id))
          .map((m) => ({ ...m, patches: m.patches.map((p) => ({ ...p, hlc: this.device.hlc.now() })) }));
        await this.device.persistClock();
        const again = await this.send(restamped);
        res = {
          ...again,
          applied: [...res.applied, ...again.applied],
          rejected: [...res.rejected.filter((r) => !ids.has(r.mutation_id)), ...again.rejected],
        };
      }
      const retry = res.rejected.filter((r) => r.retryable);
      if (retry.length)
        throw new UploadDeferred(
          `${retry.length} mutations deferred by the server (${retry[0]!.code})`,
          this.backoff.next(),
        );
      const byId = new Map(toSend.map((m) => [m.mutation_id, m]));
      const at = new Date(this.device.hlc.physical()).toISOString();
      const issues: Issue[] = res.rejected
        .filter((r) => !r.retryable)
        .map((r) => ({
          id: r.mutation_id,
          leadId: r.id,
          code: r.code,
          reason: r.reason,
          payload: byId.get(r.mutation_id) ?? null,
        }));
      // Patches the server refused one by one are surfaced too, never dropped silently.
      for (const a of res.applied) {
        a.dropped.forEach((d, i) => {
          const m = byId.get(a.mutation_id);
          issues.push({
            id: `${a.mutation_id}:${i}`,
            leadId: a.id,
            code: `dropped:${d.code}`,
            reason: d.reason,
            payload: m ? { ...m, patches: m.patches.filter((p) => p.path === d.path) } : null,
          });
        });
        const m = byId.get(a.mutation_id);
        if (m) for (const p of m.patches) this.device.hlc.confirm(p.hlc);
      }
      await this.recordIssues(issues, at);
      await batch.complete();
      this.backoff.reset();
      return {
        sent: toSend.length,
        applied: res.applied.length,
        rejected: res.rejected,
        conflicts: res.applied.reduce((n, a) => n + a.conflicts, 0),
        haveMore: batch.haveMore,
      };
    } catch (e) {
      if (e instanceof UploadDeferred) throw e;
      if (e instanceof HttpError && e.status === 410) throw new DeviceWiped("the device was wiped by an admin");
      if (e instanceof HttpError && !e.retryable) {
        // 400/403/413 for the whole request: keep every mutation as an issue, unblock the queue.
        await this.recordIssues(
          toSend.map((m) => ({
            id: m.mutation_id,
            leadId: m.id,
            code: `http_${e.status}`,
            reason: e.message,
            payload: m,
          })),
          new Date(this.device.hlc.physical()).toISOString(),
        );
        await batch.complete();
        return { sent: toSend.length, applied: 0, rejected: [], conflicts: 0, haveMore: batch.haveMore };
      }
      const delay = Math.max(e instanceof HttpError && e.retryAfterMs ? e.retryAfterMs : 0, this.backoff.next());
      throw new UploadDeferred(`upload failed: ${(e as Error).message}`, delay, e);
    } finally {
      this.o.onUploading?.(new Set());
    }
  }

  /**
   * Idempotent: an app kill between this transaction and batch.complete() just rewrites the same
   * rows on the next try, so the queue never locks up.
   */
  private async recordIssues(issues: Issue[], at: string) {
    if (!issues.length) return;
    await this.device.db.writeTransaction(async (tx) => {
      for (const i of issues) {
        await tx.execute("DELETE FROM sync_issues WHERE id = ?", [i.id]);
        await tx.execute("INSERT INTO sync_issues (id, lead_id, code, reason, payload, at) VALUES (?, ?, ?, ?, ?, ?)", [
          i.id,
          i.leadId,
          i.code,
          i.reason,
          JSON.stringify(i.payload),
          at,
        ]);
      }
    });
  }

  /** Drain the queue until it is empty or an upload is deferred. */
  async drain(maxBatches = 1000): Promise<UploadResult[]> {
    const out: UploadResult[] = [];
    for (let i = 0; i < maxBatches; i++) {
      const r = await this.uploadOnce();
      if (!r) break;
      out.push(r);
    }
    return out;
  }

  private async send(mutations: Mutation[]): Promise<MutationResponse> {
    const dev = this.device;
    const sentAt = dev.clock.now();
    const res = await this.api.postMutations({
      device_id: dev.id,
      ...(this.o.appVersion ? { app_version: this.o.appVersion } : {}),
      client_time: dev.hlc.physical(),
      mutations,
    });
    const receivedAt = dev.clock.now();
    dev.hlc.setOffset(nextOffset(dev.hlc.offset, estimateOffset(res.server_time, sentAt, receivedAt)));
    dev.hlc.receive(res.hlc);
    await dev.persistClock();
    return res;
  }
}

// @relation(REQ-NF-047, scope=range_start)
/** Measure the clock offset from any server response (login, token fetch): */
export async function syncClock(
  device: Device,
  serverTimeMs: number,
  sentAt: number,
  receivedAt: number,
): Promise<void> {
  device.hlc.setOffset(nextOffset(device.hlc.offset, estimateOffset(serverTimeMs, sentAt, receivedAt)));
  await device.persistClock();
}
// @relation(REQ-NF-047, scope=range_end)
