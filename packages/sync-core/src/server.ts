// Server-side apply of one lead mutation (SPEC-05 "Apply", steps 2-4), as a pure function.
// The API wraps it with auth/RLS, row locking, persistence, audit and outbox (step 1 and 5); the
// chaos harness wraps it with an in-memory store. Same code, so the harness tests the real rules.
import { decodeHlc, isTooFarAhead } from "./hlc.ts";
import { LEAD_SPEC, deriveStatus, leadState, unflattenLead, type LeadStatus, type StoredLead } from "./lead.ts";
import { applyPatches, DuplicatePath, MissingCreateFields, type DroppedPatch, type LostWrite } from "./merge.ts";
import { hasNul, Mutation, type Applied, type MutationEnvelope, type Rejected, type RejectCode } from "./mutation.ts";
import { hlcNode, isHlc } from "./hlc.ts";
import { applyNoteMutation, type NoteApplyOutcome, type ServerNoteRecord } from "./notes.ts";

export interface ServerLeadRecord {
  lead: StoredLead;
  /** path -> HLC of the stored value (field_clock) */
  clocks: Record<string, string>;
  version: number;
  // @relation(REQ-F-037, scope=range_start)
  /** number of conflicts recorded on this lead (flag) */
  conflicts: number;
  // @relation(REQ-F-037, scope=range_end)
}

export type ApplyOutcome =
  | { kind: "rejected"; code: RejectCode; reason: string; retryable: boolean }
  | {
      kind: "applied";
      record: ServerLeadRecord;
      created: boolean;
      changed: string[];
      lost: LostWrite[];
      dropped: DroppedPatch[];
      /** previous and new status when it changed */
      status: { from: LeadStatus | null; to: LeadStatus } | null;
      /** the max HLC seen in this mutation (merged into the server clock) */
      maxHlc: string;
    };

export function applyLeadMutation(
  rec: ServerLeadRecord | null,
  m: Mutation,
  o: { writer: string; nowMs: number },
): ApplyOutcome {
  const ahead = m.patches.find((p) => isTooFarAhead(p.hlc, o.nowMs));
  if (ahead) {
    return {
      kind: "rejected",
      code: "clock_skew",
      reason: `hlc ${Math.round((decodeHlc(ahead.hlc).wall - o.nowMs) / 1000)} s ahead of server time`,
      retryable: true,
    };
  }
  const before = leadState(rec?.lead ?? null, rec?.clocks ?? {});
  let r;
  try {
    r = applyPatches(LEAD_SPEC, before, m.patches, { writer: o.writer, actor: "device" });
  } catch (e) {
    if (e instanceof MissingCreateFields)
      return { kind: "rejected", code: "missing_create_fields", reason: e.message, retryable: false };
    if (e instanceof DuplicatePath) return { kind: "rejected", code: "invalid", reason: e.message, retryable: false };
    throw e;
  }
  const prevStatus = rec?.lead.status ?? null;
  const status = deriveStatus(prevStatus ?? undefined, r.state.values);
  r.state.values.status = status;
  const lead = unflattenLead(m.id, r.state.values);
  const changedSomething = r.changed.length > 0 || r.lost.length > 0 || status !== prevStatus;
  const record: ServerLeadRecord = {
    lead,
    clocks: r.state.clocks,
    version: (rec?.version ?? 0) + (changedSomething ? 1 : 0),
    conflicts: (rec?.conflicts ?? 0) + r.lost.length,
  };
  const maxHlc = m.patches
    .map((p) => p.hlc)
    .sort()
    .at(-1)!;
  return {
    kind: "applied",
    record,
    created: r.created,
    changed: r.changed,
    lost: r.lost,
    dropped: r.dropped,
    status: status !== prevStatus ? { from: prevStatus, to: status } : null,
    maxHlc,
  };
}

// ---------------------------------------------------------------- the batch (SPEC-05 "Apply")

export type Refusal = { code: RejectCode; reason: string; retryable: boolean };

/** The note log (entity "note_entry"). Optional: a store without it rejects note mutations. */
export interface NoteStore {
  load(noteId: string): Promise<ServerNoteRecord | null>;
  /** null = allowed. `leadId` = the conversation of the existing entry, or the one the create names */
  authorize(a: { existing: ServerNoteRecord | null; leadId: string }): Promise<Refusal | null>;
  /** the verified author for a new entry (principal ref) */
  author(): string;
  persist(
    m: Mutation,
    out: Extract<NoteApplyOutcome, { kind: "applied" }>,
    existing: ServerNoteRecord | null,
  ): Promise<Applied>;
}

/**
 * 1.6: hand a conversation to a colleague (entity "handover", `id` = the conversation). Optional: a store
 * without it rejects hand-overs. `apply` authorises (scope, ownership, the new owner's right to own), sets the owner,
 * writes the note entry and the audit, all inside the mutation's savepoint; a refusal comes back instead.
 */
export interface HandoverStore {
  apply(m: Mutation, h: HandoverInput): Promise<Applied | Refusal>;
}
export interface HandoverInput {
  toUserId: string;
  note: string | null;
  noteId: string | null;
  /** the hand-over's clock (the note entry's order key) */
  hlc: string;
}

/** The paths of a hand-over mutation, validated (null = invalid, with the reason). */
export function parseHandover(m: Mutation): HandoverInput | { invalid: string } {
  const get = (path: string) => m.patches.find((p) => p.path === path);
  const known = new Set(["toUserId", "note", "noteId"]);
  const odd = m.patches.find((p) => !known.has(p.path));
  if (odd) return { invalid: `unknown hand-over path ${odd.path}` };
  const to = get("toUserId");
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!to || typeof to.value !== "string" || !uuid.test(to.value)) return { invalid: "toUserId must be a user id" };
  const noteRaw = get("note")?.value ?? null;
  if (noteRaw !== null && typeof noteRaw !== "string") return { invalid: "note must be text" };
  const note = typeof noteRaw === "string" && noteRaw.trim() ? noteRaw.trim() : null;
  if (note && note.length > 5000) return { invalid: "note longer than 5000 characters" };
  const noteIdRaw = get("noteId")?.value ?? null;
  if (noteIdRaw !== null && (typeof noteIdRaw !== "string" || !uuid.test(noteIdRaw)))
    return { invalid: "noteId must be a uuid" };
  if (note && !noteIdRaw) return { invalid: "a note needs its noteId" };
  return {
    toUserId: to.value.toLowerCase(),
    note,
    noteId: note ? (noteIdRaw as string).toLowerCase() : null,
    hlc: m.patches
      .map((p) => p.hlc)
      .sort()
      .at(-1)!,
  };
}

/** A simple entity applied as one unit (help requests and answers): authorise + write inside the savepoint. */
export interface SimpleEntityStore {
  apply(m: Mutation): Promise<Applied | Refusal>;
}

/** Persistence and authorisation hooks; the API implements them over Postgres, tests in memory. */
export interface BatchStore {
  simple?: Partial<Record<"help_request" | "help_answer", SimpleEntityStore>>;
  notes?: NoteStore;
  handovers?: HandoverStore;
  /** stored answer for an already processed mutation (idempotency) */
  seen(mutationId: string): Promise<{ applied?: Applied; rejected?: Rejected } | null>;
  /** serialise work on one lead (also before it exists); held until the batch ends */
  lock(leadId: string): Promise<void>;
  load(leadId: string): Promise<ServerLeadRecord | null>;
  /** null = allowed; otherwise a rejection. Called before the merge (existing lead or the create's event) and after it (merged event) */
  authorize(a: {
    existing: ServerLeadRecord | null;
    eventId: string;
    phase: "pre" | "post";
  }): Promise<{ code: RejectCode; reason: string; retryable: boolean } | null>;
  /**
   * Optional check of the merged record before it is stored (an ending login may not
   * create conversations captured after its access ended). null = allowed; a refusal is not remembered.
   */
  admit?(
    out: Extract<ApplyOutcome, { kind: "applied" }>,
    existing: ServerLeadRecord | null,
  ): Promise<{ code: RejectCode; reason: string; retryable: boolean } | null>;
  persist(
    m: Mutation,
    out: Extract<ApplyOutcome, { kind: "applied" }>,
    existing: ServerLeadRecord | null,
  ): Promise<Applied>;
  /** store the answer for replays */
  remember(
    mutationId: string,
    leadId: string,
    result: { applied?: Applied; rejected?: Rejected },
    entity?: Mutation["entity"],
  ): Promise<void>;
  /** run fn atomically (Postgres: SAVEPOINT); on a throw the store is unchanged and the error is rethrown */
  isolate<T>(fn: () => Promise<T>): Promise<T>;
}

const idOf = (raw: unknown, k: string) => {
  const v = raw && typeof raw === "object" ? (raw as Record<string, unknown>)[k] : undefined;
  return typeof v === "string" ? v.slice(0, 64) : "unknown";
};

/**
 * Apply one device batch in order. Rules, in this order for every mutation:
 *   1 schema (per mutation; a bad one is rejected as `invalid`, the rest continue)
 *   2 idempotency (replay the stored answer)
 *   3 the HLCs must be this device's (node = device_id; "server" is reserved)
 *   4 a lead deferred earlier in this batch stays deferred (keeps the device's order)
 *   5 clock skew BEFORE existence, so edits after a skewed create are deferred, not lost
 *   6 lock + load, authorise (scope, ownership), merge, authorise the merged event, persist
 * Any unexpected error inside 6 rolls back that mutation only and rejects it as `invalid`.
 */
export async function applyBatchCore(
  store: BatchStore,
  batch: Pick<MutationEnvelope, "device_id" | "mutations">,
  o: { nowMs: number; onError?: (e: unknown, m: Mutation) => void },
): Promise<{ applied: Applied[]; rejected: Rejected[] }> {
  const applied: Applied[] = [];
  const rejected: Rejected[] = [];
  const deferred = new Set<string>();
  /** leads whose create was refused in this batch: their later mutations share the refusal */
  const refusedCreates = new Map<string, { code: RejectCode; reason: string; keep: boolean }>();
  const reject = async (r: Rejected, keep: boolean, isCreate = false, entity: Mutation["entity"] = "lead") => {
    rejected.push(r);
    if (r.retryable) deferred.add(r.id);
    else if (isCreate) refusedCreates.set(r.id, { code: r.code, reason: r.reason, keep });
    if (keep) await store.remember(r.mutation_id, r.id, { rejected: r }, entity);
  };
  for (const raw of batch.mutations) {
    const parsed = Mutation.safeParse(raw);
    if (!parsed.success || hasNul(parsed.data.patches)) {
      // not remembered: the mutation id itself may be garbage
      rejected.push({
        mutation_id: idOf(raw, "mutation_id"),
        id: idOf(raw, "id"),
        code: "invalid",
        reason: parsed.success
          ? "a value contains a NUL character"
          : `invalid mutation: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`,
        retryable: false,
      });
      continue;
    }
    const m = parsed.data;
    await store.lock(m.id);
    const prior = await store.seen(m.mutation_id);
    if (prior) {
      if (prior.applied) applied.push({ ...prior.applied, replayed: true });
      else if (prior.rejected) rejected.push(prior.rejected);
      continue;
    }
    if (batch.device_id === "server" || m.patches.some((p) => !isHlc(p.hlc) || hlcNode(p.hlc) !== batch.device_id)) {
      await reject(
        {
          mutation_id: m.mutation_id,
          id: m.id,
          code: "invalid",
          reason: "every HLC must carry this device's id",
          retryable: false,
        },
        true,
      );
      continue;
    }
    if (m.entity === "note_entry") {
      await applyNote(store, m, batch.device_id, o, { deferred, refusedCreates, applied, reject });
      continue;
    }
    if (m.entity === "handover") {
      await applyHandover(store, m, o, { deferred, refusedCreates, applied, reject });
      continue;
    }
    if (m.entity === "help_request" || m.entity === "help_answer") {
      await applySimple(store, m, o, { applied, reject });
      continue;
    }
    const refusedCreate = refusedCreates.get(m.id);
    if (refusedCreate) {
      await reject(
        {
          mutation_id: m.mutation_id,
          id: m.id,
          code: refusedCreate.code,
          reason: `the lead's create was refused: ${refusedCreate.reason}`,
          retryable: false,
        },
        refusedCreate.keep,
      );
      continue;
    }
    if (deferred.has(m.id)) {
      await reject(
        {
          mutation_id: m.mutation_id,
          id: m.id,
          code: "deferred",
          reason: "an earlier change of this lead was deferred",
          retryable: true,
        },
        false,
      );
      continue;
    }
    const ahead = m.patches.find((p) => isTooFarAhead(p.hlc, o.nowMs));
    if (ahead) {
      await reject(
        {
          mutation_id: m.mutation_id,
          id: m.id,
          code: "clock_skew",
          reason: `hlc ${Math.round((decodeHlc(ahead.hlc).wall - o.nowMs) / 1000)} s ahead of server time`,
          retryable: true,
        },
        false,
      );
      continue;
    }
    let result: { applied: Applied } | { rejected: Rejected; keep: boolean };
    try {
      result = await store.isolate(async () => {
        const existing = await store.load(m.id);
        let eventId: string;
        if (existing) eventId = existing.lead.eventId;
        else {
          const ev = m.patches.find((p) => p.path === "eventId")?.value;
          if (ev === undefined)
            return {
              rejected: {
                mutation_id: m.mutation_id,
                id: m.id,
                code: "missing_create_fields",
                reason: "unknown lead: the first mutation must create it",
                retryable: false,
              },
              keep: true,
            } as const;
          if (typeof ev !== "string")
            return {
              rejected: {
                mutation_id: m.mutation_id,
                id: m.id,
                code: "invalid",
                reason: "eventId must be a string",
                retryable: false,
              },
              keep: true,
            } as const;
          eventId = ev;
        }
        const pre = await store.authorize({ existing, eventId, phase: "pre" });
        // scope refusals are not remembered: after the admin fixes the scope, a resend succeeds
        if (pre) return { rejected: { mutation_id: m.mutation_id, id: m.id, ...pre }, keep: false } as const;
        const out = applyLeadMutation(existing, m, { writer: batch.device_id, nowMs: o.nowMs });
        if (out.kind === "rejected")
          return {
            rejected: {
              mutation_id: m.mutation_id,
              id: m.id,
              code: out.code,
              reason: out.reason,
              retryable: out.retryable,
            },
            keep: !out.retryable,
          } as const;
        if (out.record.lead.eventId !== eventId) {
          const post = await store.authorize({ existing, eventId: out.record.lead.eventId, phase: "post" });
          if (post) throw new PostAuthRefused(post);
        }
        const admitted = store.admit ? await store.admit(out, existing) : null;
        if (admitted) throw new PostAuthRefused(admitted);
        const a = await store.persist(m, out, existing);
        await store.remember(m.mutation_id, m.id, { applied: a });
        return { applied: a } as const;
      });
    } catch (e) {
      if (e instanceof PostAuthRefused)
        result = { rejected: { mutation_id: m.mutation_id, id: m.id, ...e.r }, keep: false };
      else {
        o.onError?.(e, m);
        result = isTransient(e)
          ? {
              rejected: {
                mutation_id: m.mutation_id,
                id: m.id,
                code: "deferred",
                reason: "a concurrent change got in the way; send it again",
                retryable: true,
              },
              keep: false,
            }
          : {
              rejected: {
                mutation_id: m.mutation_id,
                id: m.id,
                code: "invalid",
                reason: "the server could not store this change; it is kept on the phone",
                retryable: false,
              },
              keep: true,
            };
      }
    }
    if ("applied" in result) applied.push(result.applied);
    else
      await reject(
        result.rejected,
        result.keep,
        m.patches.some((p) => p.path === "eventId"),
      );
  }
  return { applied, rejected };
}

/**
 * One note mutation, with the same ordering rules as a lead: an entry of a conversation whose create
 * was deferred or refused earlier in this batch shares that fate (the device's order is kept).
 */
async function applyNote(
  store: BatchStore,
  m: Mutation,
  deviceId: string,
  o: { nowMs: number; onError?: (e: unknown, m: Mutation) => void },
  b: {
    deferred: Set<string>;
    refusedCreates: Map<string, { code: RejectCode; reason: string; keep: boolean }>;
    applied: Applied[];
    reject: (r: Rejected, keep: boolean, isCreate: boolean, entity: Mutation["entity"]) => Promise<void>;
  },
) {
  const r = (code: RejectCode, reason: string, retryable: boolean): Rejected => ({
    mutation_id: m.mutation_id,
    id: m.id,
    code,
    reason,
    retryable,
  });
  const notes = store.notes;
  const isCreate = m.patches.some((p) => p.path === "leadId");
  if (!notes)
    return b.reject(r("invalid", "this server does not accept note entries", false), false, false, "note_entry");
  const named = m.patches.find((p) => p.path === "leadId")?.value;
  if (typeof named === "string") {
    const refused = b.refusedCreates.get(named);
    if (refused)
      return b.reject(
        r(refused.code, `the conversation's create was refused: ${refused.reason}`, false),
        refused.keep,
        isCreate,
        "note_entry",
      );
    if (b.deferred.has(named))
      return b.reject(r("deferred", "the conversation's create was deferred", true), false, isCreate, "note_entry");
  }
  const refusedSelf = b.refusedCreates.get(m.id);
  if (refusedSelf)
    return b.reject(
      r(refusedSelf.code, `the entry's create was refused: ${refusedSelf.reason}`, false),
      refusedSelf.keep,
      false,
      "note_entry",
    );
  if (b.deferred.has(m.id))
    return b.reject(r("deferred", "an earlier change of this entry was deferred", true), false, isCreate, "note_entry");
  const ahead = m.patches.find((p) => isTooFarAhead(p.hlc, o.nowMs));
  if (ahead)
    return b.reject(
      r("clock_skew", `hlc ${Math.round((decodeHlc(ahead.hlc).wall - o.nowMs) / 1000)} s ahead of server time`, true),
      false,
      isCreate,
      "note_entry",
    );
  let result: { applied: Applied } | { rejected: Rejected; keep: boolean };
  try {
    result = await store.isolate(async () => {
      const existing = await notes.load(m.id);
      const leadId = existing?.note.leadId ?? named;
      if (typeof leadId !== "string")
        return {
          rejected: r("missing_create_fields", "unknown note entry: the first mutation must create it", false),
          keep: true,
        } as const;
      // authorisation before the merge: scope, team membership, authorship (refusals are not remembered: a fixed scope lets a resend pass)
      const pre = await notes.authorize({ existing, leadId });
      if (pre) return { rejected: r(pre.code, pre.reason, pre.retryable), keep: false } as const;
      const out = applyNoteMutation(existing, m, { writer: deviceId, nowMs: o.nowMs, author: notes.author() });
      if (out.kind === "rejected")
        return { rejected: r(out.code, out.reason, out.retryable), keep: !out.retryable } as const;
      const a = await notes.persist(m, out, existing);
      await store.remember(m.mutation_id, m.id, { applied: a }, "note_entry");
      return { applied: a } as const;
    });
  } catch (e) {
    o.onError?.(e, m);
    result = isTransient(e)
      ? { rejected: r("deferred", "a concurrent change got in the way; send it again", true), keep: false }
      : { rejected: r("invalid", "the server could not store this note; it is kept on the phone", false), keep: true };
  }
  if ("applied" in result) b.applied.push(result.applied);
  else await b.reject(result.rejected, result.keep, isCreate, "note_entry");
}

/**
 * One hand-over. Same ordering rules as a lead edit: a conversation whose create was deferred or refused
 * earlier in this batch takes the hand-over with it (the device's order is kept: capture, then hand over).
 */
async function applyHandover(
  store: BatchStore,
  m: Mutation,
  o: { nowMs: number; onError?: (e: unknown, m: Mutation) => void },
  b: {
    deferred: Set<string>;
    refusedCreates: Map<string, { code: RejectCode; reason: string; keep: boolean }>;
    applied: Applied[];
    reject: (r: Rejected, keep: boolean, isCreate: boolean, entity: Mutation["entity"]) => Promise<void>;
  },
) {
  const r = (code: RejectCode, reason: string, retryable: boolean): Rejected => ({
    mutation_id: m.mutation_id,
    id: m.id,
    code,
    reason,
    retryable,
  });
  const hs = store.handovers;
  if (!hs) return b.reject(r("invalid", "this server does not accept hand-overs", false), false, false, "handover");
  const input = parseHandover(m);
  if ("invalid" in input) return b.reject(r("invalid", input.invalid, false), true, false, "handover");
  const refused = b.refusedCreates.get(m.id);
  if (refused)
    return b.reject(
      r(refused.code, `the conversation's create was refused: ${refused.reason}`, false),
      refused.keep,
      false,
      "handover",
    );
  if (b.deferred.has(m.id))
    return b.reject(
      r("deferred", "an earlier change of this conversation was deferred", true),
      false,
      false,
      "handover",
    );
  const ahead = m.patches.find((p) => isTooFarAhead(p.hlc, o.nowMs));
  if (ahead)
    return b.reject(
      r("clock_skew", `hlc ${Math.round((decodeHlc(ahead.hlc).wall - o.nowMs) / 1000)} s ahead of server time`, true),
      false,
      false,
      "handover",
    );
  let result: { applied: Applied } | { rejected: Rejected; keep: boolean };
  try {
    result = await store.isolate(async () => {
      const out = await hs.apply(m, input);
      // refusals are not remembered: a fixed scope or a re-added colleague lets a resend pass (like a lead's scope refusal)
      if ("code" in out) return { rejected: r(out.code, out.reason, out.retryable), keep: false } as const;
      await store.remember(m.mutation_id, m.id, { applied: out }, "handover");
      return { applied: out } as const;
    });
  } catch (e) {
    o.onError?.(e, m);
    result = isTransient(e)
      ? { rejected: r("deferred", "a concurrent change got in the way; send it again", true), keep: false }
      : {
          rejected: r("invalid", "the server could not store this hand-over; it is kept on the phone", false),
          keep: true,
        };
  }
  if ("applied" in result) b.applied.push(result.applied);
  else await b.reject(result.rejected, result.keep, false, "handover");
}

/** One help request / answer (no merge: a request is written once, an answer once; replays answer the stored result). */
async function applySimple(
  store: BatchStore,
  m: Mutation,
  o: { nowMs: number; onError?: (e: unknown, m: Mutation) => void },
  b: {
    applied: Applied[];
    reject: (r: Rejected, keep: boolean, isCreate: boolean, entity: Mutation["entity"]) => Promise<void>;
  },
) {
  const r = (code: RejectCode, reason: string, retryable: boolean): Rejected => ({
    mutation_id: m.mutation_id,
    id: m.id,
    code,
    reason,
    retryable,
  });
  const es = store.simple?.[m.entity as "help_request" | "help_answer"];
  if (!es) return b.reject(r("invalid", `this server does not accept ${m.entity}`, false), false, false, m.entity);
  const ahead = m.patches.find((p) => isTooFarAhead(p.hlc, o.nowMs));
  if (ahead)
    return b.reject(
      r("clock_skew", `hlc ${Math.round((decodeHlc(ahead.hlc).wall - o.nowMs) / 1000)} s ahead of server time`, true),
      false,
      false,
      m.entity,
    );
  let result: { applied: Applied } | { rejected: Rejected; keep: boolean };
  try {
    result = await store.isolate(async () => {
      const out = await es.apply(m);
      if ("code" in out)
        return {
          rejected: r(out.code, out.reason, out.retryable),
          keep: !out.retryable && out.code !== "forbidden",
        } as const;
      await store.remember(m.mutation_id, m.id, { applied: out }, m.entity);
      return { applied: out } as const;
    });
  } catch (e) {
    o.onError?.(e, m);
    result = isTransient(e)
      ? { rejected: r("deferred", "a concurrent change got in the way; send it again", true), keep: false }
      : { rejected: r("invalid", "the server could not store this; it is kept on the phone", false), keep: true };
  }
  if ("applied" in result) b.applied.push(result.applied);
  else await b.reject(result.rejected, result.keep, false, m.entity);
}

/** Lock and race failures (deadlock, serialization, FK race of a concurrent person merge) are retried, not kept as issues. */
export function isTransient(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === "40P01" || code === "40001" || code === "23503" || code === "55P03";
}

class PostAuthRefused extends Error {
  readonly r: { code: RejectCode; reason: string; retryable: boolean };
  constructor(r: { code: RejectCode; reason: string; retryable: boolean }) {
    super(r.reason);
    this.r = r;
  }
}
