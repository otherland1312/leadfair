// @relation(REQ-F-035, scope=file)
// Lead repository of the capture app (SPEC-01). Every change is a local SQLite transaction that
//   1. writes the new values into the `leads` row (the UI reads it at once, offline),
//   2. stamps each changed field with an HLC and records the HLC it last saw (`edit_meta`),
//   3. persists the HLC state.
// The write lands in the upload queue (PowerSync CRUD); the uploader turns it into per-field patches.
// Nothing here needs a network.
import type {
  Answers,
  AnswerValue,
  ContactFields,
  ContactType,
  Consent,
  Questionnaire,
  CaptureSource,
  Rating,
} from "@leadfair/domain";
import { score as ruleScore, validate, type Validation } from "@leadfair/questionnaire-engine";
import type { Device } from "./device.ts";
import type { LocalTx } from "./localdb.ts";
import {
  CONTACT_COLUMNS,
  JSON_COLUMNS,
  SCALAR_COLUMNS,
  type ContactColumn,
  type EventRow,
  type LeadRow,
} from "./schema.ts";

export class LeadNotFound extends Error {}
export class LeadDiscarded extends Error {}

export interface EditMeta {
  /** mutation id: idempotency key on the server */
  m: string;
  /** path -> HLC of this write */
  c: Record<string, string>;
  /** path -> HLC the device last saw from the server (null = none) */
  b: Record<string, string | null>;
  /** values of paths that have no column of their own (note_entry `deletedAt`, `visibility`) */
  v?: Record<string, unknown>;
}

export interface NewLead {
  eventId: string;
  source: CaptureSource;
  capturedBy: string;
  contact?: ContactFields;
  rawQr?: string;
  cardImage?: string;
}

const CONTACT_KEY_TO_COLUMN = Object.fromEntries(Object.entries(CONTACT_COLUMNS).map(([c, k]) => [k, c])) as Record<
  keyof ContactFields,
  ContactColumn
>;

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function contactOf(r: LeadRow): ContactFields {
  const out: Record<string, string> = {};
  for (const [col, key] of Object.entries(CONTACT_COLUMNS)) {
    const v = r[col as ContactColumn];
    if (v) out[key] = v;
  }
  return out as ContactFields;
}

export const answersOf = (r: LeadRow): Answers => parseJson<Answers>(r.answers, {});
export const consentOf = (r: LeadRow): Consent | null => parseJson<Consent | null>(r.consent, null);

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export class LeadRepo {
  readonly device: Device;
  constructor(device: Device) {
    this.device = device;
  }

  private nowIso() {
    return new Date(this.device.hlc.physical()).toISOString();
  }

  /** Create a lead (scan, QR, manual). The id is a client UUIDv7, so creates never conflict. */
  async create(n: NewLead): Promise<string> {
    const id = this.device.newId();
    const cols: Record<string, unknown> = {
      event_id: n.eventId,
      source: n.source,
      captured_by: n.capturedBy,
      captured_at: this.nowIso(),
      status: "draft",
      answers: {},
    };
    for (const [k, v] of Object.entries(n.contact ?? {}))
      if (v && v.trim()) cols[CONTACT_KEY_TO_COLUMN[k as keyof ContactFields]] = v.trim();
    if (n.rawQr) cols.raw_qr = n.rawQr;
    if (n.cardImage) cols.card_image = n.cardImage;
    await this.write(id, cols, { create: true });
    return id;
  }

  /**
   * Re-create (or overwrite) a lead from kept path values (parked-lead retry). Every path is
   * stamped again, so it uploads as a fresh write.
   */
  async restore(id: string, values: Record<string, unknown>): Promise<void> {
    const cols: Record<string, unknown> = { answers: {} };
    const answers: Record<string, unknown> = {};
    const colOf: Record<string, string> = {
      ...Object.fromEntries(Object.entries(SCALAR_COLUMNS).map(([c, p]) => [p, c])),
      ...Object.fromEntries(Object.entries(CONTACT_COLUMNS).map(([c, k]) => [`contact.${k}`, c])),
    };
    for (const [path, value] of Object.entries(values)) {
      if (path.startsWith("answers.")) {
        if (value !== null) answers[path.slice(8)] = value;
      } else if (colOf[path]) cols[colOf[path]] = value;
    }
    cols.answers = answers;
    const exists = await this.get(id);
    if (!exists) cols.status = "draft";
    await this.write(id, cols, { create: !exists });
  }

  /** Patch the consent inside the write transaction (two quick toggles never lose one). */
  async patchConsent(
    id: string,
    patch: Partial<Consent> & { capturedAt: string; noticeVersion: string },
  ): Promise<void> {
    await this.writeWith(id, (row) => {
      const cur = consentOf(row) ?? { marketingEmail: false };
      return { consent: { ...cur, ...patch } };
    });
  }

  /** Contact edit. Refused for a discarded lead (an undo races with a late server answer). */
  async updateContact(id: string, patch: ContactFields): Promise<void> {
    const cols: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      const col = CONTACT_KEY_TO_COLUMN[k as keyof ContactFields];
      if (col) cols[col] = v && String(v).trim() ? String(v).trim() : null;
    }
    await this.writeWith(id, (row) => {
      if (row.deleted_at) throw new LeadDiscarded(id);
      return cols;
    });
  }

  async setAnswer(id: string, questionId: string, value: AnswerValue | null): Promise<void> {
    await this.writeWith(id, (row) => {
      const answers = { ...answersOf(row) };
      if (value === null || (Array.isArray(value) && value.length === 0) || value === "") delete answers[questionId];
      else answers[questionId] = value;
      return { answers };
    });
  }

  // @relation(US-202, scope=range_start)
  /** Attach the card image (data URL) after the capture: off the capture path. Refused for a discarded lead. */
  async setCardImage(id: string, dataUrl: string | null): Promise<void> {
    await this.writeWith(id, (row) => {
      if (row.deleted_at) throw new LeadDiscarded(id);
      return { card_image: dataUrl };
    });
  }
  // @relation(US-202, scope=range_end)

  // @relation(US-204, scope=range_start)
  /** Bring back a lead discarded a moment ago (restore after an undo). */
  async restoreDiscarded(id: string): Promise<void> {
    await this.write(id, { deleted_at: null });
  }
  // @relation(US-204, scope=range_end)

  // @relation(US-219, scope=range_start)
  /** One-tap A/B/C gut rating; null clears it. Not on a discarded lead. */
  async setRating(id: string, rating: Rating | null): Promise<void> {
    await this.writeWith(id, (row) => {
      if (row.deleted_at) throw new LeadDiscarded(id);
      return { rating };
    });
  }
  // @relation(US-219, scope=range_end)

  // @relation(US-218, scope=range_start)
  /** Contact type; null = prospect. Not on a discarded lead. */
  async setContactType(id: string, contactType: ContactType | null): Promise<void> {
    await this.writeWith(id, (row) => {
      if (row.deleted_at) throw new LeadDiscarded(id);
      return { contact_type: contactType };
    });
  }
  // @relation(US-218, scope=range_end)

  /** The visitor's language (lead.visitor_language, LWW path); not on a discarded lead. */
  async setVisitorLanguage(id: string, lang: string): Promise<void> {
    await this.writeWith(id, (row) => {
      if (row.deleted_at) throw new LeadDiscarded(id);
      return { visitor_language: lang };
    });
  }

  async setNotes(id: string, notes: string): Promise<void> {
    await this.write(id, { notes: notes.trim() ? notes : null });
  }

  async setConsent(id: string, consent: Consent | null): Promise<void> {
    await this.write(id, { consent });
  }

  // @relation(REQ-F-012, scope=range_start)
  /** Complete the lead if no required answer is missing. Hidden questions never block. */
  async complete(id: string, q: Questionnaire): Promise<Validation> {
    const row = await this.get(id);
    if (!row) throw new LeadNotFound(id);
    const v = validate(q, answersOf(row));
    if (v.canComplete) await this.write(id, { completed_at: row.completed_at ?? this.nowIso() });
    return v;
  }
  // @relation(REQ-F-012, scope=range_end)

  /** Undo / delete: a tombstone with an HLC (ADR-003), so it orders like any other edit. */
  async discard(id: string): Promise<void> {
    await this.write(id, { deleted_at: this.nowIso() });
  }

  async get(id: string): Promise<LeadRow | null> {
    return this.device.db.getOptional<LeadRow>("SELECT * FROM leads WHERE id = ?", [id]);
  }

  async list(eventId: string): Promise<LeadRow[]> {
    return this.device.db.getAll<LeadRow>(
      "SELECT * FROM leads WHERE event_id = ? AND deleted_at IS NULL ORDER BY captured_at DESC, id DESC",
      [eventId],
    );
  }

  async event(eventId: string): Promise<{ row: EventRow; questionnaire: Questionnaire } | null> {
    const row = await this.device.db.getOptional<EventRow>("SELECT * FROM events WHERE id = ?", [eventId]);
    if (!row) return null;
    return {
      row,
      questionnaire: parseJson<Questionnaire>(row.questionnaire, {
        id: "none",
        title: "",
        questions: [],
        scoreRules: [],
      }),
    };
  }

  async events(): Promise<EventRow[]> {
    return this.device.db.getAll<EventRow>("SELECT * FROM events ORDER BY starts_on, name");
  }

  /** Duplicate check inside one event (flow a): same badge/QR payload, or same e-mail. */
  async findDuplicate(eventId: string, o: { rawQr?: string; email?: string }): Promise<LeadRow | null> {
    if (o.rawQr) {
      const r = await this.device.db.getOptional<LeadRow>(
        "SELECT * FROM leads WHERE event_id = ? AND deleted_at IS NULL AND raw_qr = ? LIMIT 1",
        [eventId, o.rawQr],
      );
      if (r) return r;
    }
    if (o.email) {
      return this.device.db.getOptional<LeadRow>(
        "SELECT * FROM leads WHERE event_id = ? AND deleted_at IS NULL AND lower(email) = lower(?) LIMIT 1",
        [eventId, o.email.trim()],
      );
    }
    return null;
  }

  private write(id: string, cols: Record<string, unknown>, o: { create?: boolean } = {}) {
    return this.writeWith(id, () => cols, o);
  }

  private async writeWith(
    id: string,
    build: (row: LeadRow) => Record<string, unknown>,
    o: { create?: boolean } = {},
  ): Promise<void> {
    const dev = this.device;
    await dev.db.writeTransaction(async (tx: LocalTx) => {
      const row = o.create ? null : await tx.getOptional<LeadRow>("SELECT * FROM leads WHERE id = ?", [id]);
      if (!o.create && !row) throw new LeadNotFound(id);
      const cols = build(row ?? ({} as LeadRow));
      const fieldHlc = parseJson<Record<string, string>>(row?.field_hlc, {});

      // Paths this write changes. Answers are a map: one path per changed question.
      const paths: string[] = [];
      for (const [col, value] of Object.entries(cols)) {
        if (col === "answers") {
          const before = row ? answersOf(row) : {};
          const after = value as Answers;
          for (const k of new Set([...Object.keys(before), ...Object.keys(after)]))
            if (o.create || !same(before[k], after[k])) paths.push(`answers.${k}`);
        } else {
          const path =
            (SCALAR_COLUMNS as Record<string, string>)[col] ??
            (CONTACT_COLUMNS[col as ContactColumn] ? `contact.${CONTACT_COLUMNS[col as ContactColumn]}` : null);
          if (!path) throw new Error(`column ${col} is not device-writable`);
          const old = row
            ? JSON_COLUMNS.has(col)
              ? parseJson(row[col as keyof LeadRow] as string, null)
              : row[col as keyof LeadRow]
            : undefined;
          if (o.create || !same(old, value)) paths.push(path);
        }
      }
      if (!paths.length) return;

      const meta: EditMeta = { m: dev.newId(), c: {}, b: {} };
      for (const p of paths) dev.hlc.receive(fieldHlc[p]);
      for (const p of paths) {
        meta.c[p] = dev.hlc.now();
        meta.b[p] = fieldHlc[p] ?? null;
      }
      await dev.persistClock(tx);

      const names = Object.keys(cols);
      const values = names.map((c) =>
        JSON_COLUMNS.has(c) ? (cols[c] === null ? null : JSON.stringify(cols[c])) : (cols[c] ?? null),
      );
      const updatedAt = new Date(dev.hlc.physical()).toISOString();
      if (o.create) {
        const all = ["id", ...names, "edit_meta", "updated_at"];
        await tx.execute(`INSERT INTO leads (${all.join(", ")}) VALUES (${all.map(() => "?").join(", ")})`, [
          id,
          ...values,
          JSON.stringify(meta),
          updatedAt,
        ]);
      } else {
        await tx.execute(
          `UPDATE leads SET ${[...names, "edit_meta", "updated_at"].map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
          [...values, JSON.stringify(meta), updatedAt, id],
        );
      }
    });
  }
}

// @relation(REQ-F-040, scope=range_start)
/** Score shown on the device: the server's value once synced, else the same engine offline. */
export function displayScore(q: Questionnaire, r: LeadRow, pending: boolean): number {
  if (!pending && r.score !== null && r.score !== undefined) return r.score;
  return ruleScore(q, { answers: answersOf(r) }).score;
}
// @relation(REQ-F-040, scope=range_end)
