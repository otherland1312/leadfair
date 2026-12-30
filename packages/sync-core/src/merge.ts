// @relation(REQ-F-037, scope=file)
// Per-field merge (SPEC-05 "Apply", ADR-003 conflict model). Pure: the server runs it inside the
// batch transaction, the chaos harness runs it in memory, and both give the same result.
//
// Merge kinds:
//   lww          last writer wins by HLC (default)
//   map_merge    a map whose keys merge independently, each key LWW (questionnaire answers)
//   set_add      add-only set: union, nothing is ever removed by a merge (tags, attachments)
//   create_only  set once when the entity is created; later patches are dropped
//   state        LWW plus a state machine guard (illegal transitions are dropped)
//   server_only  never writable by a device (scores, CRM refs); device patches are dropped
// Tombstones are an LWW field (`deletedAt`) carrying an HLC, so a delete and a later restore order
// like any other edit.
//
// No-data-loss rule: a merge never throws a device's data away silently. A patch that loses the
// HLC comparison, or that overwrites a concurrent value from another writer, is returned in
// `lost` so the caller can keep it (conflict_log) and flag the record.
import { compareHlc, hlcNode, isHlc } from "./hlc.ts";
import type { z } from "zod";

export type MergeKind = "lww" | "map_merge" | "set_add" | "create_only" | "state" | "server_only";

export interface FieldSpec {
  kind: MergeKind;
  /** schema of one value (for map_merge: of one map entry; for set_add: of one item) */
  value: z.ZodType;
}

export interface EntitySpec {
  name: string;
  /** field spec for a patch path, or null when the path is unknown */
  field(path: string): FieldSpec | null;
  /** paths that must be present when a patch set creates the entity */
  requiredOnCreate: readonly string[];
  /** state-machine guard for `state` fields */
  canTransition?(path: string, from: unknown, to: unknown, actor: Actor): boolean;
}

export type Actor = "device" | "server";

export interface FieldPatch {
  path: string;
  value: unknown;
  hlc: string;
  /** the HLC of this field the writer last saw (null = it saw no value); used to detect concurrency */
  base?: string | null;
}

export interface EntityState {
  exists: boolean;
  /** flattened values by path; map_merge entries are stored under "<field>.<key>" */
  values: Record<string, unknown>;
  /** path -> HLC of the value that is stored */
  clocks: Record<string, string>;
}

export interface LostWrite {
  path: string;
  /** the value that did not survive */
  value: unknown;
  hlc: string;
  /** the HLC that won */
  winner: string;
  /** "incoming" = the patch lost; "overwritten" = the stored value was replaced by a concurrent write */
  side: "incoming" | "overwritten";
}

export interface DroppedPatch {
  path: string;
  code:
    "unknown_field" | "server_only" | "create_only" | "illegal_transition" | "invalid_value" | "bad_hlc" | "deleted";
  reason: string;
}

export interface MergeResult {
  state: EntityState;
  created: boolean;
  /** paths whose stored value changed */
  changed: string[];
  lost: LostWrite[];
  dropped: DroppedPatch[];
}

export class MissingCreateFields extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`create needs ${missing.join(", ")}`);
    this.missing = missing;
  }
}

export const emptyState = (): EntityState => ({ exists: false, values: {}, clocks: {} });

/** Key-order independent JSON (jsonb from Postgres sorts keys differently than the device). */
export function canonicalJson(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (typeof v === "object")
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}
const sameValue = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/** A mutation that names the same path twice is ambiguous (and was used to smuggle a second eventId). */
export class DuplicatePath extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`path ${path} appears more than once`);
    this.path = path;
  }
}

/**
 * Apply one writer's patches to an entity. Deterministic, idempotent (re-applying the same patches
 * changes nothing) and commutative per field (patch order across writers does not matter for the
 * final state), which is what makes the replicas converge.
 */
export function applyPatches(
  spec: EntitySpec,
  current: EntityState,
  patches: readonly FieldPatch[],
  opts: { writer: string; actor: Actor },
): MergeResult {
  const state: EntityState = { exists: current.exists, values: { ...current.values }, clocks: { ...current.clocks } };
  const out: MergeResult = { state, created: false, changed: [], lost: [], dropped: [] };

  const seen = new Set<string>();
  for (const p of patches) {
    if (seen.has(p.path)) throw new DuplicatePath(p.path);
    seen.add(p.path);
  }
  if (!state.exists) {
    const present = new Set(patches.map((p) => p.path));
    const missing = spec.requiredOnCreate.filter((p) => !present.has(p));
    if (missing.length) throw new MissingCreateFields(missing);
    state.exists = true;
    out.created = true;
  }

  // Within one writer's batch, a later patch of the same path supersedes the earlier one only by
  // HLC, never by array position, so a reordered delivery gives the same result.
  for (const p of patches) {
    const f = spec.field(p.path);
    if (!f) {
      out.dropped.push({ path: p.path, code: "unknown_field", reason: `unknown field ${p.path}` });
      continue;
    }
    if (!isHlc(p.hlc)) {
      out.dropped.push({ path: p.path, code: "bad_hlc", reason: "malformed hlc" });
      continue;
    }
    if (f.kind === "server_only" && opts.actor !== "server") {
      out.dropped.push({ path: p.path, code: "server_only", reason: `${p.path} is written by the server only` });
      continue;
    }
    const parsed = f.kind === "set_add" ? arrayOf(f.value, p.value) : f.value.safeParse(p.value);
    if (!parsed.success) {
      out.dropped.push({ path: p.path, code: "invalid_value", reason: `invalid value for ${p.path}` });
      continue;
    }
    const value = parsed.data;
    const cur = state.clocks[p.path];

    if (f.kind === "create_only") {
      if (cur === undefined) {
        write(state, out, p.path, value, p.hlc);
      } else if (!sameValue(state.values[p.path], value)) {
        out.dropped.push({ path: p.path, code: "create_only", reason: `${p.path} cannot change after create` });
      }
      continue;
    }

    if (f.kind === "set_add") {
      const before = (state.values[p.path] as unknown[] | undefined) ?? [];
      const merged = [...before];
      for (const item of value as unknown[]) if (!merged.some((x) => sameValue(x, item))) merged.push(item);
      merged.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
      if (merged.length !== before.length) out.changed.push(p.path);
      state.values[p.path] = merged;
      if (cur === undefined || compareHlc(p.hlc, cur) > 0) state.clocks[p.path] = p.hlc;
      continue;
    }

    // lww, map_merge entry, state
    if (cur !== undefined && compareHlc(p.hlc, cur) === 0) continue; // duplicate delivery
    if (cur !== undefined && compareHlc(p.hlc, cur) < 0) {
      if (!sameValue(state.values[p.path], value))
        out.lost.push({ path: p.path, value, hlc: p.hlc, winner: cur, side: "incoming" });
      continue;
    }
    // The guard also runs on create (no stored value): a device may not create a lead as "synced".
    if (f.kind === "state" && spec.canTransition && !sameValue(state.values[p.path], value)) {
      if (!spec.canTransition(p.path, state.values[p.path], value, opts.actor)) {
        out.dropped.push({
          path: p.path,
          code: "illegal_transition",
          reason: `${String(state.values[p.path])} -> ${String(value)} not allowed`,
        });
        continue;
      }
    }
    const concurrent = cur !== undefined && p.base !== cur && hlcNode(cur) !== opts.writer;
    if (concurrent && !sameValue(state.values[p.path], value)) {
      out.lost.push({
        path: p.path,
        value: state.values[p.path] ?? null,
        hlc: cur,
        winner: p.hlc,
        side: "overwritten",
      });
    }
    write(state, out, p.path, value, p.hlc);
  }
  return out;
}

function write(state: EntityState, out: MergeResult, path: string, value: unknown, hlc: string) {
  if (!sameValue(state.values[path], value) || !(path in state.values)) {
    if (!out.changed.includes(path)) out.changed.push(path);
  }
  state.values[path] = value;
  state.clocks[path] = hlc;
}

function arrayOf(item: z.ZodType, v: unknown): { success: true; data: unknown[] } | { success: false } {
  if (!Array.isArray(v)) return { success: false };
  const data: unknown[] = [];
  for (const x of v) {
    const r = item.safeParse(x);
    if (!r.success) return { success: false };
    data.push(r.data);
  }
  return { success: true, data };
}
