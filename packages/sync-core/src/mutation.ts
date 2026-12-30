// Wire contract of the write path (SPEC-05): POST /api/sync/mutations.
// A device sends at most MAX_BATCH mutations per request; each is idempotent by mutation_id.
import { z } from "zod";
import { isHlc } from "./hlc.ts";

export const MAX_BATCH = 500;
/** Request body budget the uploader aims for (card images make mutations large). */
export const MAX_BATCH_BYTES = 4_000_000;

export const FieldPatchWire = z.object({
  path: z.string().min(1).max(220),
  value: z.unknown(),
  hlc: z.string().refine(isHlc, "malformed hlc"),
  base: z.string().refine(isHlc, "malformed hlc").nullable().optional(),
});

// @relation(US-247, scope=range_start)
/**
 * "note_entry" = one entry of a conversation's note log (notes.ts).
 * 1.6: "handover" = hand a conversation to a colleague; `id` = the conversation (lead) id, paths
 * `toUserId` (required), `note` (optional text), `noteId` (the client id of the note entry written with it).
 * "help_request" = ask the event team for help (`id` = the request, paths `eventId`, `leadId`, `topic`,
 * `targets`); "help_answer" = "On my way" (`id` = the request, path `onMyWay: true`); the first answer wins.
 */
export const SYNC_ENTITIES = ["lead", "note_entry", "handover", "help_request", "help_answer"] as const;
// @relation(US-247, scope=range_end)
export type SyncEntity = (typeof SYNC_ENTITIES)[number];

export const Mutation = z.object({
  mutation_id: z.uuid(),
  entity: z.enum(SYNC_ENTITIES),
  id: z.uuid(),
  patches: z.array(FieldPatchWire).min(1).max(200),
});
export type Mutation = z.infer<typeof Mutation>;

/** No NUL characters anywhere in a value: Postgres text/jsonb refuse them. */
export function hasNul(v: unknown): boolean {
  if (typeof v === "string") return v.includes("\u0000");
  if (Array.isArray(v)) return v.some(hasNul);
  if (v && typeof v === "object") return Object.entries(v).some(([k, x]) => k.includes("\u0000") || hasNul(x));
  return false;
}

/** The request envelope: mutations are validated one by one, so one bad mutation cannot fail the batch. */
export const MutationEnvelope = z.object({
  device_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  app_version: z.string().max(40).optional(),
  client_time: z.number().int().optional(),
  mutations: z.array(z.unknown()).min(1).max(500),
});
export type MutationEnvelope = z.infer<typeof MutationEnvelope>;

export const MutationBatch = z.object({
  device_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  app_version: z.string().max(40).optional(),
  /** device time (corrected by its current offset) when the request was sent; for skew checks */
  client_time: z.number().int().optional(),
  mutations: z.array(Mutation).min(1).max(MAX_BATCH),
});
export type MutationBatch = z.infer<typeof MutationBatch>;

export type RejectCode =
  | "forbidden" // outside the caller's role or event scope
  | "unknown_event"
  | "invalid" // schema violation: a client bug, never retried
  | "missing_create_fields"
  | "clock_skew" // an HLC too far ahead of server time: re-stamp and send again
  | "deferred" // an earlier mutation of the same lead in this batch was deferred: send again later
  | "wiped" // the device was remotely wiped
  | "erased" // the lead was erased (data-subject request or retention); the tombstone follows by sync
  | "access_ended" // an ending login created a conversation captured after its access ended (kept on the phone)
  | "unknown_lead" // a note entry names a conversation this workspace does not have (kept on the phone)
  | "closed" // the help request was already answered or expired
  | "owner_not_allowed"; // the colleague picked in a hand-over may not own this conversation (role, event access, access ended)

export interface Applied {
  mutation_id: string;
  id: string;
  version: number;
  created: boolean;
  /** patches that lost or overwrote a concurrent value (kept in conflict_log) */
  conflicts: number;
  /** patches the server refused individually (server_only, illegal transition, ...) */
  dropped: { path: string; code: string; reason: string }[];
  replayed: boolean;
  // @relation(US-208, scope=range_start)
  /** Same capture: this conversation was attached to that one (it is tombstoned, the device drops it) */
  attached_to?: string;
  // @relation(US-208, scope=range_end)
  /** The same person was captured on this phone shortly before, but not clearly the same capture: two conversations, a hint for the app */
  possible_same_capture?: string;
}

export interface Rejected {
  mutation_id: string;
  id: string;
  code: RejectCode;
  reason: string;
  /** true: keep the mutation queued and send it again later */
  retryable: boolean;
  server_state?: Record<string, unknown> | null;
}

export interface MutationResponse {
  applied: Applied[];
  rejected: Rejected[];
  /** server wall time (ms) for skew estimation */
  server_time: number;
  /** server HLC after the batch; the device merges it into its own clock */
  hlc: string;
}

/** UUIDv7 (RFC 9562): time-ordered, client-generated ids, so creates never conflict (ADR-003). */
export function uuidv7(nowMs: number = Date.now(), random: (n: number) => Uint8Array = defaultRandom): string {
  const b = random(16);
  const ts = BigInt(Math.max(0, Math.floor(nowMs)));
  for (let i = 0; i < 6; i++) b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function defaultRandom(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/**
 * 1.6: the phone's hand-over of a conversation to a colleague (entity "handover", `id` = the conversation).
 * `mutationId` defaults to a new UUIDv7; a note gets its own entry id so a replay never writes it twice.
 */
export function handoverMutation(
  hlc: { now(): string },
  o: { leadId: string; toUserId: string; note?: string | null; mutationId?: string; noteId?: string },
): Mutation {
  const note = o.note?.trim() ? o.note.trim() : null;
  const patches: Mutation["patches"] = [{ path: "toUserId", value: o.toUserId, hlc: hlc.now(), base: null }];
  if (note) {
    patches.push({ path: "note", value: note, hlc: hlc.now(), base: null });
    patches.push({ path: "noteId", value: o.noteId ?? uuidv7(), hlc: hlc.now(), base: null });
  }
  return { mutation_id: o.mutationId ?? uuidv7(), entity: "handover", id: o.leadId, patches };
}

// @relation(US-247, scope=range_start)
/** "Need help at the booth" (targets: null = everyone on duty). */
export function helpRequestMutation(
  hlc: { now(): string },
  o: {
    id: string;
    eventId: string;
    leadId?: string | null;
    topic?: string | null;
    targets?: string[] | null;
    mutationId?: string;
  },
): Mutation {
  const at = hlc.now();
  const patches: Mutation["patches"] = [{ path: "eventId", value: o.eventId, hlc: at, base: null }];
  if (o.leadId) patches.push({ path: "leadId", value: o.leadId, hlc: hlc.now(), base: null });
  if (o.topic?.trim()) patches.push({ path: "topic", value: o.topic.trim(), hlc: hlc.now(), base: null });
  if (o.targets?.length) patches.push({ path: "targets", value: o.targets, hlc: hlc.now(), base: null });
  return { mutation_id: o.mutationId ?? uuidv7(), entity: "help_request", id: o.id, patches };
}
// @relation(US-247, scope=range_end)

// @relation(US-247, scope=range_start)
/** "On my way" to a help request. */
export function helpAnswerMutation(hlc: { now(): string }, o: { requestId: string; mutationId?: string }): Mutation {
  return {
    mutation_id: o.mutationId ?? uuidv7(),
    entity: "help_answer",
    id: o.requestId,
    patches: [{ path: "onMyWay", value: true, hlc: hlc.now(), base: null }],
  };
}
// @relation(US-247, scope=range_end)
