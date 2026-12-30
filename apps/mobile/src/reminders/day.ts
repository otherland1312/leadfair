// @relation(US-331, US-211, US-303, US-205, scope=file)
// Booth-day logic: the end-of-day verdict, "Unfinished" and the
// "Needs you" grouping, the first missing step of a conversation, the delete case
//  and the row title (no "Name follows when online" while online).
// The booth-day helpers live here next to the reminders. Pure: node-tested (day.test.ts), no React Native imports.
import { displayLine, badgeLabel, parseJson, type LeadListItem, type LeadRow } from "@leadfair/capture-core";
import { CONTACT_TYPE, type ContactType, type SyncState } from "@leadfair/design-tokens/vocab";
import type { Question } from "@leadfair/domain";

// @relation(US-331-AC1, scope=range_start)
/** A lead pending longer than this gets its cause named in the verdict. */
export const STALE_MS = 60 * 60 * 1000;
// @relation(US-331-AC1, scope=range_end)

/** Local calendar day "YYYY-MM-DD" (the booth's day, not UTC). */
export function dayKey(d: Date | number | string): string {
  const x = new Date(d);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`;
}

export const isToday = (iso: string, now: number) => dayKey(iso) === dayKey(now);

// @relation(US-218-AC2, scope=range_start)
/** Sales types keep the questionnaire; competitor, applicant, press, other collapse it. */
export function isSales(row: Pick<LeadRow, "contact_type">): boolean {
  const t = (row.contact_type ?? "prospect") as ContactType;
  return CONTACT_TYPE[t]?.sales ?? true;
}
// @relation(US-218-AC2, scope=range_end)

/** Required answers still missing, counting only for sales types (non-sales types skip the questions). */
export const missingOf = (i: LeadListItem): number => (isSales(i.row) ? i.missing : 0);

const onPhone = (i: LeadListItem) => i.status === "local" || i.status === "queued" || i.status === "syncing";

// @relation(US-206-AC2, scope=range_start)
/**
 * Where a conversation stands for the booth: the ONE model the row status and the end-of-day sentence are both
 * derived from.
 * - refused: the server refused a change for good (sync_issues) → open it
 * - local: not on the server yet
 * - needs / unfinished: not completed (answers missing / every answer given): the server never sends an
 *   unfinished conversation to the CRM, so it is never "sent"
 * - crmerror: the CRM refused the data (the office's job; never shown as "paused")
 * - paused: the CRM is paused (CRM outage state)
 * - sent: completed, on the server, CRM pending · crm: in the CRM
 * - csvonly: a conversation without a person and no matching CRM account (contract 1.3): done, CSV export only
 */
export type BoothState =
  "refused" | "local" | "needs" | "unfinished" | "crmerror" | "paused" | "sent" | "crm" | "csvonly";
// @relation(US-206-AC2, scope=range_end)

export function boothState(i: LeadListItem): BoothState {
  const r = i.row;
  if (i.status === "error" && r.crm_status !== "error") return "refused";
  if (onPhone(i)) return "local";
  if (!r.completed_at) return missingOf(i) > 0 ? "needs" : "unfinished";
  if (r.crm_status === "error") return "crmerror";
  if (r.crm_status === "paused") return "paused";
  if (r.crm_status === "synced") return "crm";
  if (r.crm_status === "csv_only") return "csvonly";
  return "sent";
}

/** The row's pill in the one sync vocabulary, from `boothState` (a lead on the phone missing answers shows "needs" with the phone icon). */
export function rowState(i: LeadListItem): SyncState {
  const b = boothState(i);
  if (b === "local") return missingOf(i) > 0 ? "needs" : "local";
  if (b === "refused" || b === "needs" || b === "unfinished") return "needs";
  if (b === "crmerror") return "sent"; // on the server; the CRM problem is the office's, said in the row's meta line
  if (b === "csvonly") return "sent"; // on the server, never "In CRM"; the row's meta line says "CSV export only"
  return b;
}

/** The sync state under a "needs" pill (its icon: where the lead is). */
export function underState(i: LeadListItem): SyncState {
  return onPhone(i) ? "local" : i.status === "crm" ? "crm" : "sent";
}

// ---------------------------------------------------------------- verdict (booth text)

// @relation(US-331, US-337, scope=range_start)
export type VerdictKind =
  | "empty"
  | "signin"
  | "waiting"
  | "offline"
  | "onphone"
  | "sending"
  | "uploadstuck"
  | "refused"
  | "needs"
  | "unfinished"
  | "crmerror"
  | "paused"
  | "waitcrm"
  | "csvonly"
  | "allcrm";
// @relation(US-331, US-337, scope=range_end)

export interface Verdict {
  kind: VerdictKind;
  /** catalogue key of the sentence and its parameters: the list and Settings render exactly this */
  key: string;
  params: { n: number; total: number };
  /** the number the sentence names */
  n: number;
  /** today's leads */
  total: number;
  /** the oldest affected lead waits > 1 h: the sentence names the cause */
  stale: boolean;
  details: {
    today: number;
    onPhone: number;
    sent: number;
    inCrm: number;
    paused: number;
    needs: number;
    unfinished: number;
    refused: number;
    crmError: number;
    yesterday: number;
  };
}

// @relation(US-331, US-331-AC3, scope=range_start)
/**
 * One sentence. Open work counts on every day of the event (last night's leads still on the
 * phone count in the morning); "sent" and "in the CRM" count today's leads. Priority = what the booth can act
 * on: leads on the phone, refused changes, missing answers, unfinished conversations; then what is the
 * office's (CRM problem) or nobody's (pause, CRM confirmation); finally "All n leads are in the CRM".
 * `online` is the debounced network state (offline only after timing.offline-debounce, like the banner).
 */
/** `parked`: leads the phone itself holds back: their cause is named before anything else on the phone. */
export function verdict(
  items: readonly LeadListItem[],
  o: { now: number; online: boolean; parked?: ReadonlyMap<string, "signin" | "network"> },
): Verdict {
  const live = items.filter((i) => !i.row.deleted_at);
  const today = live.filter((i) => isToday(i.row.captured_at, o.now));
  const by = (s: BoothState, xs = live) => xs.filter((i) => boothState(i) === s);
  const local = by("local");
  const refused = by("refused");
  const needs = by("needs");
  const unfinished = by("unfinished");
  const crmError = by("crmerror");
  const paused = by("paused");
  const sent = by("sent", today);
  const crm = by("crm", today);
  const csv = by("csvonly", today);
  const earlier = local.filter((i) => !isToday(i.row.captured_at, o.now));
  const details = {
    today: today.length,
    onPhone: local.length,
    sent: sent.length,
    inCrm: crm.length,
    paused: paused.length,
    needs: needs.length,
    unfinished: unfinished.length,
    refused: refused.length,
    crmError: crmError.length,
    yesterday: earlier.length,
  };
  const oldest = (xs: LeadListItem[]) =>
    Math.min(...xs.map((i) => Date.parse(i.row.updated_at ?? i.row.captured_at) || o.now));
  const isStale = (xs: LeadListItem[]) => xs.length > 0 && o.now - oldest(xs) > STALE_MS;
  const v = (kind: VerdictKind, n: number, key: string, stale = false): Verdict => ({
    kind,
    key,
    params: { n, total: today.length },
    n,
    total: today.length,
    stale,
    details,
  });
  const signin = local.filter((i) => o.parked?.get(i.row.id) === "signin");
  if (signin.length) return v("signin", signin.length, "list.verdict.signin");
  const waiting = local.filter((i) => o.parked?.get(i.row.id) === "network");
  if (waiting.length && o.online) return v("waiting", waiting.length, "list.verdict.waiting");
  if (local.length) {
    const stale = isStale(local) || earlier.length > 0;
    if (!o.online && earlier.length)
      return v(
        "onphone",
        local.length,
        earlier.length === local.length ? "list.verdict.onphone.yesterday" : "list.verdict.onphone",
        true,
      );
    if (!o.online)
      return stale
        ? v("onphone", local.length, "list.verdict.onphone", true)
        : v("offline", local.length, "banner.offline");
    return stale
      ? v("uploadstuck", local.length, "list.verdict.uploadstuck", true)
      : v("sending", local.length, "list.verdict.sending");
  }
  if (refused.length) return v("refused", refused.length, "list.verdict.refused");
  if (needs.length)
    return v("needs", needs.length, isStale(needs) ? "list.verdict.needs.stale" : "list.verdict.needs", isStale(needs));
  if (unfinished.length) return v("unfinished", unfinished.length, "list.verdict.unfinished");
  if (crmError.length) return v("crmerror", crmError.length, "list.verdict.crmerror");
  if (paused.length)
    return v(
      "paused",
      paused.length,
      isStale(paused) ? "list.verdict.paused.stale" : "list.verdict.paused",
      isStale(paused),
    );
  if (sent.length)
    return v(
      "waitcrm",
      sent.length,
      isStale(sent) ? "list.verdict.waitcrm.stale" : "list.verdict.waitcrm",
      isStale(sent),
    );
  if (csv.length) return v("csvonly", csv.length, "list.verdict.csvonly");
  if (crm.length) return v("allcrm", crm.length, "list.verdict.allcrm");
  return v("empty", 0, "list.verdict.empty");
}
// @relation(US-331, US-331-AC3, scope=range_end)

// ---------------------------------------------------------------- unfinished stack

// @relation(US-211, US-303, scope=range_start)
/** Steps of the lead form: 0 contact, 1 questions (non-sales: notes + Done), 2 consent. */
export type Step = 0 | 1 | 2;
// @relation(US-211, US-303, scope=range_end)

export function hasIdentity(r: LeadRow): boolean {
  return !!(r.first_name || r.last_name || r.email || r.company || r.raw_qr);
}

/** Where an unfinished conversation opens: the first step that still needs the booth. */
export function firstMissingStep(i: LeadListItem): Step {
  if (!hasIdentity(i.row)) return 0;
  if (!isSales(i.row)) return 1;
  if (i.missing > 0) return 1;
  return 2;
}

export interface UnfinishedRow {
  id: string;
  step: Step;
  missing: number;
  rated: boolean;
  capturedAt: string;
  item: LeadListItem;
}

// @relation(US-211-AC1, scope=range_start)
/** Conversations that are not completed, newest first (any day of the event). */
export function unfinishedRows(items: readonly LeadListItem[], _now?: number): UnfinishedRow[] {
  return items
    .filter((i) => !i.row.deleted_at && !i.row.completed_at)
    .sort((a, b) => (a.row.captured_at < b.row.captured_at ? 1 : a.row.captured_at > b.row.captured_at ? -1 : 0))
    .map((i) => ({
      id: i.row.id,
      step: firstMissingStep(i),
      missing: missingOf(i),
      rated: !!i.row.rating,
      capturedAt: i.row.captured_at,
      item: i,
    }));
}
// @relation(US-211-AC1, scope=range_end)

// @relation(US-303-AC1, scope=range_start)
/** "Needs you" on top: refused changes, then conversations missing answers (any day), each newest first. */
export function groupList(items: readonly LeadListItem[]): { needs: LeadListItem[]; rest: LeadListItem[] } {
  const needs: LeadListItem[] = [];
  const rest: LeadListItem[] = [];
  for (const i of items) (rowState(i) === "needs" ? needs : rest).push(i);
  const newest = (a: LeadListItem, b: LeadListItem) =>
    Number(b.status === "error") - Number(a.status === "error") ||
    (a.row.captured_at < b.row.captured_at ? 1 : a.row.captured_at > b.row.captured_at ? -1 : 0);
  return { needs: needs.sort(newest), rest };
}
// @relation(US-303-AC1, scope=range_end)

// @relation(US-303-AC2, scope=range_start)
/** Conversations a reminder is about: any day, not completed (unfinished too). */
export function remindable(items: readonly LeadListItem[]): number {
  return items.filter((i) => !i.row.deleted_at && !i.row.completed_at).length;
}
// @relation(US-303-AC2, scope=range_end)

// ---------------------------------------------------------------- delete case

// @relation(US-205-AC2, scope=range_start)
export type DeleteCase = "notsent" | "sent" | "incrm";
// @relation(US-205-AC2, scope=range_end)

/**
 * notsent: the server never had it (a row the server sent back carries its tenant) → removed everywhere;
 * sent: on the server, not in the CRM → removed here and from the event; incrm: the CRM record stays.
 */
export function deleteCase(r: Pick<LeadRow, "tenant_id" | "crm_status">): DeleteCase {
  if (r.crm_status === "synced") return "incrm";
  if (!r.tenant_id) return "notsent";
  return "sent";
}

// ---------------------------------------------------------------- row title

export interface RowTitle {
  text: string;
  provisional: boolean;
  /** no name yet: which placeholder */
  placeholder: "badge" | "checking" | "offline" | "new" | null;
}

/**
 * Same order as `CaptureFlow.display()` (typed/server name, else the on-device OCR name marked provisional),
 * then the company, the badge number, and only OFFLINE "Name follows when online"; online a card waits as
 * "Card · checking". `meta.provisional` = `capture_meta.provisional` (JSON).
 */
export function rowTitle(
  r: LeadRow,
  meta: { provisional?: string | null } | null,
  o: { online: boolean },
  words: { checking: string; offline: string; newLead: string; badge: (n: string) => string },
): RowTitle {
  const real = displayLine({ firstName: r.first_name, lastName: r.last_name, company: r.company });
  if (real.name) return { text: real.name, provisional: false, placeholder: null };
  const prov = displayLine(
    parseJson<{ firstName?: string; lastName?: string; company?: string }>(meta?.provisional ?? null, {}),
  );
  if (prov.name) return { text: prov.name, provisional: true, placeholder: null };
  if (real.company) return { text: real.company, provisional: false, placeholder: null };
  if (prov.company) return { text: prov.company, provisional: true, placeholder: null };
  const badge = badgeLabel(r.raw_qr);
  if (badge && (r.source === "badge" || r.source === "qr"))
    return { text: words.badge(badge), provisional: false, placeholder: "badge" };
  if (r.source === "card" || r.source === "badge")
    return o.online
      ? { text: words.checking, provisional: false, placeholder: "checking" }
      : { text: words.offline, provisional: false, placeholder: "offline" };
  return { text: words.newLead, provisional: false, placeholder: "new" };
}

// ---------------------------------------------------------------- no scan

// @relation(US-206, scope=range_start)
/** The interest chips of a no-scan conversation: the intention question, else the first choice question. */
export function interestQuestion(questions: readonly Question[]): Question | null {
  return (
    questions.find((q) => q.intention === true) ??
    questions.find((q) => q.type === "single" || q.type === "multi") ??
    null
  );
}
// @relation(US-206, scope=range_end)

// ---------------------------------------------------------------- check fields

// @relation(US-222, scope=range_start)
export type CheckField =
  "firstName" | "lastName" | "company" | "email" | "jobTitle" | "phone" | "mobile" | "website" | "city" | "country";
// @relation(US-222, scope=range_end)

export interface FieldHints {
  // @relation(REQ-F-036, scope=range_start)
  /** server read differs from what the user typed: "Card says: X · Use" (user edits win) */
  suggestion?: string;
  // @relation(REQ-F-036, scope=range_end)
  /** on-device OCR value for an empty field, not confirmed yet: "Read on the phone: X? · Use" */
  provisional?: string;
  /** marked "Please check" */
  check: boolean;
}

/**
 * Per contact field: what to show beside it. A field is "Please check" only when the extraction marked it unsure
 * (`capture_meta.checks`, low confidence) or when the server proposes another value than the
 * user's. A provisional on-device value for an empty field is offered ("Use", or "Use all"), not marked
 * Unmarked fields need no attention (XG-CL-1).
 */
export function fieldHints(o: {
  current: Partial<Record<CheckField, string | null | undefined>>;
  suggestions?: string | null;
  provisional?: string | null;
  checks?: string | null;
}): Partial<Record<CheckField, FieldHints>> {
  const out: Partial<Record<CheckField, FieldHints>> = {};
  const sug = parseJson<{ field: string; proposed: string }[]>(o.suggestions ?? null, []);
  const prov = parseJson<Record<string, string>>(o.provisional ?? null, {});
  const checks = new Set(parseJson<string[]>(o.checks ?? null, []));
  const set = (f: CheckField, h: Partial<FieldHints>) => (out[f] = { check: false, ...out[f], ...h });
  for (const s of sug) if (s.proposed) set(s.field as CheckField, { suggestion: s.proposed, check: true });
  for (const [f, v] of Object.entries(prov))
    if (typeof v === "string" && v.trim() && !o.current[f as CheckField])
      set(f as CheckField, { provisional: v.trim() });
  for (const f of checks) if (o.current[f as CheckField]) set(f as CheckField, { check: true });
  return out;
}
