// Shared UI vocabulary: the words, icons and colour roles that must read the
// same on the phone and in the console. Visual decisions only; app logic maps its own states onto these.
// Both apps import this file (`@leadfair/design-tokens/vocab`); a word changed here changes both apps.

export type Lang = "en" | "de";

// ---------------------------------------------------------------- sync status

/** One vocabulary for the state of a lead, phone and console. `error` is console-only (the booth never sees CRM errors). */
export type SyncState = "local" | "sent" | "crm" | "needs" | "paused" | "error";
export const SYNC_STATES: readonly SyncState[] = ["local", "sent", "crm", "needs", "paused", "error"];

/** Ionicons (outline family, XG-VA-4) for the phone; path names of the console's inline icon set. */
export interface SyncStateSpec {
  /** colour role base: fg = `<role>`, pill fill = `<role>-subtle`, solid text = `on-<role>` */
  role: "status-local" | "status-sent" | "status-crm" | "status-needs" | "status-paused" | "danger";
  icon: { native: string; web: string };
  /** the booth shows this state (error is console-only) */
  booth: boolean;
  label: Record<Lang, { phone: string; console: string }>;
}

export const SYNC_STATE: Record<SyncState, SyncStateSpec> = {
  local: {
    role: "status-local",
    icon: { native: "phone-portrait-outline", web: "phone" },
    booth: true,
    label: {
      en: { phone: "On phone", console: "On a phone" },
      de: { phone: "Auf dem Telefon", console: "Auf einem Telefon" },
    },
  },
  sent: {
    role: "status-sent",
    icon: { native: "arrow-up-circle-outline", web: "up" },
    booth: true,
    label: { en: { phone: "Sent", console: "Received" }, de: { phone: "Gesendet", console: "Empfangen" } },
  },
  crm: {
    role: "status-crm",
    icon: { native: "checkmark-circle-outline", web: "check" },
    booth: true,
    label: { en: { phone: "In CRM", console: "In CRM" }, de: { phone: "Im CRM", console: "Im CRM" } },
  },
  needs: {
    role: "status-needs",
    icon: { native: "ellipse", web: "dot" },
    booth: true,
    label: { en: { phone: "Needs you", console: "To review" }, de: { phone: "Offen", console: "Zu prüfen" } },
  },
  paused: {
    role: "status-paused",
    icon: { native: "pause-circle-outline", web: "pause" },
    booth: true,
    label: {
      en: { phone: "CRM paused", console: "CRM paused" },
      de: { phone: "CRM pausiert", console: "CRM pausiert" },
    },
  },
  error: {
    role: "danger",
    icon: { native: "warning-outline", web: "warn" },
    booth: false,
    label: { en: { phone: "Needs you", console: "Fix" }, de: { phone: "Offen", console: "Beheben" } },
  },
};

/** Status words of v0.1 that the one vocabulary replaced: no catalogue value may be one of these. */
export const RETIRED_STATUS_WORDS: readonly string[] = [
  "Queued",
  "Syncing",
  "Synced",
  "On the way",
  "Wartet",
  "Sendet",
  "Synchronisiert",
  "Unterwegs",
  "Auf Gerät",
  "auf Gerät",
  "Brauchen Sie",
  "Braucht Sie",
  "Errors · need you",
  "Fehler · brauchen Sie",
];

/** Console word for the API's lead.sync.status (synced/pending/review/error/paused), from the one vocabulary. */
export const CONSOLE_SYNC_STATE: Record<string, SyncState> = {
  synced: "crm",
  pending: "sent",
  review: "needs",
  error: "error",
  paused: "paused",
  csv_only: "sent",
};

/** "Needs 2 answers" variant of the needs pill (ICU plural, see format.ts). */
export const NEEDS_ANSWERS: Record<Lang, string> = {
  en: "{n, plural, one {Needs # answer} other {Needs # answers}}",
  de: "{n, plural, one {# Antwort fehlt} other {# Antworten fehlen}}",
};

/** Console "In CRM" with the connected CRM's name. */
export const IN_CRM_NAMED: Record<Lang, string> = { en: "In {crm}", de: "Im {crm}" };

export const SYNC_A11Y: Record<Lang, string> = { en: "Sync status: {status}", de: "Sync-Status: {status}" };

// ---------------------------------------------------------------- rating (XG-TR-5)

/** Neutral letters; same colour for all three (rating-selected), never traffic lights. */
export type Rating = "A" | "B" | "C";
export const RATINGS: readonly Rating[] = ["A", "B", "C"];
export const RATING_A11Y: Record<Lang, { label: string; selected: string; group: string }> = {
  en: { label: "Rating {r}", selected: "selected", group: "Rating" },
  de: { label: "Bewertung {r}", selected: "ausgewählt", group: "Bewertung" },
};

// ---------------------------------------------------------------- rating scale per event
// The manual rating is optional and defined per event: on/off and a scale (preset Hot / Warm / Cold = the
// default and Salesforce's Lead Rating, A / B / C, or 2-5 custom levels), ordered best -> worst. A lead stores
// the level KEY (`lead.rating`); legacy values (A / B / C) map onto the event's scale by position
// (A = first level, B = second, C = third, clamped to the last level). The same resolution runs in SQL
// (`lc_rating_index` / `lc_rating_level`, migration 0797) and is checked against this one in the int tests.

// @relation(US-219, scope=range_start)
export type RatingScaleKind = "hot_warm_cold" | "abc" | "custom";
// @relation(US-219, scope=range_end)
/** colour role of a level: the phone stays neutral (XG-TR-5); the console may weigh the badge by it */
export type RatingTone = "strong" | "normal" | "quiet";
export const RATING_TONES: readonly RatingTone[] = ["strong", "normal", "quiet"];
export interface RatingLevel {
  key: string;
  label_de: string;
  label_en: string;
  crm_value: string;
  tone: RatingTone;
}
export interface RatingConfig {
  enabled: boolean;
  scale: RatingScaleKind;
  levels: RatingLevel[];
}
export const RATING_LEVELS_MIN = 2;
export const RATING_LEVELS_MAX = 5;
export const RATING_KEY_RE = /^[A-Za-z0-9_-]{1,32}$/;
/** the positional legacy values (stored before per-event scales) */
export const LEGACY_RATINGS: readonly string[] = ["A", "B", "C"];

export const RATING_PRESETS: Record<Exclude<RatingScaleKind, "custom">, readonly RatingLevel[]> = {
  hot_warm_cold: [
    { key: "hot", label_de: "Heiß", label_en: "Hot", crm_value: "Hot", tone: "strong" },
    { key: "warm", label_de: "Warm", label_en: "Warm", crm_value: "Warm", tone: "normal" },
    { key: "cold", label_de: "Kalt", label_en: "Cold", crm_value: "Cold", tone: "quiet" },
  ],
  abc: [
    { key: "A", label_de: "A", label_en: "A", crm_value: "A", tone: "strong" },
    { key: "B", label_de: "B", label_en: "B", crm_value: "B", tone: "normal" },
    { key: "C", label_de: "C", label_en: "C", crm_value: "C", tone: "quiet" },
  ],
};
export const DEFAULT_RATING_CONFIG: RatingConfig = {
  enabled: true,
  scale: "hot_warm_cold",
  levels: RATING_PRESETS.hot_warm_cold.map((l) => ({ ...l })),
};

const str = (v: unknown, max: number) =>
  typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : null;

/**
 * Tolerant reader of a stored / synced config (JSON text or object). Missing or broken -> the default (enabled,
 * Hot / Warm / Cold), so an older server or a phone that has not synced the column yet behaves as before per-event scales.
 * A preset always gets its preset levels; a custom scale keeps its valid levels (2-5, unique keys).
 */
export function ratingConfigOf(raw: unknown): RatingConfig {
  let v: unknown = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      v = null;
    }
  }
  if (!v || typeof v !== "object")
    return { ...DEFAULT_RATING_CONFIG, levels: DEFAULT_RATING_CONFIG.levels.map((l) => ({ ...l })) };
  const o = v as Record<string, unknown>;
  const enabled = o.enabled !== false;
  const scale: RatingScaleKind = o.scale === "abc" || o.scale === "custom" ? o.scale : "hot_warm_cold";
  if (scale !== "custom") return { enabled, scale, levels: RATING_PRESETS[scale].map((l) => ({ ...l })) };
  const seen = new Set<string>();
  const levels: RatingLevel[] = [];
  for (const x of Array.isArray(o.levels) ? o.levels : []) {
    const l = (x ?? {}) as Record<string, unknown>;
    const key = typeof l.key === "string" && RATING_KEY_RE.test(l.key) && !seen.has(l.key) ? l.key : null;
    const de = str(l.label_de, 40);
    const en = str(l.label_en, 40) ?? de;
    if (!key || !(de ?? en)) continue;
    seen.add(key);
    levels.push({
      key,
      label_de: de ?? en!,
      label_en: en ?? de!,
      crm_value: str(l.crm_value, 255) ?? en ?? de!,
      tone: RATING_TONES.includes(l.tone as RatingTone) ? (l.tone as RatingTone) : "normal",
    });
  }
  if (levels.length < RATING_LEVELS_MIN)
    return { enabled, scale: "hot_warm_cold", levels: RATING_PRESETS.hot_warm_cold.map((l) => ({ ...l })) };
  return { enabled, scale, levels: levels.slice(0, RATING_LEVELS_MAX) };
}

/**
 * Position of a stored rating on the scale (0 = best), or null: unrated, rating switched off, or a key the scale
 * does not know. A key of the scale wins; a legacy A / B / C maps by position, clamped to the last level.
 */
export function ratingIndex(cfg: RatingConfig, stored: string | null | undefined): number | null {
  if (!cfg.enabled || !stored) return null;
  const i = cfg.levels.findIndex((l) => l.key === stored);
  if (i >= 0) return i;
  const legacy = LEGACY_RATINGS.indexOf(stored);
  return legacy >= 0 && cfg.levels.length ? Math.min(legacy, cfg.levels.length - 1) : null;
}

export function ratingLevel(cfg: RatingConfig, stored: string | null | undefined): RatingLevel | null {
  const i = ratingIndex(cfg, stored);
  return i === null ? null : cfg.levels[i]!;
}

export const ratingLabel = (l: Pick<RatingLevel, "label_de" | "label_en">, lang: Lang) =>
  (lang === "de" ? l.label_de : l.label_en) || l.label_en || l.label_de;

/** The list badge's short form: the label when it has at most 4 characters (A, Hot, Kalt), else its initial. */
export function ratingShort(l: Pick<RatingLevel, "label_de" | "label_en">, lang: Lang): string {
  const s = ratingLabel(l, lang);
  const chars = Array.from(s);
  return chars.length <= 4 ? s : chars[0]!.toLocaleUpperCase(lang);
}

// ---------------------------------------------------------------- contact type

export type ContactType = "prospect" | "customer" | "competitor" | "applicant" | "press" | "other";
export const CONTACT_TYPES: readonly ContactType[] = [
  "prospect",
  "customer",
  "competitor",
  "applicant",
  "press",
  "other",
];

export interface ContactTypeSpec {
  icon: { native: string; web: string };
  /** sales types keep the questionnaire; non-sales types collapse it to notes + Done */
  sales: boolean;
  /** The chip shows the icon only (no letter: letters collided with the A/B/C rating and changed with the UI
   *  language). The word appears inside the type sheet and in the a11y label. */
  word: Record<Lang, string>;
}

export const CONTACT_TYPE: Record<ContactType, ContactTypeSpec> = {
  prospect: {
    icon: { native: "person-outline", web: "team" },
    sales: true,
    word: { en: "Prospect", de: "Interessent" },
  },
  customer: { icon: { native: "briefcase-outline", web: "card" }, sales: true, word: { en: "Customer", de: "Kunde" } },
  competitor: {
    icon: { native: "flag-outline", web: "flag" },
    sales: false,
    word: { en: "Competitor", de: "Wettbewerber" },
  },
  applicant: {
    icon: { native: "school-outline", web: "school" },
    sales: false,
    word: { en: "Applicant", de: "Bewerber" },
  },
  press: { icon: { native: "newspaper-outline", web: "news" }, sales: false, word: { en: "Press", de: "Presse" } },
  other: { icon: { native: "ellipsis-horizontal", web: "more" }, sales: false, word: { en: "Other", de: "Sonstige" } },
};
export const TYPE_A11Y: Record<Lang, { label: string; sheet: string }> = {
  en: { label: "Contact type: {type}. Change", sheet: "Contact type" },
  de: { label: "Kontaktart: {type}. Ändern", sheet: "Kontaktart" },
};
