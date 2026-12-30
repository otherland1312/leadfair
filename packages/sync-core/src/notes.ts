// @relation(US-210a, scope=file)
// The note log on the sync wire (ADR-003 exception to per-field LWW). Each entry is its own
// entity "note_entry" with a client-generated id (UUIDv7), so concurrent offline appends by several
// people never touch the same record: they all survive and order by the HLC of their creation. Inside
// one entry only its author writes (policy canEditNote), LWW per field across the author's devices.
// Paths: leadId, createdAt (create_only) · body (lww, 1..5000 chars) · deletedAt (lww tombstone,
// final: the server scrubs the body and drops every later patch) · visibility (team | owner, LWW).
import { z } from "zod";
import { NOTE_MAX_CHARS } from "@leadfair/domain";
import { decodeHlc, isTooFarAhead, type HlcSource } from "./hlc.ts";
import {
  applyPatches,
  DuplicatePath,
  MissingCreateFields,
  type DroppedPatch,
  type EntitySpec,
  type FieldSpec,
  type LostWrite,
} from "./merge.ts";
import { uuidv7, type Mutation, type RejectCode } from "./mutation.ts";

const iso = z.iso.datetime({ offset: true });
const FIELDS: Record<string, FieldSpec> = {
  leadId: { kind: "create_only", value: z.uuid() },
  createdAt: { kind: "create_only", value: iso },
  body: { kind: "lww", value: z.string().min(1).max(NOTE_MAX_CHARS) },
  deletedAt: { kind: "lww", value: iso.nullable() },
  // "team" = the event team sees it; "owner" = only the conversation's capturer and the managers
  visibility: { kind: "lww", value: z.enum(["team", "owner"]) },
  // @relation(US-246, scope=range_start)
  // 1.6: the colleagues this entry mentions (user ids; the server keeps event team members only)
  mentions: { kind: "lww", value: z.array(z.uuid()).max(20) },
  // @relation(US-246, scope=range_end)
};

export const NOTE_SPEC: EntitySpec = {
  name: "note_entry",
  field: (path) => FIELDS[path] ?? null,
  requiredOnCreate: ["leadId", "createdAt", "body"],
};

/** An entry as the server stores it. The author comes from the verified login, never from the device. */
export interface StoredNote {
  id: string;
  leadId: string;
  body: string;
  createdAt: string;
  deletedAt?: string;
  visibility?: "team" | "owner";
  // @relation(US-246, scope=range_start)
  /** Mentioned user ids */
  mentions?: string[];
  // @relation(US-246, scope=range_end)
  authorPrincipal: string;
  /** HLC of the creation: the log order */
  hlc: string;
}

export interface ServerNoteRecord {
  note: StoredNote;
  clocks: Record<string, string>;
  version: number;
  conflicts: number;
}

export type NoteApplyOutcome =
  | { kind: "rejected"; code: RejectCode; reason: string; retryable: boolean }
  | {
      kind: "applied";
      record: ServerNoteRecord;
      created: boolean;
      changed: string[];
      lost: LostWrite[];
      dropped: DroppedPatch[];
      deleted: boolean;
      edited: boolean;
    };

/** Merge one note mutation into the stored entry (pure; the server and the chaos harness run the same code). */
export function applyNoteMutation(
  rec: ServerNoteRecord | null,
  m: Mutation,
  o: { writer: string; nowMs: number; author: string },
): NoteApplyOutcome {
  const ahead = m.patches.find((p) => isTooFarAhead(p.hlc, o.nowMs));
  if (ahead)
    return {
      kind: "rejected",
      code: "clock_skew",
      reason: `hlc ${Math.round((decodeHlc(ahead.hlc).wall - o.nowMs) / 1000)} s ahead of server time`,
      retryable: true,
    };
  if (rec?.note.deletedAt) {
    // a deleted entry is final: later edits (another device of the author) are dropped, nothing resurrects
    return {
      kind: "applied",
      record: rec,
      created: false,
      changed: [],
      lost: [],
      dropped: m.patches.map((p) => ({ path: p.path, code: "deleted", reason: "the entry was deleted by its author" })),
      deleted: false,
      edited: false,
    };
  }
  const before = rec
    ? {
        exists: true,
        values: {
          leadId: rec.note.leadId,
          createdAt: rec.note.createdAt,
          body: rec.note.body,
          deletedAt: rec.note.deletedAt ?? null,
          visibility: rec.note.visibility ?? "team",
          mentions: rec.note.mentions ?? [],
        },
        clocks: { ...rec.clocks },
      }
    : { exists: false, values: {}, clocks: {} };
  let r;
  try {
    r = applyPatches(NOTE_SPEC, before, m.patches, { writer: o.writer, actor: "device" });
  } catch (e) {
    if (e instanceof MissingCreateFields)
      return { kind: "rejected", code: "missing_create_fields", reason: e.message, retryable: false };
    if (e instanceof DuplicatePath) return { kind: "rejected", code: "invalid", reason: e.message, retryable: false };
    throw e;
  }
  const v = r.state.values;
  const deleted = Boolean(v.deletedAt);
  const created = r.created;
  const hlc = rec?.note.hlc ?? m.patches.map((p) => p.hlc).sort()[0]!;
  const note: StoredNote = {
    id: m.id,
    leadId: v.leadId as string,
    createdAt: v.createdAt as string,
    body: deleted ? "" : (v.body as string),
    ...(deleted ? { deletedAt: v.deletedAt as string } : {}),
    visibility: (v.visibility as "team" | "owner" | undefined) ?? "team",
    mentions: deleted ? [] : ((v.mentions as string[] | undefined) ?? []),
    authorPrincipal: rec?.note.authorPrincipal ?? o.author,
    hlc,
  };
  const changedSomething = r.changed.length > 0 || r.lost.length > 0;
  return {
    kind: "applied",
    record: {
      note,
      clocks: r.state.clocks,
      version: (rec?.version ?? 0) + (changedSomething ? 1 : 0),
      conflicts: (rec?.conflicts ?? 0) + r.lost.length,
    },
    created,
    changed: r.changed,
    lost: r.lost,
    dropped: r.dropped,
    deleted: deleted && r.changed.includes("deletedAt"),
    edited: !created && !deleted && r.changed.includes("body"),
  };
}

// @relation(US-210a-AC3, scope=range_start)
/** Log order: creation HLC, a total order that every replica computes the same way. */
export function noteOrder<T extends { hlc: string; id: string }>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
// @relation(US-210a-AC3, scope=range_end)

// ---------------------------------------------------------------- device-side builders (capture-core)

/** A new entry: one mutation, every create field stamped by the device's HLC. */
export function noteCreate(
  hlc: HlcSource,
  o: { leadId: string; body: string; id?: string; createdAt?: string; mentions?: string[] },
): Mutation {
  const createdAt = o.createdAt ?? new Date(hlc.physical()).toISOString();
  return {
    mutation_id: uuidv7(hlc.physical()),
    entity: "note_entry",
    id: o.id ?? uuidv7(hlc.physical()),
    patches: [
      { path: "leadId", value: o.leadId, hlc: hlc.now(), base: null },
      { path: "createdAt", value: createdAt, hlc: hlc.now(), base: null },
      { path: "body", value: o.body, hlc: hlc.now(), base: null },
      ...(o.mentions?.length ? [{ path: "mentions", value: o.mentions, hlc: hlc.now(), base: null }] : []),
    ],
  };
}

/** The author edits the text (base = the body clock the device last saw). */
export function noteEdit(hlc: HlcSource, id: string, body: string, base: string | null = null): Mutation {
  return {
    mutation_id: uuidv7(hlc.physical()),
    entity: "note_entry",
    id,
    patches: [{ path: "body", value: body, hlc: hlc.now(), base }],
  };
}

/** The author deletes the entry ("deleted by author"; final). */
export function noteDelete(hlc: HlcSource, id: string): Mutation {
  return {
    mutation_id: uuidv7(hlc.physical()),
    entity: "note_entry",
    id,
    patches: [{ path: "deletedAt", value: new Date(hlc.physical()).toISOString(), hlc: hlc.now(), base: null }],
  };
}

/** The author shares an entry with the event team, or takes it back. */
export function noteVisibility(hlc: HlcSource, id: string, visibility: "team" | "owner"): Mutation {
  return {
    mutation_id: uuidv7(hlc.physical()),
    entity: "note_entry",
    id,
    patches: [{ path: "visibility", value: visibility, hlc: hlc.now(), base: null }],
  };
}
