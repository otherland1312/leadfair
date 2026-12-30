// @relation(REQ-F-037, scope=file)
// What the user sees about sync (flow c): one status per lead and the offline banner.
import type { Questionnaire } from "@leadfair/domain";
import { validate } from "@leadfair/questionnaire-engine";
import type { LeadRow } from "./schema.ts";
import { answersOf } from "./repo.ts";

// @relation(REQ-F-037, scope=range_start)
/** states: local, queued, synced, CRM-written, error (+ "syncing" while on the wire). */
export type LeadStatus = "local" | "queued" | "syncing" | "synced" | "crm" | "error";
// @relation(REQ-F-037, scope=range_end)

export interface StatusInputs {
  pending: Set<string>;
  uploading: Set<string>;
  issues: Set<string>;
}

export function leadStatus(r: LeadRow, s: StatusInputs): LeadStatus {
  if (s.issues.has(r.id) || r.crm_status === "error") return "error";
  if (s.pending.has(r.id)) return s.uploading.has(r.id) ? "syncing" : r.completed_at ? "queued" : "local";
  if (r.crm_status === "synced") return "crm";
  return "synced";
}

export interface LeadListItem {
  row: LeadRow;
  status: LeadStatus;
  /** required answers still missing (incomplete draft) */
  missing: number;
  needsYou: boolean;
}

/** "Needs you" leads first (error, incomplete), then newest first (lead-list-item spec). */
export function buildList(rows: LeadRow[], q: Questionnaire | null, s: StatusInputs): LeadListItem[] {
  const items = rows.map((row) => {
    const status = leadStatus(row, s);
    const missing = q && !row.completed_at ? validate(q, answersOf(row)).missingRequired.length : 0;
    // a CRM-only error is the office's job: it does not jump to the top of the booth list
    return {
      row,
      status,
      missing,
      needsYou: status === "error" && !(row.crm_status === "error" && !s.issues.has(row.id)),
    };
  });
  return items.sort(
    (a, b) =>
      Number(b.needsYou) - Number(a.needsYou) ||
      (a.row.captured_at < b.row.captured_at ? 1 : a.row.captured_at > b.row.captured_at ? -1 : 0),
  );
}

export interface Counters {
  today: number;
  onPhone: number;
  inCrm: number;
}

export function counters(items: LeadListItem[], todayIso: string): Counters {
  return {
    today: items.filter((i) => i.row.captured_at.slice(0, 10) === todayIso.slice(0, 10)).length,
    onPhone: items.filter((i) => i.status === "local" || i.status === "queued" || i.status === "syncing").length,
    inCrm: items.filter((i) => i.status === "crm").length,
  };
}

// ---------------------------------------------------------------- offline banner (offline-banner.md)

export type Banner =
  | { kind: "hidden" }
  | { kind: "offline"; unsent: number }
  | { kind: "syncing"; done: number; total: number }
  | { kind: "online"; sent: number }
  | { kind: "needs"; count: number };

export interface BannerInput {
  online: boolean;
  /** leads not yet on the server */
  unsent: number;
  uploading: boolean;
  needsYou: number;
}

/**
 * Banner state machine with injected time: "offline" only after 3 s without network (no flicker
 * on hall Wi-Fi hand-overs), "back online" for the toast duration after everything was sent.
 */
export class BannerTracker {
  private offlineSince: number | null = null;
  private wasBehind = false;
  private syncTotal = 0;
  private allSentAt: number | null = null;
  private sentCount = 0;
  private readonly offlineDelayMs: number;
  private readonly onlineShowMs: number;

  constructor(o: { offlineDelayMs?: number; onlineShowMs: number }) {
    this.offlineDelayMs = o.offlineDelayMs ?? 3000;
    this.onlineShowMs = o.onlineShowMs;
  }

  update(i: BannerInput, now: number): Banner {
    if (!i.online) {
      this.offlineSince ??= now;
    } else {
      this.offlineSince = null;
    }
    const offlineShown = this.offlineSince !== null && now - this.offlineSince >= this.offlineDelayMs;
    if (i.unsent > 0) {
      if (!this.wasBehind) this.syncTotal = 0;
      this.wasBehind = true;
      this.syncTotal = Math.max(this.syncTotal, i.unsent);
      this.allSentAt = null;
    } else if (this.wasBehind && i.online) {
      this.wasBehind = false;
      this.sentCount = this.syncTotal;
      this.allSentAt = now;
    }
    if (i.needsYou > 0) return { kind: "needs", count: i.needsYou };
    if (offlineShown) return { kind: "offline", unsent: i.unsent };
    if (i.online && i.unsent > 0 && i.uploading)
      return { kind: "syncing", done: this.syncTotal - i.unsent, total: this.syncTotal };
    if (this.allSentAt !== null && now - this.allSentAt < this.onlineShowMs)
      return { kind: "online", sent: this.sentCount };
    return { kind: "hidden" };
  }
}
