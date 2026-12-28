// In-memory sync server for the chaos harness and unit tests. It runs the same batch function as
// the API (`applyBatchCore` from @leadfair/sync-core: same order of checks, same merge), with an
// in-memory store, and produces checkpoints with the columns the PowerSync sync rules select.
// Auth/RLS are out of scope here (integration tests cover them against Postgres); `authorize` and
// `persistHook` let tests inject refusals and failures.
import {
  HlcSource,
  applyBatchCore,
  type BatchStore,
  type Clock,
  type Mutation,
  type MutationBatch,
  type MutationResponse,
  type ServerLeadRecord,
  type Applied,
  type Rejected,
  type RejectCode,
} from "@leadfair/sync-core";
import type { Questionnaire } from "@leadfair/domain";
import { score } from "@leadfair/questionnaire-engine";
import { CONTACT_COLUMNS } from "../schema.ts";
import type { SyncApi } from "../upload.ts";

export interface ConflictEntry {
  id: string;
  path: string;
  value: unknown;
  hlc: string;
  winner: string;
  side: string;
}

export class MemoryServer {
  readonly records = new Map<string, ServerLeadRecord>();
  readonly conflictLog: ConflictEntry[] = [];
  readonly seen = new Map<string, { applied?: Applied; rejected?: Rejected }>();
  readonly hlc: HlcSource;
  readonly clock: Clock;
  /** every mutation that was applied, in order (for harness invariants) */
  readonly received: { deviceId: string; m: Mutation }[] = [];
  requests = 0;
  /** CRM state per lead (server-only; set by markInCrm) */
  readonly crm = new Map<string, string>();
  private readonly questionnaire: Questionnaire | null;
  private readonly tenantId: string;

  constructor(o: { clock: Clock; questionnaire?: Questionnaire; tenantId?: string }) {
    this.clock = o.clock;
    this.hlc = new HlcSource("server", o.clock);
    this.questionnaire = o.questionnaire ?? null;
    this.tenantId = o.tenantId ?? "00000000-0000-4000-8000-000000000001";
  }

  /** test hook: refuse some mutations like the API's scope check would */
  authorize: (a: {
    existing: ServerLeadRecord | null;
    eventId: string;
  }) => { code: RejectCode; reason: string; retryable: boolean } | null = () => null;
  /** test hook: throw inside persist (a poison mutation) */
  persistHook: (m: Mutation) => void = () => {};

  async handle(batch: MutationBatch): Promise<MutationResponse> {
    this.requests++;
    const pending: { m: Mutation; rec: ServerLeadRecord; lost: ConflictEntry[] }[] = [];
    const store: BatchStore = {
      lock: async () => {},
      seen: async (id) => this.seen.get(id) ?? null,
      load: async (id) => this.records.get(id) ?? null,
      authorize: async (a) => this.authorize(a),
      persist: async (m, out) => {
        this.persistHook(m);
        pending.push({
          m,
          rec: out.record,
          lost: out.lost.map((l) => ({
            id: m.id,
            path: l.path,
            value: l.value,
            hlc: l.hlc,
            winner: l.winner,
            side: l.side,
          })),
        });
        this.records.set(m.id, out.record);
        this.conflictLog.push(...pending[pending.length - 1]!.lost);
        this.received.push({ deviceId: batch.device_id, m });
        return {
          mutation_id: m.mutation_id,
          id: m.id,
          version: out.record.version,
          created: out.created,
          conflicts: out.lost.length,
          dropped: out.dropped,
          replayed: false,
        };
      },
      remember: async (id, _lead, r) => {
        this.seen.set(id, r);
      },
      isolate: async (fn) => {
        // snapshot/restore = the API's SAVEPOINT
        const records = new Map(this.records);
        const conflicts = this.conflictLog.length;
        const received = this.received.length;
        try {
          return await fn();
        } catch (e) {
          this.records.clear();
          for (const [k, v] of records) this.records.set(k, v);
          this.conflictLog.length = conflicts;
          this.received.length = received;
          throw e;
        }
      },
    };
    const res = await applyBatchCore(store, batch, { nowMs: this.clock.now() });
    return { ...res, server_time: this.clock.now(), hlc: this.hlc.now() };
  }

  /** Simulate the CRM push confirming a lead (server-only field, flows down to devices). */
  markInCrm(id: string) {
    const r = this.records.get(id);
    if (!r) return;
    this.records.set(id, { ...r, lead: { ...r.lead, status: "synced" }, version: r.version + 1 });
    this.crm.set(id, "synced");
  }

  /** Rows of the device's buckets, shaped like the sync rules' SELECT (tombstoned leads leave the bucket). */
  checkpoint(): Record<string, unknown>[] {
    const rows: Record<string, unknown>[] = [];
    for (const [id, r] of this.records) {
      const l = r.lead;
      if (l.deletedAt) continue;
      const row: Record<string, unknown> = {
        id,
        tenant_id: this.tenantId,
        event_id: l.eventId,
        status: l.status,
        source: l.source,
        captured_by: l.capturedBy,
        captured_at: l.capturedAt,
        completed_at: l.completedAt ?? null,
        deleted_at: null,
        consent: l.consent ? JSON.stringify(l.consent) : null,
        notes: l.notes ?? null,
        raw_qr: l.rawQr ?? null,
        answers: JSON.stringify(l.answers),
        score: this.questionnaire ? score(this.questionnaire, l).score : null,
        crm_status: this.crm.get(id) ?? "pending",
        conflicts: r.conflicts,
        field_hlc: JSON.stringify(r.clocks),
      };
      for (const [col, key] of Object.entries(CONTACT_COLUMNS)) row[col] = l.contact[key] ?? null;
      rows.push(row);
    }
    return rows.sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
  }

  /** A SyncApi bound to this server without any network faults. */
  api(): SyncApi {
    return { postMutations: async (b) => structuredClone(await this.handle(structuredClone(b))) };
  }
}
