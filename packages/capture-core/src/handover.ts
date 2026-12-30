// @relation(US-241, scope=file)
// Hand a conversation to a colleague from the phone. Offline-safe: the hand-over is a row in the
// upload-only table `handovers` (never downloaded: PowerSync drops it after the upload's checkpoint); the
// uploader sends its stored `entity: "handover"` mutation (sync contract 1.6 §4) in the same queue and order as
// the lead writes, so a conversation captured offline is created before it is handed over. The server decides
// the owner rules (capturer / owner / manager hands over; the colleague must be able to own it) and writes the
// note as a team entry; until then the phone shows the pending hand-over from this table.
import { NOTE_MAX_CHARS } from "@leadfair/domain";
import { handoverMutation, type Mutation } from "@leadfair/sync-core";
import type { Device } from "./device.ts";

export class HandoverInvalid extends Error {}

export interface HandoverRow {
  id: string;
  lead_id: string;
  to_user_id: string;
  to_label: string | null;
  note: string | null;
  created_at: string;
  payload: string;
}

/** Queue a hand-over; returns its mutation id. */
export async function handOver(
  device: Device,
  o: { leadId: string; toUserId: string; toLabel: string | null; note?: string | null },
): Promise<string> {
  const note = o.note?.trim() ? o.note.trim() : null;
  if (note && note.length > NOTE_MAX_CHARS)
    throw new HandoverInvalid(`a note has at most ${NOTE_MAX_CHARS} characters`);
  if (!/^[0-9a-f-]{36}$/i.test(o.toUserId)) throw new HandoverInvalid("pick a colleague");
  const id = device.newId();
  await device.db.writeTransaction(async (tx) => {
    const m = handoverMutation(device.hlc, {
      leadId: o.leadId,
      toUserId: o.toUserId,
      note,
      mutationId: id,
      ...(note ? { noteId: device.newId() } : {}),
    });
    await device.persistClock(tx);
    await tx.execute(
      "INSERT INTO handovers (id, lead_id, to_user_id, to_label, note, created_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [id, o.leadId, o.toUserId, o.toLabel, note, new Date(device.hlc.physical()).toISOString(), JSON.stringify(m)],
    );
  });
  return id;
}

/** The queued mutation of a `handovers` CRUD entry (null for anything else, e.g. PowerSync's local delete). */
export function handoverCrudToMutation(e: { op: string; opData?: Record<string, unknown> }): Mutation | null {
  if (e.op !== "PUT") return null;
  try {
    const m = JSON.parse(String(e.opData?.payload ?? "null")) as Mutation | null;
    return m && m.entity === "handover" ? m : null;
  } catch {
    return null;
  }
}
