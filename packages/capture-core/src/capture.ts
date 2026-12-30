// @relation(US-202, US-203, US-203b, US-204, US-212, REQ-F-036, scope=file)
// Card capture flow after the shutter.
//
//   shutter -> cardCaptured()   lead stored at once; the card is an opaque, encrypted native image ref
//                               (no base64 on the capture path, no plaintext file)
//   OCR     -> ocrArrived()     provisional name/company kept ON THE PHONE ONLY (capture_meta): they are
//                               shown with "?" but never written to the synced lead, so they never count
//                               as typed values; the server's fields fill the lead
//   step()                      OCR text goes to POST /api/extract first; the image is attached to the
//                               lead after that attempt, whatever its outcome (502/429/timeout/budget
//                               never block a photo), or after 20 s at the latest; the full
//                               image file is deleted once attached. Rows are processed independently,
//                               network failures retry with backoff.
//   undo -> undo()/restore()    tombstone (never syncs as a live lead); restorable for 10 s, then the
//                               image is deleted. Undo during a running step never queues the image.
//   sweep()                     files of leads that are gone (undo, erasure, retention, server delete)
//                               are deleted; wipe() deletes everything on sign-out / remote wipe.
//
// Per-capture bookkeeping lives in the local-only table `capture_meta` (inside the encrypted DB).
import type { ContactFields } from "@leadfair/domain";
import { contactOf, parseJson, type LeadRepo } from "./repo.ts";
import { parseCardText, displayLine, type ProvisionalFields, type TextLine } from "./ocr-fields.ts";

export type ServerState = "pending" | "applied" | "suggested" | "queued" | "later" | "failed" | "none";

export interface CaptureMetaRow {
  id: string;
  image_uri: string | null;
  cropped: number | null;
  ocr_text: string | null;
  provisional: string | null;
  suggestions: string | null;
  server: ServerState | null;
  online_at_capture: number | null;
  captured_ms: number | null;
  image_attached: number | null;
  ocr_sent_ms: number | null;
  /** JSON {field: value} of values this flow wrote from a server answer (not typed by the user) */
  applied: string | null;
  attempts: number | null;
  next_try_ms: number | null;
  undone_ms: number | null;
}

/** Fields the server may propose (subset of ContactFields the booth shows). */
export const SUGGESTABLE = [
  "firstName",
  "lastName",
  "company",
  "email",
  "phone",
  "mobile",
  "jobTitle",
  "website",
  "street",
  "city",
  "zip",
  "country",
] as const;
export type SuggestableField = (typeof SUGGESTABLE)[number];

export interface Suggestion {
  field: SuggestableField;
  current: string;
  proposed: string;
}

export interface ExtractResponse {
  status: "done" | "queued";
  fields?: Partial<Record<SuggestableField, string>>;
}

/** POST /api/extract. Throw for failures (an error with `status` for HTTP answers); return 200/202 bodies. */
export interface ExtractApi {
  extract(body: { ocrText?: string; image?: string; locale?: string; leadId: string }): Promise<ExtractResponse>;
}

export interface CaptureFlowDeps {
  repo: LeadRepo;
  api: ExtractApi | null;
  /** image ref -> data URL (native decrypt + base64, upload path only) */
  readImage(ref: string): Promise<string | null>;
  /** full image attached to the lead: delete the file (the thumbnail stays) */
  releaseImage?(ref: string): void;
  /** delete full image + thumbnail */
  deleteImage?(ref: string): void;
  /** delete every stored card whose ref is not in keep */
  sweepFiles?(keep: string[]): void;
  /** delete every stored card and the key */
  wipeFiles?(): void;
  online(): boolean;
  locale?: string;
  now?: () => number;
  /** timer seam for retries (tests pass a manual one) */
  schedule?(fn: () => void, ms: number): void;
  /** diagnostics (ids, counts and states only; never contact data): the device logs them as LEADFAIR_INS */
  trace?(name: string, attrs: Record<string, unknown>): void;
}

export const IMAGE_MAX_WAIT_MS = 20_000; // the photo never waits longer for the text
export const OCR_WAIT_MS = 5_000; // a capture without OCR text gets its image after 5 s
export const RESTORE_WINDOW_MS = 10_000;
export const MAX_TEXT_ATTEMPTS = 3;
export const DEDUPE_WINDOW_MS = 10_000;
/**
 * A fresh capture whose lead is briefly not on the phone is waited for, not forgotten: right after the upload a sync
 * checkpoint can lack the lead for a moment (without the wait, a CI emulator lost the OCR text and card files of such
 * captures). Erasure, retention and server deletes concern older leads.
 */
export const LEAD_GRACE_MS = 60_000;
/** Still being processed (text not settled or image not attached) and young: a missing lead is waited for. */
const waitsForLead = (
  m: { server?: string | null; image_attached?: number | null; captured_ms?: number | null; undone_ms?: number | null },
  now: number,
) => !m.undone_ms && (m.server === "pending" || !m.image_attached) && now - (m.captured_ms ?? 0) < LEAD_GRACE_MS;

export type TextOutcome = "applied" | "queued" | "later" | "failed" | "retry";

/** How a failed /api/extract call is handled (pure, tested). */
export function classifyExtractError(e: unknown): Exclude<TextOutcome, "applied" | "queued"> {
  const s = (e as { status?: number })?.status;
  if (s === 429) return "later"; // rate limit or LLM budget used up: the server reads the image later
  if (typeof s === "number" && s >= 400) return "failed"; // 4xx / 5xx: the image path still works
  return "retry"; // network, timeout, abort
}

const tokens = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .split(/[^a-z0-9@.]+/)
      .filter((t) => t.length >= 3),
  );
/** Jaccard similarity of the OCR tokens of two captures (same card read twice). */
export function sameCardText(a: string, b: string): boolean {
  const x = tokens(a),
    y = tokens(b);
  if (x.size < 3 || y.size < 3) return false;
  let inter = 0;
  for (const t of x) if (y.has(t)) inter++;
  return inter / (x.size + y.size - inter) >= 0.7;
}

export class CaptureFlow {
  private readonly d: CaptureFlowDeps;
  private readonly now: () => number;
  private running: Promise<void> | null = null;
  private again = false;
  private timer = false;
  /** images of captures being stored (lead written, capture record not yet): a sweep in between keeps their files */
  private storing = new Set<string>();

  constructor(d: CaptureFlowDeps) {
    this.d = d;
    this.now = d.now ?? (() => Date.now());
  }

  private get db() {
    return this.d.repo.device.db;
  }

  async meta(leadId: string): Promise<CaptureMetaRow | null> {
    return this.db.getOptional<CaptureMetaRow>("SELECT * FROM capture_meta WHERE id = ?", [leadId]);
  }

  private async setMeta(leadId: string, patch: Partial<Omit<CaptureMetaRow, "id">>): Promise<void> {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    await this.db.execute(`UPDATE capture_meta SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [
      ...keys.map((k) => (patch as Record<string, unknown>)[k] ?? null),
      leadId,
    ]);
  }

  /** The shutter result: a stored lead in one local transaction, before any OCR or network. */
  async cardCaptured(o: { eventId: string; capturedBy: string; uri: string; cropped: boolean }): Promise<string> {
    // the new lead changes the lead count, which starts a sweep (useCaptureFlow); a sweep between the lead and its
    // capture record would delete this card's files (CI: "stored=1 files=0" right after a capture)
    this.storing.add(o.uri);
    let leadId: string;
    try {
      leadId = await this.d.repo.create({ eventId: o.eventId, source: "card", capturedBy: o.capturedBy });
      await this.db.execute(
        "INSERT INTO capture_meta (id, image_uri, cropped, server, online_at_capture, captured_ms, image_attached, attempts) VALUES (?, ?, ?, 'pending', ?, ?, 0, 0)",
        [leadId, o.uri, o.cropped ? 1 : 0, this.d.online() ? 1 : 0, this.now()],
      );
    } finally {
      this.storing.delete(o.uri);
    }
    this.kick(OCR_WAIT_MS + 50);
    return leadId;
  }

  /**
   * On-device OCR text arrived. The parsed fields are kept as PROVISIONAL on the phone only. When the
   * same card was captured a moment ago (same text within 10 s: a dropout re-trigger), this capture is
   * undone and `duplicateOf` names the first one.
   */
  async ocrArrived(
    leadId: string,
    lines: readonly TextLine[] | string,
  ): Promise<{ name: string | null; company: string | null; provisional: boolean; duplicateOf?: string }> {
    const text = (typeof lines === "string" ? lines : lines.map((l) => l.text).join("\n")).slice(0, 10_000);
    const meta = await this.meta(leadId);
    const row = await this.d.repo.get(leadId);
    if (meta && !row && waitsForLead(meta, this.now())) {
      // the lead is not back from the sync yet: keep the text, it goes to the server once the lead is there
      this.d.trace?.("capture.lead_missing", { key: leadId, at: "ocr" });
      const text = (typeof lines === "string" ? lines : lines.map((l) => l.text).join("\n")).slice(0, 10_000);
      await this.setMeta(leadId, { ocr_text: text, provisional: JSON.stringify(parseCardText(lines)) });
      this.kick(1_000);
      return this.display(leadId);
    }
    if (!meta || !row || row.deleted_at) return { name: null, company: null, provisional: false };
    const recent = await this.db.getAll<CaptureMetaRow>(
      "SELECT * FROM capture_meta WHERE id != ? AND undone_ms IS NULL AND ocr_text IS NOT NULL AND captured_ms >= ?",
      [leadId, (meta.captured_ms ?? 0) - DEDUPE_WINDOW_MS],
    );
    const dup = recent.find((r) => sameCardText(r.ocr_text!, text));
    if (dup) {
      const other = await this.d.repo.get(dup.id);
      if (other && !other.deleted_at) {
        await this.undo(leadId, { restorable: false });
        return { ...(await this.display(dup.id)), duplicateOf: dup.id };
      }
    }
    const parsed = parseCardText(lines);
    await this.setMeta(leadId, { ocr_text: text, provisional: JSON.stringify(parsed) });
    this.kick(0);
    return this.display(leadId);
  }

  /** What the toast, stack and list show: typed/server values, else the provisional on-device values. */
  async display(leadId: string): Promise<{ name: string | null; company: string | null; provisional: boolean }> {
    const row = await this.d.repo.get(leadId);
    const meta = await this.meta(leadId);
    const c = row ? contactOf(row) : {};
    const real = displayLine(c);
    if (real.name) return { ...real, company: real.company ?? null, provisional: false };
    const prov = displayLine(parseJson<ProvisionalFields>(meta?.provisional, {}));
    return { name: prov.name, company: real.company ?? prov.company, provisional: !!prov.name };
  }

  async provisionalFields(leadId: string): Promise<ProvisionalFields> {
    return parseJson<ProvisionalFields>((await this.meta(leadId))?.provisional, {});
  }

  async suggestions(leadId: string): Promise<Suggestion[]> {
    return parseJson<Suggestion[]>((await this.meta(leadId))?.suggestions, []);
  }

  /** Accept one server suggestion: a normal user edit (syncs like typing). */
  async accept(leadId: string, field: SuggestableField): Promise<void> {
    const s = await this.suggestions(leadId);
    const hit = s.find((x) => x.field === field);
    if (!hit) return;
    await this.d.repo.updateContact(leadId, { [field]: hit.proposed } as ContactFields);
    await this.setMeta(leadId, { suggestions: JSON.stringify(s.filter((x) => x.field !== field)) });
  }

  async dismiss(leadId: string, field: SuggestableField): Promise<void> {
    const s = await this.suggestions(leadId);
    await this.setMeta(leadId, { suggestions: JSON.stringify(s.filter((x) => x.field !== field)) });
  }

  // @relation(REQ-F-036, scope=range_start)
  /**
   * Apply a server result. Only the user's own edits win: an empty field, or one still holding a value
   * this flow wrote from an earlier server answer, takes the server value; a value the user typed that
   * differs becomes a suggestion. Provisional on-device values are not in the lead at all.
   */
  async applyServer(
    leadId: string,
    fields: Partial<Record<SuggestableField, string>>,
  ): Promise<{ applied: SuggestableField[]; suggested: Suggestion[] }> {
    const meta = await this.meta(leadId);
    const row = await this.d.repo.get(leadId);
    if (!meta || !row || row.deleted_at) return { applied: [], suggested: [] };
    const current = contactOf(row) as Record<string, string | undefined>;
    const fromServer = parseJson<Record<string, string>>(meta.applied, {});
    const patch: Record<string, string> = {};
    const suggested: Suggestion[] = [];
    for (const f of SUGGESTABLE) {
      const proposed = fields[f]?.trim();
      if (!proposed) continue;
      const cur = current[f];
      if (cur === proposed) continue;
      if (!cur || cur === fromServer[f]) patch[f] = proposed;
      else suggested.push({ field: f, current: cur, proposed });
    }
    if (Object.keys(patch).length) {
      const ok = await this.d.repo.updateContact(leadId, patch as ContactFields).then(
        () => true,
        () => false,
      );
      if (!ok) return { applied: [], suggested: [] }; // undone meanwhile
    }
    const keep = (await this.suggestions(leadId)).filter((s) => !suggested.some((n) => n.field === s.field));
    await this.setMeta(leadId, {
      server: suggested.length ? "suggested" : "applied",
      applied: JSON.stringify({ ...fromServer, ...patch }),
      suggestions: JSON.stringify([...keep, ...suggested]),
    });
    return { applied: Object.keys(patch) as SuggestableField[], suggested };
  }
  // @relation(REQ-F-036, scope=range_end)

  /** Run step() again after `ms` (retries, the 5 s OCR wait); one timer at a time. */
  private kick(ms: number) {
    if (!this.d.schedule) return;
    if (ms <= 0) {
      void this.step().catch(() => {});
      return;
    }
    if (this.timer) return;
    this.timer = true;
    this.d.schedule(() => {
      this.timer = false;
      void this.step().catch(() => {});
    }, ms);
  }

  /** One pass over pending captures (after each capture, on reconnect, on app start, on retry timers). */
  step(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.runStep();
      } while (this.again);
    })().finally(() => (this.running = null));
    return this.running;
  }

  private async runStep(): Promise<void> {
    const rows = await this.db.getAll<CaptureMetaRow>("SELECT * FROM capture_meta ORDER BY captured_ms");
    this.d.trace?.("capture.step", {
      rows: rows.length,
      pending: rows.filter((r) => r.server === "pending").length,
      online: this.d.online(),
    });
    let nextWake = Infinity;
    for (const m of rows) {
      try {
        const wake = await this.processRow(m);
        if (wake !== null) nextWake = Math.min(nextWake, wake);
      } catch (e) {
        this.d.trace?.("capture.row_error", { key: m.id, error: (e as Error)?.name ?? "unknown" });
        // one row never stops the others; it is retried on the next pass
        nextWake = Math.min(nextWake, this.now() + 5_000);
      }
    }
    if (Number.isFinite(nextWake)) this.kick(Math.max(200, nextWake - this.now()));
    await this.sweep();
  }

  /** Returns the time this row wants another pass, or null. */
  private async processRow(m: CaptureMetaRow): Promise<number | null> {
    const t = this.now();
    if (m.undone_ms) {
      if (t - m.undone_ms >= RESTORE_WINDOW_MS) await this.forget(m.id);
      return m.undone_ms + RESTORE_WINDOW_MS;
    }
    const lead = await this.d.repo.get(m.id);
    const age = t - (m.captured_ms ?? 0);
    if (!lead && waitsForLead(m, t)) {
      this.d.trace?.("capture.lead_missing", { key: m.id, at: "step" });
      return t + 1_000;
    }
    if (!lead || lead.deleted_at) {
      this.d.trace?.("capture.forget", { key: m.id, reason: lead ? "deleted" : "gone" });
      await this.forget(m.id);
      return null;
    }
    let textDone = m.server !== "pending";
    let wake: number | null = null;
    if (!textDone) {
      if (!m.ocr_text) {
        if (age >= OCR_WAIT_MS) {
          await this.setMeta(m.id, { server: "none" });
          textDone = true;
        } else wake = (m.captured_ms ?? 0) + OCR_WAIT_MS;
      } else if (this.d.api && this.d.online() && (m.next_try_ms ?? 0) <= t) {
        textDone = (await this.sendOcr(m)) !== "retry";
        if (!textDone) wake = (await this.meta(m.id))?.next_try_ms ?? t + 5_000;
      } else {
        this.d.trace?.("capture.text_wait", {
          key: m.id,
          online: this.d.online(),
          api: !!this.d.api,
          nextTry: m.next_try_ms ?? 0,
        });
        wake = Math.max(m.next_try_ms ?? 0, t + 5_000);
      }
    }
    const fresh = await this.meta(m.id);
    if (!fresh || fresh.undone_ms) return null;
    // the photo goes after the text attempt, or after 20 s at the latest: never blocked by extraction
    const attempted = textDone || (fresh.attempts ?? 0) > 0 || age >= IMAGE_MAX_WAIT_MS;
    if (!fresh.image_attached && attempted) await this.attachImage(fresh);
    else if (!fresh.image_attached) wake = Math.min(wake ?? Infinity, (m.captured_ms ?? 0) + IMAGE_MAX_WAIT_MS);
    return wake;
  }

  private async sendOcr(m: CaptureMetaRow): Promise<TextOutcome> {
    const attempts = (m.attempts ?? 0) + 1;
    await this.setMeta(m.id, { ocr_sent_ms: this.now(), attempts });
    let outcome: TextOutcome;
    let status: number | string | null = null;
    this.d.trace?.("capture.text_send", { key: m.id, attempt: attempts });
    try {
      const r = await this.d.api!.extract({
        ocrText: m.ocr_text!,
        leadId: m.id,
        ...(this.d.locale ? { locale: this.d.locale } : {}),
      });
      if (r.status === "done" && r.fields) {
        await this.applyServer(m.id, r.fields);
        this.d.trace?.("capture.text_result", { key: m.id, outcome: "applied" });
        return "applied";
      }
      outcome = "queued"; // the server extracts from the image later
    } catch (e) {
      status = (e as { status?: number })?.status ?? (e as Error)?.name ?? null;
      outcome = classifyExtractError(e);
      if (outcome === "retry" && attempts >= MAX_TEXT_ATTEMPTS) outcome = "failed";
    }
    this.d.trace?.("capture.text_result", { key: m.id, outcome, status });
    if (outcome === "retry") await this.setMeta(m.id, { next_try_ms: this.now() + 2_000 * 2 ** attempts });
    else await this.setMeta(m.id, { server: outcome });
    return outcome;
  }

  /** Attach the decrypted image to the lead, unless it was undone meanwhile. */
  private async attachImage(m: CaptureMetaRow): Promise<void> {
    if (!m.image_uri) {
      await this.setMeta(m.id, { image_attached: 1 });
      return;
    }
    const dataUrl = await this.d.readImage(m.image_uri);
    const fresh = await this.meta(m.id);
    const lead = await this.d.repo.get(m.id);
    if (!fresh || fresh.undone_ms || !lead || lead.deleted_at) return; // undone while reading: never queue the image
    if (dataUrl && !lead.card_image) {
      const ok = await this.d.repo.setCardImage(m.id, dataUrl).then(
        () => true,
        () => false,
      );
      if (!ok) return;
    }
    await this.setMeta(m.id, { image_attached: 1 });
    this.d.releaseImage?.(m.image_uri); // the image now lives only in the encrypted DB until the upload is acknowledged
  }

  /** "Adjust crop" result (system document scanner) replaces the uncropped capture's image. */
  async replaceImage(leadId: string, uri: string, cropped: boolean): Promise<void> {
    const m = await this.meta(leadId);
    if (!m) return;
    if (m.image_uri && m.image_uri !== uri) this.d.deleteImage?.(m.image_uri);
    if (m.image_attached) await this.d.repo.setCardImage(leadId, null);
    await this.setMeta(leadId, { image_uri: uri, cropped: cropped ? 1 : 0, image_attached: 0 });
    this.kick(0);
  }

  /**
   * Undo (toast within 5 s, stack row within 60 s): the lead is tombstoned at once; the image is kept
   * for the 10 s restore window, then deleted by the sweep.
   */
  async undo(leadId: string, o: { restorable?: boolean } = {}): Promise<void> {
    await this.d.repo.discard(leadId);
    if (o.restorable === false) await this.forget(leadId);
    else await this.setMeta(leadId, { undone_ms: this.now() });
    this.kick(RESTORE_WINDOW_MS + 50);
  }

  /** "Restore" within 10 s of an undo (stack sheet). */
  async restore(leadId: string): Promise<boolean> {
    const m = await this.meta(leadId);
    if (!m?.undone_ms || this.now() - m.undone_ms > RESTORE_WINDOW_MS) return false;
    await this.d.repo.restoreDiscarded(leadId);
    await this.setMeta(leadId, { undone_ms: null });
    this.kick(0);
    return true;
  }

  private async forget(leadId: string): Promise<void> {
    const m = await this.meta(leadId);
    if (m?.image_uri) this.d.deleteImage?.(m.image_uri);
    await this.db.execute("DELETE FROM capture_meta WHERE id = ?", [leadId]);
  }

  /**
   * Erasure / retention / server deletes: a capture whose lead is gone from the phone
   * (sync removed it) loses its bookkeeping and image; any stored file without a capture is deleted.
   */
  async sweep(): Promise<void> {
    const rows = await this.db.getAll<{
      id: string;
      image_uri: string | null;
      undone_ms: number | null;
      captured_ms: number | null;
      server: string | null;
      image_attached: number | null;
    }>("SELECT id, image_uri, undone_ms, captured_ms, server, image_attached FROM capture_meta");
    const keep: string[] = [...this.storing];
    for (const r of rows) {
      const lead = await this.d.repo.get(r.id);
      if (!lead && waitsForLead(r, this.now())) {
        if (r.image_uri) keep.push(r.image_uri); // not back from the sync yet (LEAD_GRACE_MS)
      } else if (!lead || (lead.deleted_at && !r.undone_ms)) await this.forget(r.id);
      else if (r.image_uri) keep.push(r.image_uri);
    }
    for (const u of this.storing) if (!keep.includes(u)) keep.push(u); // a capture that started during this sweep
    this.d.sweepFiles?.(keep);
  }

  /** Sign-out / remote wipe: every stored card and its key (the session clears the DB). */
  wipe(): void {
    this.d.wipeFiles?.();
  }
}

/** Undo stack of the camera screen: captures stay undoable for 60 s (XG-TR-2). Pure. */
export class UndoStack {
  static readonly WINDOW_MS = 60_000;
  private items: { leadId: string; at: number; label: string; detail: string }[] = [];
  private readonly now: () => number;
  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }
  push(leadId: string, label: string, detail = "") {
    this.items = [{ leadId, at: this.now(), label, detail }, ...this.items.filter((i) => i.leadId !== leadId)];
  }
  remove(leadId: string) {
    this.items = this.items.filter((i) => i.leadId !== leadId);
  }
  relabel(leadId: string, label: string, detail?: string) {
    this.items = this.items.map((i) => (i.leadId === leadId ? { ...i, label, detail: detail ?? i.detail } : i));
  }
  canUndo(leadId: string): boolean {
    const i = this.items.find((x) => x.leadId === leadId);
    return !!i && this.now() - i.at <= UndoStack.WINDOW_MS;
  }
  /** newest first, only rows still inside the window */
  list(): { leadId: string; at: number; label: string; detail: string; leftMs: number; ageMs: number }[] {
    const t = this.now();
    this.items = this.items.filter((i) => t - i.at <= UndoStack.WINDOW_MS);
    return this.items.map((i) => ({ ...i, leftMs: UndoStack.WINDOW_MS - (t - i.at), ageMs: t - i.at }));
  }
}

/** "Badge ···1234" for an ID-only badge row. */
export function badgeLabel(rawQr: string | null | undefined): string {
  const digits = (rawQr ?? "").replace(/[^0-9A-Za-z]/g, "");
  return digits.length ? `···${digits.slice(-4)}` : "";
}

// @relation(US-214-AC2, scope=range_start)
/**
 * Returning to the foreground shows the screen that was active (a half-filled
 * lead keeps its input); the camera opens by itself only on a cold start with an active event (app/index.tsx) and
 * stays one tap away. Only a share in flight changes the screen: it goes to the import screen.
 */
export function foregroundRoute(pendingShare: boolean): "/import" | null {
  return pendingShare ? "/import" : null;
}
// @relation(US-214-AC2, scope=range_end)

// @relation(US-214, scope=range_start)
/** Choosing an event (null -> id while signed in) opens the camera. */
export function shouldOpenCameraOnEvent(
  prev: string | null | undefined,
  next: string | null | undefined,
  ready: boolean,
): boolean {
  return ready && !prev && !!next;
}
// @relation(US-214, scope=range_end)

/**
 * The system back (gesture or button) and the close button on the camera. Back returns to
 * the screen before the camera; when the camera is the first screen of the stack (cold start with an active event,
 * an event just chosen; back from an import) it goes to the lead list instead of leaving the app. Only the list
 * (the root) lets the system close the app.
 */
export function cameraBack(canGoBack: boolean): { kind: "back" } | { kind: "replace"; to: "/(tabs)" } {
  return canGoBack ? { kind: "back" } : { kind: "replace", to: "/(tabs)" };
}

// @relation(US-201, scope=range_start)
/** Last used capture mode (the camera reopens in it). Badge/QR merged into "code". */
export type CaptureMode = "card" | "code" | "batch";
// @relation(US-201, scope=range_end)
// @relation(US-116, scope=range_start)
/**
 * The mode the camera opens in for an event: the mode last used for this
 * event; else the event's camera default from its badge source ('card' for ID-only / no badge codes);
 * else the last used mode overall.
 */
export async function startMode(
  db: { getOptional<T>(sql: string, p?: unknown[]): Promise<T | null> },
  eventId: string | null | undefined,
): Promise<CaptureMode> {
  if (eventId) {
    const own = (
      await db.getOptional<{ value: string | null }>("SELECT value FROM local_kv WHERE id = ?", [
        `capture.mode.event:${eventId}`,
      ])
    )?.value;
    if (own === "card" || own === "code" || own === "batch") return own;
    const d = (
      await db.getOptional<{ camera_default: string | null }>("SELECT camera_default FROM events WHERE id = ?", [
        eventId,
      ])
    )?.camera_default;
    if (d === "card") return "card";
    if (d === "badge") return "code";
  }
  return lastMode(db);
}
// @relation(US-116, scope=range_end)

export async function lastMode(db: {
  getOptional<T>(sql: string, p?: unknown[]): Promise<T | null>;
}): Promise<CaptureMode> {
  const r = await db.getOptional<{ value: string | null }>("SELECT value FROM local_kv WHERE id = 'capture.mode'");
  const v = r?.value;
  if (v === "card" || v === "batch") return v;
  return "code"; // default, and the former "badge" / "qr"
}
