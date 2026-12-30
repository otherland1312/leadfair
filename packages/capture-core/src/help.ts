// @relation(US-247, scope=file)
// "Need help at the booth" on the device. Offline-safe: a request is a local row of `help_requests`
// (shown at once with "not sent yet" while it waits in the upload queue); "On my way" is a local update of the
// answer columns. Each write stores its mutation in `edit_meta`; the uploader sends it (sync contract 1.6 §4). The
// server decides who answered first; the next sync shows the real answer on every phone.
import { helpAnswerMutation, helpRequestMutation, type Mutation } from "@leadfair/sync-core";
import type { Device } from "./device.ts";

export class HelpInvalid extends Error {}

/** Ask the event team (targets: null = everyone on duty). Returns the request id. */
export async function askForHelp(
  device: Device,
  o: {
    eventId: string;
    leadId?: string | null;
    topic?: string | null;
    targets?: string[] | null;
    me: { userId: string | null; label: string };
  },
): Promise<string> {
  const topic = o.topic?.trim() ? o.topic.trim() : null;
  if (topic && topic.length > 200) throw new HelpInvalid("a topic has at most 200 characters");
  const id = device.newId();
  await device.db.writeTransaction(async (tx) => {
    const m = helpRequestMutation(device.hlc, {
      id,
      eventId: o.eventId,
      leadId: o.leadId ?? null,
      topic,
      targets: o.targets?.length ? o.targets : null,
      mutationId: device.newId(),
    });
    await device.persistClock(tx);
    const now = new Date(device.hlc.physical());
    await tx.execute(
      "INSERT INTO help_requests (id, event_id, lead_id, requester_user_id, requester_label, topic, targets, created_at, expires_at, edit_meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        id,
        o.eventId,
        o.leadId ?? null,
        o.me.userId,
        o.me.label,
        topic,
        o.targets?.length ? JSON.stringify(o.targets) : null,
        now.toISOString(),
        new Date(now.getTime() + 15 * 60_000).toISOString(),
        JSON.stringify(m),
      ],
    );
  });
  return id;
}

/** "On my way" (shown at once; the server keeps the first answer). */
export async function answerHelp(
  device: Device,
  requestId: string,
  me: { userId: string | null; label: string },
): Promise<void> {
  await device.db.writeTransaction(async (tx) => {
    const m = helpAnswerMutation(device.hlc, { requestId, mutationId: device.newId() });
    await device.persistClock(tx);
    await tx.execute(
      "UPDATE help_requests SET answered_by_user_id = ?, answered_by_label = ?, answered_at = ?, edit_meta = ? WHERE id = ? AND answered_at IS NULL",
      [me.userId, me.label, new Date(device.hlc.physical()).toISOString(), JSON.stringify(m), requestId],
    );
  });
}

/** The queued mutation of a `help_requests` CRUD entry. */
export function helpCrudToMutation(e: { op: string; opData?: Record<string, unknown> }): Mutation | null {
  if (e.op === "DELETE") return null;
  try {
    const m = JSON.parse(String(e.opData?.edit_meta ?? "null")) as Mutation | null;
    return m && (m.entity === "help_request" || m.entity === "help_answer") ? m : null;
  } catch {
    return null;
  }
}
