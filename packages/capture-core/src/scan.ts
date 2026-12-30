// @relation(REQ-F-024, scope=file)
// Quick-scan loop logic (flow a): every scan becomes a stored lead at once, offline;
// questions come later. The camera screen only renders the outcome and plays its haptic.
import { decodeBadge, displayName, type BadgePattern } from "@leadfair/badge-decode";
import type { LeadRepo } from "./repo.ts";
import type { LeadRow } from "./schema.ts";

/** Haptic keys of the design tokens (`feedback.*`). */
export type Haptic = "capture" | "success" | "warning" | "error" | "select";

export type ScanMode = "card" | "badge" | "qr";

export type ScanOutcome =
  | { kind: "captured"; leadId: string; name: string | null; company: string | null; haptic: "capture" }
  | { kind: "badge_queued"; leadId: string; haptic: "capture" }
  | { kind: "card_saved"; leadId: string; haptic: "capture" }
  | { kind: "duplicate"; leadId: string; at: string; by: string; haptic: "warning" }
  | { kind: "unreadable"; failures: number; offerManual: boolean; haptic: "error" };

export class QuickScan {
  private readonly repo: LeadRepo;
  private readonly eventId: string;
  private readonly capturedBy: string;
  private readonly patterns: readonly BadgePattern[];
  private failures = 0;
  /** last code seen, to ignore the same code held in front of the camera (no duplicate burst) */
  private last: { payload: string; at: number } | null = null;
  private readonly now: () => number;

  constructor(
    repo: LeadRepo,
    o: { eventId: string; capturedBy: string; patterns?: readonly BadgePattern[]; now?: () => number },
  ) {
    this.repo = repo;
    this.eventId = o.eventId;
    this.capturedBy = o.capturedBy;
    this.patterns = o.patterns ?? [];
    this.now = o.now ?? (() => Date.now());
  }

  /** A code read by the camera in Badge or QR mode. Returns null for a repeat of the same code within 2.5 s. */
  async code(payload: string, mode: Exclude<ScanMode, "card">): Promise<ScanOutcome | null> {
    const now = this.now();
    if (this.last && this.last.payload === payload && now - this.last.at < 2500) return null;
    this.last = { payload, at: now };
    const d = decodeBadge(payload, this.patterns);
    if (d.kind === "empty" || (mode === "qr" && d.kind === "badge_id")) return this.unreadable();
    const raw = payload.trim();
    const dup = await this.repo.findDuplicate(this.eventId, {
      rawQr: raw,
      ...(d.kind === "vcard" || d.kind === "mecard" ? (d.fields.email ? { email: d.fields.email } : {}) : {}),
    });
    if (dup) return this.duplicate(dup);
    this.failures = 0;
    const source = mode === "badge" ? "badge" : "qr";
    if (d.kind === "vcard" || d.kind === "mecard") {
      const leadId = await this.repo.create({
        eventId: this.eventId,
        source,
        capturedBy: this.capturedBy,
        contact: d.fields,
        rawQr: raw,
      });
      return {
        kind: "captured",
        leadId,
        name: displayName(d.fields),
        company: d.fields.company ?? null,
        haptic: "capture",
      };
    }
    // @relation(REQ-F-023, scope=range_start)
    // Badge id or URL: stored raw; the server resolves it through the event's provider.
    const leadId = await this.repo.create({ eventId: this.eventId, source, capturedBy: this.capturedBy, rawQr: raw });
    // @relation(REQ-F-023, scope=range_end)
    return { kind: "badge_queued", leadId, haptic: "capture" };
  }

  // @relation(REQ-F-021, scope=range_start)
  /** A card photo (data URL). Extraction runs on the server when online (MVP scope). */
  async card(imageDataUrl: string | null): Promise<ScanOutcome> {
    if (!imageDataUrl || !/^data:image\/(jpeg|png|webp);base64,./.test(imageDataUrl)) return this.unreadable();
    this.failures = 0;
    const leadId = await this.repo.create({
      eventId: this.eventId,
      source: "card",
      capturedBy: this.capturedBy,
      cardImage: imageDataUrl,
    });
    return { kind: "card_saved", leadId, haptic: "capture" };
  }
  // @relation(REQ-F-021, scope=range_end)

  /** Undo from the toast: a real delete (tombstone), not a hide. */
  async undo(leadId: string): Promise<void> {
    await this.repo.discard(leadId);
  }

  private unreadable(): ScanOutcome {
    this.failures++;
    return { kind: "unreadable", failures: this.failures, offerManual: this.failures >= 2, haptic: "error" };
  }

  private duplicate(r: LeadRow): ScanOutcome {
    return { kind: "duplicate", leadId: r.id, at: r.captured_at, by: r.captured_by, haptic: "warning" };
  }
}
