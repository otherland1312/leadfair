// @relation(US-208, US-209, US-210a, US-216, scope=file)
// Conversation model on the phone (D20/D21/D22). Pure, node-tested
// (model.test.ts): person keys of a capture, the colleague hint, the return-visit picker, the team view
// list and the note log rows. Screens and hooks in this folder only render what these functions decide.
import { readPhoto, type AvatarPhoto } from "@leadfair/design-tokens/avatar";
import { ROLE_LOCAL_PARTS, personKey } from "@leadfair/sync-core";
import { SAME_CAPTURE_WINDOW_MS, intentionOf, type PersonLookup } from "@leadfair/domain";
import type { NoteEntry } from "@leadfair/design-tokens/notes";
import { legacyNoteId } from "./md5.ts";

export { SAME_CAPTURE_WINDOW_MS };

// ---------------------------------------------------------------- person keys

export interface CaptureKeysInput {
  eventId: string;
  source: string | null;
  rawQr?: string | null;
  /** typed / server / vCard e-mail, else the provisional on-device OCR e-mail of a card */
  email?: string | null;
}

/** The 0..2 person keys the server stores for this capture (same rule as migration 0700 `_lc_person_keys`). */
export function captureKeys(c: CaptureKeysInput): string[] {
  const keys: string[] = [];
  if (c.source === "badge" && c.rawQr) {
    const k = personKey("badge", c.rawQr, c.eventId);
    if (k) keys.push(k);
  }
  if (c.email) {
    const k = personKey("email", c.email);
    if (k) keys.push(k);
  }
  return keys;
}

// ---------------------------------------------------------------- shared conversation shape

/** One conversation of the person at this event, from any source (own leads, team view, lookup). */
export interface ConversationRef {
  id: string;
  ownerUserId: string | null;
  ownerLabel: string | null;
  capturedAt: string;
  /** null = "no topic yet" */
  intention: string | null;
  mine: boolean;
  /** The earlier conversation's visitor name, so a row can be checked against the person in front of me */
  personName?: string | null;
  /** a row of this phone's own `leads` (only those can be the same capture) */
  onPhone?: boolean;
  /** contract 1.3: the server found the person's name compatible with the fresh capture's */
  nameChecked?: boolean;
}

// ---------------------------------------------------------------- people by name

const TITLES = new Set(["dr", "prof", "dipl", "ing", "mag", "herr", "frau", "mr", "mrs", "ms"]);

/**
 * A colleague's name for the screen (microcopy rule: people by name, never by e-mail). The login
 * label is the member's display name (`app_user.display_name`); until a member has one the label is the
 * e-mail, shown as its FULL local part ("m.schulz@x.de" -> "M. Schulz", never "M"). Role / shared mailboxes
 * and device keys ("info@…", "booth-device (seed)") are not a person: null (the caller says "a colleague").
 */
export function personLabel(label: string | null | undefined): string | null {
  const l = (label ?? "").trim();
  if (!l) return null;
  if (/\(seed\)$|^booth[- ]device\b/i.test(l)) return null;
  if (!(l.includes("@") && !l.includes(" "))) return l;
  const local = l.split("@")[0]!;
  if (ROLE_LOCAL_PARTS.includes(local.toLowerCase())) return null;
  const parts = local
    .split(/[._-]+/)
    .map((x) => x.replace(/\d+$/, ""))
    .filter(Boolean);
  if (!parts.length) return local;
  return parts.map((x) => (x.length === 1 ? `${x.toUpperCase()}.` : x[0]!.toUpperCase() + x.slice(1))).join(" ");
}

/**
 * The name in the hint and its action: the first name of a real two-part name ("Jonas Weber" -> "Jonas"),
 * else the full label (a title, an initial or an e-mail-derived name is never cut: "M. Schulz", "Dr. Weber").
 */
export function shortName(label: string | null | undefined): string | null {
  const l = personLabel(label);
  if (!l) return null;
  const parts = l.split(/\s+/);
  const first = parts[0]!;
  if (parts.length < 2 || first.length < 3 || first.endsWith(".") || TITLES.has(first.toLowerCase().replace(/\.$/, "")))
    return l;
  return first;
}

// ---------------------------------------------------------------- "clearly the same visitor"

const nameNorm = (v: string | null | undefined): string | null => {
  const n = (v ?? "").trim().toLowerCase().replace(/\./g, "");
  return n || null;
};

/**
 * Port of migration 0700 `_lc_names_compatible` (the rule the server uses before a key links two captures, and
 * for the same capture): no contradiction in the last name, first names equal or one an initial of the other;
 * a missing name is no evidence either way. Parity cases in model.test.ts (sync-core does not export the rule yet).
 */
export function namesCompatible(
  f1: string | null | undefined,
  l1: string | null | undefined,
  f2: string | null | undefined,
  l2: string | null | undefined,
): boolean {
  const [a1, b1, a2, b2] = [nameNorm(f1), nameNorm(l1), nameNorm(f2), nameNorm(l2)];
  const last = !b1 || !b2 || b1 === b2;
  const first =
    !a1 || !a2 || a1 === a2 || (a1.length === 1 && a2.startsWith(a1)) || (a2.length === 1 && a1.startsWith(a2));
  return last && first;
}

export interface VisitorLike {
  source: string | null;
  raw_qr: string | null;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
}

/**
 * Two captures are the same visitor only as the server links them: a shared person key (`personKey`: non-role e-mail,
 * badge code of THIS event for badge captures) AND compatible names. Anything weaker is a different visitor:
 * no picker, no hint, no topic of someone else (never "You talked to Max Muster" for info@acme).
 */
export function clearlySameVisitor(
  a: VisitorLike,
  b: VisitorLike,
  eventId: string,
  emailOverride?: string | null,
): boolean {
  const ka = captureKeys({ eventId, source: a.source, rawQr: a.raw_qr, email: emailOverride ?? a.email });
  const kb = new Set(captureKeys({ eventId, source: b.source, rawQr: b.raw_qr, email: b.email }));
  if (!ka.some((k) => kb.has(k))) return false;
  return namesCompatible(a.first_name, a.last_name, b.first_name, b.last_name);
}

/** "Anna Becker" -> ["Anna", "Becker"] (team view rows carry one name string). */
export function splitName(full: string | null | undefined): [string | null, string | null] {
  const parts = (full ?? "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return [null, null];
  if (parts.length === 1) return [null, parts[0]!];
  return [parts.slice(0, -1).join(" "), parts.at(-1)!];
}

// ---------------------------------------------------------------- moving a fresh capture

export interface FreshLead extends VisitorLike {
  id: string;
  rating: string | null;
  contact_type: string | null;
  card_image: string | null;
  consent: string | null;
  notes: string | null;
  answers: string | null;
  company: string | null;
  job_title: string | null;
  phone: string | null;
  mobile: string | null;
  website: string | null;
  street: string | null;
  city: string | null;
  zip: string | null;
  country: string | null;
}

const CONTACT_COLS = [
  "first_name",
  "last_name",
  "email",
  "company",
  "job_title",
  "phone",
  "mobile",
  "website",
  "street",
  "city",
  "zip",
  "country",
] as const;
type ContactCol = (typeof CONTACT_COLS)[number];
const CAMEL: Record<ContactCol, string> = {
  first_name: "firstName",
  last_name: "lastName",
  email: "email",
  company: "company",
  job_title: "jobTitle",
  phone: "phone",
  mobile: "mobile",
  website: "website",
  street: "street",
  city: "city",
  zip: "zip",
  country: "country",
};

export type KeepReason = "card" | "consent" | "notes" | "answers" | "rating" | "type" | "fields";

export type MovePlan =
  /** The fresh capture adds nothing the target lacks (or only empty fields of MY target): fill them, then discard it */
  | { kind: "move"; contact: Record<string, string>; rating: string | null; contactType: string | null }
  /** something on it would be lost: it stays its own conversation (the server links it to the same person) */
  | { kind: "keep"; reasons: KeepReason[] };

const filled = (v: string | null | undefined) => typeof v === "string" && v.trim() !== "";
const same = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
const hasAnswers = (a: string | null) => {
  try {
    return Object.values(JSON.parse(a ?? "{}") as Record<string, unknown>).some(
      (v) => v !== null && v !== "" && !(Array.isArray(v) && !v.length),
    );
  } catch {
    return false;
  }
};

/**
 * "Add to X's conversation" / "Continue": nothing captured may vanish (D20). Into MY conversation
 * the fresh capture moves when it only complements: empty fields, a rating / type the target has not set. A card
 * photo, consent (never moved: it belongs to the conversation it was given in), notes, answers, or any value that
 * contradicts the target keep it as its own conversation. Into a COLLEAGUE's conversation nothing can be written
 * (team view: append notes only), so it moves only when it is a bare re-read of the same badge.
 */
export function movePlan(
  fresh: FreshLead,
  o: {
    noteCount: number;
    target: { kind: "own"; row: FreshLead } | { kind: "colleague"; personName: string | null; company: string | null };
  },
): MovePlan {
  const reasons: KeepReason[] = [];
  if (fresh.source === "card" || filled(fresh.card_image)) reasons.push("card");
  if (filled(fresh.consent) && fresh.consent !== "null") reasons.push("consent");
  if (filled(fresh.notes) || o.noteCount > 0) reasons.push("notes");
  if (hasAnswers(fresh.answers)) reasons.push("answers");
  if (o.target.kind === "colleague") {
    if (filled(fresh.rating)) reasons.push("rating");
    if (filled(fresh.contact_type)) reasons.push("type");
    const [tf, tl] = splitName(o.target.personName);
    const extra = CONTACT_COLS.some(
      (c) => !["first_name", "last_name", "email", "company"].includes(c) && filled(fresh[c]),
    );
    const differs =
      (filled(fresh.company) && !same(fresh.company, o.target.company)) ||
      (filled(fresh.last_name) && !same(fresh.last_name, tl)) ||
      (filled(fresh.first_name) && !namesCompatible(fresh.first_name, null, tf, null));
    if (extra || differs) reasons.push("fields");
    return reasons.length ? { kind: "keep", reasons } : { kind: "move", contact: {}, rating: null, contactType: null };
  }
  const t = o.target.row;
  if (filled(fresh.rating) && filled(t.rating) && !same(fresh.rating, t.rating)) reasons.push("rating");
  if (filled(fresh.contact_type) && filled(t.contact_type) && !same(fresh.contact_type, t.contact_type))
    reasons.push("type");
  const contact: Record<string, string> = {};
  for (const c of CONTACT_COLS) {
    if (!filled(fresh[c])) continue;
    if (!filled(t[c])) contact[CAMEL[c]] = fresh[c]!.trim();
    else if (!same(fresh[c], t[c])) reasons.push("fields");
  }
  if (reasons.length) return { kind: "keep", reasons: [...new Set(reasons)] };
  return {
    kind: "move",
    contact,
    rating: filled(fresh.rating) && !filled(t.rating) ? fresh.rating : null,
    contactType: filled(fresh.contact_type) && !filled(t.contact_type) ? fresh.contact_type : null,
  };
}

/** The conversation's topic: the server's `intention`, else (own, not synced yet) the flagged answer. */
export function topicOf(
  row: { intention?: string | null; answers?: string | null },
  questionnaire: { questions: readonly { id: string; type: string; intention?: boolean }[] } | null,
): string | null {
  if (row.intention) return row.intention;
  if (!questionnaire || !row.answers) return null;
  try {
    return intentionOf(questionnaire, JSON.parse(row.answers) as Record<string, unknown>);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- time words

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** "10:14" today, "Tue 10:14" on another day (the fair runs several days). */
export function whenLabel(iso: string, lang: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
  if (sameDay(d, now)) return time;
  return `${d.toLocaleDateString(lang, { weekday: "short" })} ${time}`;
}

export function isToday(iso: string | null | undefined, now = new Date()): boolean {
  if (!iso) return false;
  const d = new Date(iso);
  return !Number.isNaN(d.getTime()) && sameDay(d, now);
}

// ---------------------------------------------------------------- hint

// @relation(US-208, scope=range_start)
export interface Hint {
  conversationId: string;
  /** The colleague's short name for the label and the action */
  name: string;
  time: string;
  /** null = "no topic yet" (the caller words it) */
  topic: string | null;
  ownerLabel: string | null;
  capturedAt?: string;
  personName?: string | null;
}
// @relation(US-208, scope=range_end)

/**
 * The colleague hint for a fresh capture: the latest live conversation of this person at this event that
 * is not mine and not the fresh capture itself. null = no label (no colleague, lookup slow or offline).
 */
export function colleagueHint(
  convs: readonly ConversationRef[] | null,
  o: { freshId?: string | null; lang: string; now?: Date },
): Hint | null {
  if (!convs) return null;
  const other = convs
    .filter((c) => !c.mine && c.id !== o.freshId)
    .sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : a.capturedAt > b.capturedAt ? -1 : 0))[0];
  if (!other) return null;
  return {
    conversationId: other.id,
    name: shortName(other.ownerLabel) ?? "",
    time: whenLabel(other.capturedAt, o.lang, o.now),
    topic: other.intention,
    ownerLabel: personLabel(other.ownerLabel),
    capturedAt: other.capturedAt,
    personName: other.personName ?? null,
  };
}

/** Lookup answer -> refs; `me` marks mine when the server could not (device keys share a label). */
export function lookupRefs(r: PersonLookup | null): ConversationRef[] | null {
  if (!r) return null;
  return r.conversations.map((c) => ({
    id: c.id,
    ownerUserId: c.ownerUserId,
    ownerLabel: c.ownerLabel,
    capturedAt: c.capturedAt,
    intention: c.intention,
    mine: c.mine,
    ...(c.nameChecked !== undefined ? { nameChecked: c.nameChecked } : {}),
  }));
}

/**
 * Lookup rows are kept only when the phone can see that conversation's visitor name and it is compatible with
 * the person in front of me (the lookup matches keys only). Unverifiable rows are dropped.
 */
export function verifiedRefs(
  refs: readonly ConversationRef[] | null,
  names: ReadonlyMap<string, string | null>,
  fresh: { first_name: string | null; last_name: string | null },
): ConversationRef[] | null {
  if (!refs) return null;
  return refs.flatMap((r) => {
    // a colleague's conversation not on this phone yet is kept when the SERVER checked the names
    if (!names.has(r.id))
      return r.nameChecked === true
        ? [{ ...r, personName: [fresh.first_name, fresh.last_name].filter(Boolean).join(" ") || null }]
        : [];
    if (r.nameChecked === false) return [];
    const name = names.get(r.id) ?? null;
    const [f, l] = splitName(name);
    return namesCompatible(fresh.first_name, fresh.last_name, f, l) ? [{ ...r, personName: name }] : [];
  });
}

// ---------------------------------------------------------------- picker

// @relation(US-209, US-208-AC7, scope=range_start)
export type ReturnDecision =
  /** The same visitor again within the same-capture window: no question (an accidental rescan) */
  | { kind: "same_capture"; leadId: string }
  /** an own earlier conversation: the picker opens ("Continue" / "New conversation") */
  | { kind: "picker"; latestMine: ConversationRef; rows: ConversationRef[] }
  /** desk mode: no picker; the capture is marked "known" and the list offers the match */
  | { kind: "known"; latestMine: ConversationRef }
  | { kind: "none" };
// @relation(US-209, US-208-AC7, scope=range_end)

/**
 * What a scan of a known person does (D20): never a merge. Own earlier conversation within
 * SAME_CAPTURE_WINDOW_MS -> same capture (silent); older own one -> the picker (desk mode: "known"); otherwise nothing here
 * (a colleague's conversation only gives the hint label).
 */
export function returnDecision(
  convs: readonly ConversationRef[],
  o: { freshId?: string | null; nowMs: number; desk?: boolean },
): ReturnDecision {
  const others = dedupe(convs.filter((c) => c.id !== o.freshId));
  const mine = others.filter((c) => c.mine).sort(newestFirst);
  const latest = mine[0];
  if (!latest) return { kind: "none" };
  // the same capture: only my capture on THIS phone (the server attaches only same phone + login)
  if (latest.onPhone && o.nowMs - Date.parse(latest.capturedAt) <= SAME_CAPTURE_WINDOW_MS)
    return { kind: "same_capture", leadId: latest.id };
  // at the desk nobody stands in front of the phone to ask; the pile is matched later in the list
  if (o.desk) return { kind: "known", latestMine: latest };
  return { kind: "picker", latestMine: latest, rows: others.sort(newestFirst).slice(0, 6) };
}

/** Merge refs from several sources (local own leads, team view, lookup): one row per conversation id. */
export function dedupe(convs: readonly ConversationRef[]): ConversationRef[] {
  const by = new Map<string, ConversationRef>();
  for (const c of convs) {
    const prev = by.get(c.id);
    by.set(
      c.id,
      prev
        ? {
            ...prev,
            ...c,
            mine: prev.mine || c.mine,
            onPhone: prev.onPhone || c.onPhone,
            intention: c.intention ?? prev.intention,
            ownerLabel: c.ownerLabel ?? prev.ownerLabel,
            personName: c.personName ?? prev.personName,
          }
        : c,
    );
  }
  return [...by.values()];
}

const newestFirst = (a: ConversationRef, b: ConversationRef) =>
  a.capturedAt < b.capturedAt ? 1 : a.capturedAt > b.capturedAt ? -1 : a.id < b.id ? 1 : -1;

// ---------------------------------------------------------------- list suggestion

// @relation(US-209-AC2, scope=range_start)
export interface SamePersonRow {
  id: string;
  event_id: string;
  source: string | null;
  person_id?: string | null;
  captured_at: string;
  captured_by: string;
  deleted_at: string | null;
  first_name: string | null;
  last_name: string | null;
}
// @relation(US-209-AC2, scope=range_end)

export interface SamePersonSuggestion {
  /** The card capture whose fields arrived after the scan */
  leadId: string;
  /** my latest earlier conversation with the same person at this event */
  otherId: string;
  /** "Anna Becker" (the earlier conversation's visitor, else the card's) */
  name: string | null;
}

/** local_kv key of a decided suggestion ("linked:<other>" | "dismissed" | "asked" = the picker already asked) */
export const samePersonKey = (leadId: string) => `samep:${leadId}`;
/**
 * local_kv key of a desk-mode capture the phone matched to my earlier conversation (value = that
 * conversation's id). Desk mode opens no return-visit picker: the capture gets a "known" badge and the list offers
 * the match ("Same person as …? Link"), like a card the server linked on sync.
 */
export const knownKey = (leadId: string) => `known:${leadId}`;

// @relation(US-209-AC2, US-208-AC7, scope=range_start)
/**
 * A card scan has no fields before the AI reads it, so no picker could open at the booth.
 * The server links it on sync (person link: same non-role e-mail + compatible names, `person_id`); the list then
 * suggests "Same person as Anna Becker? Link". Only my own conversations at this event, only an earlier one
 * outside the same-capture window (within it the server attaches the card itself), one suggestion
 * per card, never one already decided. Pure: rows are the phone's `leads`.
 */
export function samePersonSuggestions(
  rows: readonly SamePersonRow[],
  o: {
    eventId: string | null;
    mine: (r: SamePersonRow) => boolean;
    decided: ReadonlySet<string>;
    known?: ReadonlyMap<string, string>;
  },
): SamePersonSuggestion[] {
  if (!o.eventId) return [];
  const name = (x: SamePersonRow) => [x.first_name, x.last_name].filter(Boolean).join(" ") || null;
  const out: SamePersonSuggestion[] = [];
  // desk-mode captures the phone matched at capture time (on-device e-mail; "mine" was decided then, with the
  // server's lookup), before or without the sync. The capture must be mine; the earlier conversation live here.
  const here = rows.filter((r) => r.event_id === o.eventId && !r.deleted_at);
  const own = here.filter((r) => o.mine(r));
  for (const [leadId, otherId] of o.known ?? []) {
    if (o.decided.has(leadId)) continue;
    const r = own.find((x) => x.id === leadId);
    const other = here.find((x) => x.id === otherId);
    if (!r || !other || other.id === r.id) continue;
    out.push({ leadId, otherId, name: name(other) ?? name(r) });
  }
  const live = own.filter((r) => r.person_id);
  for (const r of live) {
    if (out.some((x) => x.leadId === r.id)) continue;
    if (r.source !== "card" || o.decided.has(r.id)) continue;
    const at = Date.parse(r.captured_at);
    const earlier = live
      .filter(
        (x) => x.id !== r.id && x.person_id === r.person_id && Date.parse(x.captured_at) < at - SAME_CAPTURE_WINDOW_MS,
      )
      .sort((a, b) => (a.captured_at < b.captured_at ? 1 : -1))[0];
    if (!earlier) continue;
    out.push({ leadId: r.id, otherId: earlier.id, name: name(earlier) ?? name(r) });
  }
  return out.sort((a, b) => {
    const ta = rows.find((x) => x.id === a.leadId)!.captured_at;
    const tb = rows.find((x) => x.id === b.leadId)!.captured_at;
    return ta < tb ? 1 : -1;
  });
}
// @relation(US-209-AC2, US-208-AC7, scope=range_end)

// ---------------------------------------------------------------- team view

// @relation(US-216, scope=range_start)
export interface TeamRowData {
  id: string;
  person_name: string | null;
  company: string | null;
  owner_user_id: string | null;
  owner_label: string | null;
  intention: string | null;
  captured_at: string;
}
// @relation(US-216, scope=range_end)

export interface TeamSection {
  key: string;
  ownerLabel: string;
  mine: boolean;
  rows: (TeamRowData & { notes: number })[];
  // @relation(US-356, scope=range_start)
  /** "n conversations" in the group header: a per-person number, so null unless the workspace's switch is on (D28) */
  count: number | null;
  // @relation(US-356, scope=range_end)
}

export interface Me {
  userId: string | null;
  label: string;
}

export function isMine(owner: { owner_user_id: string | null; owner_label: string | null }, me: Me): boolean {
  if (me.userId && owner.owner_user_id) return owner.owner_user_id === me.userId;
  return !!me.label && owner.owner_label === me.label;
}

const COMBINING = new RegExp("[\\u0300-\\u036f]", "g");
const fold = (s: string) => {
  let v = s.toLowerCase();
  try {
    v = v.normalize("NFD").replace(COMBINING, "");
  } catch {
    /* no normalize() in this engine: case-insensitive only */
  }
  return v.replace(/ß/g, "ss");
};

/** Search by person name or company (accent- and case-insensitive, every word must match). */
export function matchesSearch(r: Pick<TeamRowData, "person_name" | "company">, q: string): boolean {
  const words = fold(q).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = fold(`${r.person_name ?? ""} ${r.company ?? ""}`);
  return words.every((w) => hay.includes(w));
}

// @relation(US-216-AC3, US-356, scope=range_start)
/**
 * The Team tab: today's conversations of the event team grouped by colleague (newest first in
 * each group; colleagues by name, my own group last). A search covers every day of the event.
 * `perPerson` (works-council switch, default off): only then a group carries its count, like the member strip (D28).
 */
export function teamSections(
  rows: readonly TeamRowData[],
  o: {
    me: Me;
    query: string;
    noteCounts: ReadonlyMap<string, number>;
    now?: Date;
    collator?: (a: string, b: string) => number;
    perPerson?: boolean;
  },
): TeamSection[] {
  const q = o.query.trim();
  const pick = rows.filter((r) => (q ? matchesSearch(r, q) : isToday(r.captured_at, o.now)));
  const groups = new Map<string, TeamSection>();
  for (const r of pick) {
    const mine = isMine(r, o.me);
    const key = mine ? "me" : (r.owner_user_id ?? `label:${r.owner_label ?? ""}`);
    const g = groups.get(key) ?? { key, ownerLabel: personLabel(r.owner_label) ?? "", mine, rows: [], count: null };
    g.rows.push({ ...r, notes: o.noteCounts.get(r.id) ?? 0 });
    groups.set(key, g);
  }
  const cmp = o.collator ?? ((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0));
  const out = [...groups.values()];
  for (const g of out) {
    g.rows.sort((a, b) => (a.captured_at < b.captured_at ? 1 : a.captured_at > b.captured_at ? -1 : 0));
    g.count = o.perPerson === true ? g.rows.length : null;
  }
  return out.sort((a, b) => (a.mine !== b.mine ? (a.mine ? 1 : -1) : cmp(a.ownerLabel, b.ownerLabel)));
}
// @relation(US-216-AC3, US-356, scope=range_end)

// ---------------------------------------------------------------- D28 / member strip

// @relation(US-216-AC5, scope=range_start)
export interface TeamMember {
  userId: string;
  displayName: string | null;
  /** The login label (e-mail) the team view carries as owner_label */
  label: string;
  role: string;
  // @relation(US-248, scope=range_start)
  /** The member's own phone number (E.164), only when they set it */
  phone?: string | null;
  // @relation(US-248, scope=range_end)
  /** signed photo URL + sha (null/absent: initials) */
  photo?: AvatarPhoto | null;
}
// @relation(US-216-AC5, scope=range_end)

export interface StripEntry {
  /** The Team list's group key it filters to (teamSections: "me", the owner's user id, or "label:<owner_label>") */
  key: string;
  name: string;
  role: string | null;
  me: boolean;
  // @relation(US-356, scope=range_start)
  /** today's conversations; only when the workspace switched per-person numbers on, else null */
  count: number | null;
  // @relation(US-356, scope=range_end)
  /** The member's user id (null for an owner known only by label) and photo (null: initials) */
  userId?: string | null;
  photo?: AvatarPhoto | null;
}

// @relation(US-216-AC5, US-356, scope=range_start)
/**
 * The Team tab's member strip (D28): the event team's members (API, cached) plus anyone who owns one of
 * today's conversations without being in that list (e.g. a manager or a removed member), me first, then by name.
 * Per-person counts only with the works-council switch; otherwise none at all.
 */
export function teamStrip(
  members: readonly TeamMember[],
  rows: readonly TeamRowData[],
  o: { me: Me; perPerson: boolean; now?: Date; collator?: (a: string, b: string) => number },
): StripEntry[] {
  const today = rows.filter((r) => isToday(r.captured_at, o.now));
  const counts = new Map<string, number>();
  const keyOf = (r: { owner_user_id: string | null; owner_label: string | null }) =>
    isMine(r, o.me) ? "me" : (r.owner_user_id ?? `label:${r.owner_label ?? ""}`);
  for (const r of today) counts.set(keyOf(r), (counts.get(keyOf(r)) ?? 0) + 1);
  const out = new Map<string, StripEntry>();
  for (const m of members) {
    const key = keyOf({ owner_user_id: m.userId, owner_label: m.label });
    if (out.has(key)) continue;
    out.set(key, {
      key,
      name: m.displayName?.trim() || personLabel(m.label) || m.label,
      role: m.role,
      me: key === "me",
      count: null,
      userId: m.userId,
      photo: readPhoto(m.photo),
    });
  }
  for (const r of today) {
    const key = keyOf(r);
    if (out.has(key)) continue;
    out.set(key, {
      key,
      name: personLabel(r.owner_label) ?? "",
      role: null,
      me: key === "me",
      count: null,
      userId: r.owner_user_id,
      photo: null,
    });
  }
  const cmp = o.collator ?? ((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0));
  return [...out.values()]
    .filter((e) => e.me || e.name)
    .map((e) => ({ ...e, count: o.perPerson ? (counts.get(e.key) ?? 0) : null }))
    .sort((a, b) => (a.me !== b.me ? (a.me ? -1 : 1) : cmp(a.name, b.name)));
}
// @relation(US-216-AC5, US-356, scope=range_end)

// ---------------------------------------------------------------- note log

// @relation(US-210a, scope=range_start)
export interface NoteRowLike {
  id: string;
  tenant_id: string | null;
  lead_id: string;
  author_user_id: string | null;
  author_label: string | null;
  body: string;
  created_at: string;
  hlc: string | null;
  edited_at: string | null;
  edit_meta: string | null;
}
// @relation(US-210a, scope=range_end)

export interface LogEntry extends NoteEntry {
  own: boolean;
  /** The mirrored `lead.notes` of an older app version: private to the owner until shared */
  legacy: boolean;
}

/** An entry is mine when the server says so (author user id), else (device keys, not uploaded yet) by this phone's label. */
export function isOwnEntry(r: Pick<NoteRowLike, "author_user_id" | "author_label" | "edit_meta">, me: Me): boolean {
  // the user id is learnt online (sync token); until then, and for device keys, the login label decides
  if (r.author_user_id && me.userId) return r.author_user_id === me.userId;
  if (r.edit_meta) return true; // written on this phone and not replaced by the server row yet
  return !!me.label && r.author_label === me.label;
}

/** Rows of `note_entries` -> the DS NoteLog model (own entries get the author id "me"). */
export function logEntries(
  rows: readonly NoteRowLike[],
  o: { me: Me; pending: ReadonlySet<string>; youLabel: string; unknownLabel: string },
): LogEntry[] {
  return rows.map((r) => {
    const own = isOwnEntry(r, o.me);
    const legacy = !!r.tenant_id && r.id === legacyNoteId(r.tenant_id, r.lead_id);
    return {
      id: r.id,
      authorId: own ? "me" : (r.author_user_id ?? `label:${r.author_label ?? ""}`),
      authorName: own ? o.youLabel : (personLabel(r.author_label) ?? o.unknownLabel),
      body: r.body,
      at: r.created_at,
      ...(r.hlc ? { hlc: r.hlc } : {}),
      pending: o.pending.has(r.id),
      editedAt: r.edited_at,
      own,
      legacy,
    };
  });
}

/** The newest own legacy entry that is not shared yet (shown with "Share with team"). */
export function privateLegacy(entries: readonly LogEntry[], shared: ReadonlySet<string>): LogEntry | null {
  return entries.find((e) => e.legacy && e.own && !shared.has(e.id)) ?? null;
}

// ---------------------------------------------------------------- JWT subject (who am I)

/** The user id in a sync token's `sub` ("user:<uuid>"); device keys ("apikey:…") have none. */
export function userIdOfToken(jwt: string): string | null {
  const part = jwt.split(".")[1];
  if (!part) return null;
  try {
    const json = JSON.parse(base64UrlDecode(part)) as { sub?: unknown };
    const m = typeof json.sub === "string" ? /^user:([0-9a-f-]{36})$/i.exec(json.sub) : null;
    return m ? m[1]!.toLowerCase() : null;
  } catch {
    return null;
  }
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64UrlDecode(s: string): string {
  const clean = s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const bytes: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const ch of clean) {
    const v = B64.indexOf(ch);
    if (v < 0) throw new Error("bad base64");
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buf >> bits) & 0xff);
    }
  }
  // UTF-8 without TextDecoder (not in every Hermes build)
  return decodeURIComponent(bytes.map((b) => `%${b.toString(16).padStart(2, "0")}`).join(""));
}
