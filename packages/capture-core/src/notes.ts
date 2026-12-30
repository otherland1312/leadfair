// @relation(US-210a, scope=file)
// Note log on the device (sync contract §4 `entity: "note_entry"`).
// Every write is a local transaction on `note_entries` that stamps the changed paths with the device
// HLC (`edit_meta`, as LeadRepo does for leads); the uploader turns the queued CRUD entries into
// note_entry mutations, in the same queue and order as the lead writes. The author is never sent: the
// server takes it from the login. Offline-safe: concurrent entries of several people are separate rows
// (client UUIDv7 ids) and all survive; the log order is the creation HLC (`noteOrder`).
import { NOTE_MAX_CHARS } from "@leadfair/domain";
import { noteOrder } from "@leadfair/sync-core";
import type { Device } from "./device.ts";
import type { LocalTx } from "./localdb.ts";
import type { EditMeta } from "./repo.ts";
import type { NoteRow } from "./schema.ts";

export class NoteNotFound extends Error {}

// @relation(US-246, scope=range_start)
/** The `mentions` column (JSON array of user ids; synced rows and local writes alike). */
export function parseMentions(v: string | null | undefined): string[] {
  try {
    const a = JSON.parse(v ?? "[]") as unknown;
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
// @relation(US-246, scope=range_end)
export class NoteInvalid extends Error {}

const clean = (body: string) => {
  const b = body.trim();
  if (!b || b.length > NOTE_MAX_CHARS) throw new NoteInvalid(`a note has 1..${NOTE_MAX_CHARS} characters`);
  return b;
};

export class NoteRepo {
  readonly device: Device;
  private readonly authorLabel: string | null;
  constructor(device: Device, o: { authorLabel?: string } = {}) {
    this.device = device;
    this.authorLabel = o.authorLabel ?? null;
  }

  private stamp(tx: LocalTx, paths: string[], v?: Record<string, unknown>): Promise<EditMeta> {
    const dev = this.device;
    const meta: EditMeta = { m: dev.newId(), c: {}, b: {}, ...(v ? { v } : {}) };
    for (const p of paths) {
      meta.c[p] = dev.hlc.now();
      meta.b[p] = null;
    }
    return dev.persistClock(tx).then(() => meta);
  }

  // @relation(US-210a, scope=range_start)
  /**
   * Append an entry to a conversation: an own lead (`leads`) or a colleague's one from the team view
   * (`team_conversations`). Returns the entry id.
   */
  async add(leadId: string, body: string, mentions: readonly string[] = []): Promise<string> {
    const text = clean(body);
    const ids = [...new Set(mentions)].slice(0, 20);
    const dev = this.device;
    const id = dev.newId();
    await dev.db.writeTransaction(async (tx) => {
      const own = await tx.getOptional<{ tenant_id: string | null; event_id: string }>(
        "SELECT tenant_id, event_id FROM leads WHERE id = ?",
        [leadId],
      );
      const team = own
        ? null
        : await tx
            .getOptional<{ tenant_id: string | null; event_id: string }>(
              "SELECT tenant_id, event_id FROM team_conversations WHERE id = ?",
              [leadId],
            )
            .catch(() => null);
      const conv = own ?? team;
      // @relation(US-246, scope=range_start)
      // The mentioned colleagues (user ids) travel as the LWW path `mentions`
      const meta = await this.stamp(tx, ["leadId", "createdAt", "body", ...(ids.length ? ["mentions"] : [])]);
      // @relation(US-246, scope=range_end)
      const createdAt = new Date(dev.hlc.physical()).toISOString();
      await tx.execute(
        "INSERT INTO note_entries (id, tenant_id, lead_id, event_id, author_label, body, created_at, hlc, updated_at, edit_meta, mentions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          id,
          conv?.tenant_id ?? null,
          leadId,
          conv?.event_id ?? null,
          this.authorLabel,
          text,
          createdAt,
          meta.c.leadId!,
          createdAt,
          JSON.stringify(meta),
          JSON.stringify(ids),
        ],
      );
    });
    return id;
  }
  // @relation(US-210a, scope=range_end)

  /** The author edits the text (the server refuses edits of other people's entries: canEditNote). */
  async edit(id: string, body: string, mentions?: readonly string[]): Promise<void> {
    const text = clean(body);
    await this.device.db.writeTransaction(async (tx) => {
      const row = await tx.getOptional<NoteRow>("SELECT * FROM note_entries WHERE id = ?", [id]);
      if (!row) throw new NoteNotFound(id);
      const before = JSON.stringify([...parseMentions(row.mentions)].sort());
      const ids = mentions ? [...new Set(mentions)].slice(0, 20) : null;
      const mentionsChanged = ids !== null && JSON.stringify([...ids].sort()) !== before;
      if (row.body === text && !mentionsChanged) return;
      const meta = await this.stamp(tx, [
        ...(row.body === text ? [] : ["body"]),
        ...(mentionsChanged ? ["mentions"] : []),
      ]);
      const now = new Date(this.device.hlc.physical()).toISOString();
      await tx.execute(
        "UPDATE note_entries SET body = ?, edited_at = ?, updated_at = ?, edit_meta = ?, mentions = ? WHERE id = ?",
        [text, now, now, JSON.stringify(meta), mentionsChanged ? JSON.stringify(ids) : (row.mentions ?? "[]"), id],
      );
    });
  }

  /**
   * The author deletes the entry (final). One PATCH carries the tombstone (`deletedAt` in edit_meta),
   * then the row leaves the local table; the server's projection drops it too.
   */
  async remove(id: string): Promise<void> {
    await this.device.db.writeTransaction(async (tx) => {
      const row = await tx.getOptional<NoteRow>("SELECT * FROM note_entries WHERE id = ?", [id]);
      if (!row) throw new NoteNotFound(id);
      const deletedAt = new Date(this.device.hlc.physical()).toISOString();
      const meta = await this.stamp(tx, ["deletedAt"], { deletedAt });
      await tx.execute("UPDATE note_entries SET edit_meta = ? WHERE id = ?", [JSON.stringify(meta), id]);
      await tx.execute("DELETE FROM note_entries WHERE id = ?", [id]);
    });
  }

  /**
   * Share an entry with the event team (`visibility = team`, one LWW patch).
   * Used for the private legacy note of a conversation; the server refuses it from
   * anyone but the author. Sharing is one-way here: nothing on the phone makes an entry private again.
   */
  async share(id: string): Promise<void> {
    await this.device.db.writeTransaction(async (tx) => {
      const row = await tx.getOptional<NoteRow>("SELECT * FROM note_entries WHERE id = ?", [id]);
      if (!row) throw new NoteNotFound(id);
      const meta = await this.stamp(tx, ["visibility"], { visibility: "team" });
      await tx.execute("UPDATE note_entries SET edit_meta = ? WHERE id = ?", [JSON.stringify(meta), id]);
    });
  }

  /** The log of one conversation in its order (creation HLC, then id: the same on every replica). */
  async list(leadId: string): Promise<NoteRow[]> {
    return noteOrder(await this.device.db.getAll<NoteRow>("SELECT * FROM note_entries WHERE lead_id = ?", [leadId]));
  }
}
