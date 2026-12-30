// @relation(US-352-AC3, US-352-AC4, US-356, scope=file)
// The figures of the management report, computed from the event's own data (no CRM
// revenue claims; those are a story of their own). Pure: the route loads one row per conversation (figures-query in routes.ts) and
// this module counts, so the hand calculation of the fixture event (tests/reports/fixture.ts) checks one function.
//   conversations  completed, not deleted, not discarded conversations of the event
//   by type        contact type (unset = prospect, like the grid and the export)
//   leads          customer + prospect
//   split          leads by the event's rating level, or by score band when the rating is switched off
//   top level      leads at the top level of the scale (rating off: score band "70-100")
//   cost per lead / per top-level lead: total cost / count, in cents, null ("—") when the count is 0 or no cost
//   lead quality   shares of the leads: e-mail, confirmed marketing consent (DOI), intention answered, >= 1 promise,
//                  in the CRM without error (null when no CRM is connected)
//   promises       open / done over all conversations of the event (lead_task, confirmed promises)
//   top            the top-level leads by name and company (visitor data; no booth staff)
//   per person     only when the workspace switched per-person numbers on; one row per capturing principal,
//                  sorted by name, never ranked
import { CONTACT_TYPES, type ContactType, type RatingConfig } from "@leadfair/design-tokens/vocab";
import { ratingIndex } from "../rating.ts";

export interface ReportRow {
  name: string;
  company: string | null;
  contactType: string | null;
  rating: string | null;
  score: number | null;
  hasEmail: boolean;
  doiConfirmed: boolean;
  intention: boolean;
  promisesOpen: number;
  promisesDone: number;
  inCrm: boolean;
  /** who captured it (member or shared device), only loaded when per-person numbers are on */
  capturer: Capturer | null;
}

/** grouped by the principal (not the label); the label is typed and translated by page and PDF */
export interface Capturer {
  /** the capturing principal ('user:<id>' / 'apikey:<id>' / the device name) */
  key: string;
  kind: "member" | "device";
  /** display name (member: display name or e-mail; device: its name); null: a member who no longer exists */
  name: string | null;
  /** tells two members with the same display name apart (their e-mail); shown only for such duplicates */
  hint?: string | null;
}
export interface PersonRow {
  key: string;
  kind: "member" | "device";
  name: string | null;
  conversations: number;
  leads: number;
  topLeads: number;
}

export interface ReportInput {
  rows: ReportRow[];
  rating: RatingConfig;
  crmConnected: boolean;
  perPerson: boolean;
  /** total fair cost in cents, or null (not entered, or the reader may not see costs) */
  costCents: number | null;
}

export interface Label {
  de: string;
  en: string;
}
export interface Share {
  n: number;
  of: number;
}
export interface SplitRow {
  key: string;
  label: Label;
  count: number;
  top: boolean;
}
export interface Figures {
  conversations: number;
  byType: { key: ContactType; count: number }[];
  leads: number;
  split: { basis: "rating" | "score"; rows: SplitRow[] };
  topLevel: { label: Label; count: number };
  cost: { totalCents: number; perLeadCents: number | null; perTopLeadCents: number | null } | null;
  quality: { email: Share; doi: Share; intention: Share; promise: Share; crm: Share | null };
  promises: { open: number; done: number };
  top: { name: string; company: string | null }[];
  perPerson: PersonRow[] | null;
}

export const SALES_TYPES: ReadonlySet<string> = new Set(["customer", "prospect"]);
/** report order: the two sales types first */
export const TYPE_ORDER: readonly ContactType[] = [
  "customer",
  "prospect",
  ...CONTACT_TYPES.filter((t) => t !== "customer" && t !== "prospect"),
];

/** rating off: score bands (the computed score is 0-100; 70+ is the console's "hot" counter) */
export const SCORE_BANDS: readonly { key: string; min: number; label: Label }[] = [
  { key: "score_high", min: 70, label: { de: "Score 70–100", en: "Score 70–100" } },
  { key: "score_mid", min: 40, label: { de: "Score 40–69", en: "Score 40–69" } },
  { key: "score_low", min: 0, label: { de: "Score 0–39", en: "Score 0–39" } },
];
export const NO_RATING: Label = { de: "Ohne Einschätzung", en: "Not rated" };
export const NO_SCORE: Label = { de: "Ohne Score", en: "No score" };

/** cents / count, rounded half up to whole cents; null when there is nothing to divide by or no cost */
export function perUnit(totalCents: number | null, count: number): number | null {
  if (totalCents === null || !Number.isFinite(totalCents) || count <= 0) return null;
  return Math.round(totalCents / count);
}

const typeOf = (t: string | null): ContactType =>
  (CONTACT_TYPES as readonly string[]).includes(t ?? "") ? (t as ContactType) : "prospect";

export function computeFigures(input: ReportInput): Figures {
  const { rows, rating } = input;
  const byType = new Map<ContactType, number>(TYPE_ORDER.map((t) => [t, 0]));
  for (const r of rows) byType.set(typeOf(r.contactType), byType.get(typeOf(r.contactType))! + 1);
  const leads = rows.filter((r) => SALES_TYPES.has(typeOf(r.contactType)));

  // the level (index) of each lead on the event's scale, or its score band
  const useRating = rating.enabled && rating.levels.length > 0;
  const levelOf = (r: ReportRow): string | null => {
    if (useRating) {
      const i = ratingIndex(rating, r.rating);
      return i === null ? null : rating.levels[i]!.key;
    }
    if (r.score === null || r.score === undefined) return null;
    return SCORE_BANDS.find((b) => r.score! >= b.min)!.key;
  };
  const bands: SplitRow[] = useRating
    ? rating.levels.map((l, i) => ({
        key: l.key,
        label: { de: l.label_de || l.label_en, en: l.label_en || l.label_de },
        count: 0,
        top: i === 0,
      }))
    : SCORE_BANDS.map((b, i) => ({ key: b.key, label: b.label, count: 0, top: i === 0 }));
  const none: SplitRow = { key: "none", label: useRating ? NO_RATING : NO_SCORE, count: 0, top: false };
  const topKey = bands[0]!.key;
  const top: ReportRow[] = [];
  for (const r of leads) {
    const k = levelOf(r);
    const b = k === null ? none : (bands.find((x) => x.key === k) ?? none);
    b.count++;
    if (k === topKey) top.push(r);
  }
  const splitRows = none.count ? [...bands, none] : bands;

  const share = (pred: (r: ReportRow) => boolean): Share => ({ n: leads.filter(pred).length, of: leads.length });
  const cost =
    input.costCents === null
      ? null
      : {
          totalCents: input.costCents,
          perLeadCents: perUnit(input.costCents, leads.length),
          perTopLeadCents: perUnit(input.costCents, top.length),
        };

  let perPerson: Figures["perPerson"] = null;
  if (input.perPerson) {
    const m = new Map<string, PersonRow & { hint: string | null }>();
    for (const r of rows) {
      const c = r.capturer ?? { key: "unknown", kind: "member" as const, name: null };
      const e = m.get(c.key) ?? {
        key: c.key,
        kind: c.kind,
        name: c.name,
        hint: c.hint ?? null,
        conversations: 0,
        leads: 0,
        topLeads: 0,
      };
      e.conversations++;
      if (SALES_TYPES.has(typeOf(r.contactType))) {
        e.leads++;
        if (levelOf(r) === topKey) e.topLeads++;
      }
      m.set(c.key, e);
    }
    // two people with the same display name stay two rows and are told apart (e-mail, else a number)
    const groups = new Map<string, (PersonRow & { hint: string | null })[]>();
    for (const e of m.values())
      if (e.name !== null) groups.set(`${e.kind}:${e.name}`, [...(groups.get(`${e.kind}:${e.name}`) ?? []), e]);
    for (const g of groups.values())
      if (g.length > 1)
        g.sort((a, b) => a.key.localeCompare(b.key)).forEach(
          (e, i) => (e.name = `${e.name} (${e.hint && e.hint !== e.name ? e.hint : i + 1})`),
        );
    // @relation(US-356, scope=range_start)
    // / works-council note: no rankings; alphabetical (members who no longer exist last)
    perPerson = [...m.values()]
      .sort(
        (a, b) =>
          (a.name === null ? 1 : 0) - (b.name === null ? 1 : 0) ||
          (a.name ?? "").localeCompare(b.name ?? "", "de") ||
          a.key.localeCompare(b.key),
      )
      .map(({ hint: _h, ...v }) => v);
    // @relation(US-356, scope=range_end)
  }

  return {
    conversations: rows.length,
    byType: TYPE_ORDER.map((k) => ({ key: k, count: byType.get(k)! })),
    leads: leads.length,
    split: { basis: useRating ? "rating" : "score", rows: splitRows },
    topLevel: { label: bands[0]!.label, count: top.length },
    cost,
    quality: {
      email: share((r) => r.hasEmail),
      doi: share((r) => r.doiConfirmed),
      intention: share((r) => r.intention),
      promise: share((r) => r.promisesOpen + r.promisesDone > 0),
      crm: input.crmConnected ? share((r) => r.inCrm) : null,
    },
    promises: {
      open: rows.reduce((s, r) => s + r.promisesOpen, 0),
      done: rows.reduce((s, r) => s + r.promisesDone, 0),
    },
    // by importance: customers first, then by score (highest first, none last), then company and name
    top: [...top]
      .sort(
        (a, b) =>
          Number(typeOf(b.contactType) === "customer") - Number(typeOf(a.contactType) === "customer") ||
          (b.score ?? -1) - (a.score ?? -1) ||
          (a.company ?? "").localeCompare(b.company ?? "", "de") ||
          a.name.localeCompare(b.name, "de"),
      )
      .map((r) => ({ name: r.name, company: r.company })),
    perPerson,
  };
}

/** percent of a share, rounded half up; null ("—") when there is nothing to share */
export const percent = (s: Share): number | null => (s.of > 0 ? Math.round((100 * s.n) / s.of) : null);

/** the previous closed event of the workspace (with a cost entered), for "was it worth it" */
export interface PreviousEvent {
  name: string;
  endsOn: string | null;
  perLeadCents: number | null;
  perTopLeadCents: number | null;
}
/** this event's cost per lead / per top lead minus the previous event's (null where either side has none) */
export function costDelta(
  f: Figures,
  prev: PreviousEvent,
): { perLeadCents: number | null; perTopLeadCents: number | null } {
  const d = (a: number | null | undefined, b: number | null) =>
    a === null || a === undefined || b === null ? null : a - b;
  return {
    perLeadCents: d(f.cost?.perLeadCents, prev.perLeadCents),
    perTopLeadCents: d(f.cost?.perTopLeadCents, prev.perTopLeadCents),
  };
}
