// @relation(US-117, scope=file)
// The consent / notice wording the phone shows: the DPO-published version from the synced
// `consent_texts` table (sync contract 1.1, bucket consent_texts), newest valid one per purpose x language;
// until a workspace publishes, the built-in drafts the server also uses (apps/api/src/privacy/notices.ts,
// version `default-v1`, no text version id). The phone never shows hard-coded consent wording of its own.
import { currentConsentText } from "@leadfair/domain";

export type Purpose = "marketing_email" | "capture_notice" | "partner_sharing";
/**
 * The short question staff read aloud (published by the DPO with the consent text). Not in the sync
 * contract yet: until a `marketing_question` row is synced, the built-in question below
 * is shown and recorded as such (`builtin-q1`).
 */
export type QuestionPurpose = "marketing_question";
export type VisitorLang = "de" | "en";
export const VISITOR_LANGS: readonly VisitorLang[] = ["de", "en"];

/** A row of the device table `consent_texts` (columns of CONSENT_TEXTS_TABLE + the PowerSync id). */
export interface ConsentTextRow {
  id: string;
  tenant_id?: string | null;
  purpose: string;
  language: string;
  version: string;
  body: string;
  valid_from: string;
  /** The declared privacy page of a `capture_notice` row, once the contract carries it */
  privacy_url?: string | null;
}

/** The text a screen shows; what is stored with the consent comes from exactly this object. */
export interface ShownText {
  purpose: Purpose | QuestionPurpose;
  language: VisitorLang;
  version: string;
  body: string;
  /** id of the published version (`consent_notice.id`); absent for the built-in draft */
  textVersionId?: string;
  published: boolean;
  /** the declared privacy page (capture_notice rows only, when the synced row has one) */
  privacyUrl?: string;
}

export const DEFAULT_TEXT_VERSION = "default-v1";

/** Same wording as the server drafts (DRAFTS: lawyer check D5); a unit test keeps both equal. */
export const DEFAULT_TEXTS: Record<Purpose, Record<VisitorLang, string>> = {
  capture_notice: {
    en: "We store your business contact details and the notes from our conversation to follow up on your enquiry (legitimate interest, Art. 6(1)(f) GDPR). You can object or ask for access or deletion at any time; see our privacy notice.",
    de: "Wir speichern Ihre geschäftlichen Kontaktdaten und die Notizen aus unserem Gespräch, um Ihre Anfrage zu bearbeiten (berechtigtes Interesse, Art. 6 Abs. 1 lit. f DSGVO). Sie können jederzeit widersprechen oder Auskunft und Löschung verlangen; siehe unsere Datenschutzhinweise.",
  },
  marketing_email: {
    en: "Yes, I would like to receive information about products and events by e-mail. I can withdraw this consent at any time.",
    de: "Ja, ich möchte Informationen zu Produkten und Veranstaltungen per E-Mail erhalten. Diese Einwilligung kann ich jederzeit widerrufen.",
  },
  partner_sharing: {
    en: "Yes, my contact details may be shared with the partner named at the booth for the same purpose. I can withdraw this consent at any time.",
    de: "Ja, meine Kontaktdaten dürfen zum selben Zweck an den am Stand genannten Partner weitergegeben werden. Diese Einwilligung kann ich jederzeit widerrufen.",
  },
};

export const BUILTIN_QUESTION_VERSION = "builtin-q1";
/** Fallback: a question staff can say in <= 5 s; the visitor's agreement itself stays the published text. */
export const BUILTIN_QUESTIONS: Record<VisitorLang, string> = {
  de: "Dürfen wir Ihnen das Angebot und gelegentlich News per E-Mail schicken? Sie können jederzeit widerrufen.",
  en: "May we e-mail you the offer and occasional news? You can withdraw at any time.",
};

/** "de-AT", "DE", "pt-BR" ... -> a language the texts exist in, else the fallback (the staff UI language). */
export function visitorLangOf(tag: string | null | undefined, fallback: VisitorLang): VisitorLang {
  const l = (tag ?? "").slice(0, 2).toLowerCase();
  return (VISITOR_LANGS as readonly string[]).includes(l) ? (l as VisitorLang) : fallback;
}

/** The text to show for a purpose in a language at `now`: the newest valid published version, else the draft. */
export function shownText(
  rows: readonly ConsentTextRow[],
  purpose: Purpose,
  language: VisitorLang,
  now = Date.now(),
): ShownText {
  const r = currentConsentText(rows, purpose, language, now);
  if (r && r.body.trim())
    return {
      purpose,
      language,
      version: r.version,
      body: r.body,
      textVersionId: r.id,
      published: true,
      ...(r.privacy_url ? { privacyUrl: r.privacy_url } : {}),
    };
  return { purpose, language, version: DEFAULT_TEXT_VERSION, body: DEFAULT_TEXTS[purpose][language], published: false };
}

/** The published spoken question of the language, else the built-in one (recorded with its version). */
export function shownQuestion(rows: readonly ConsentTextRow[], language: VisitorLang, now = Date.now()): ShownText {
  const r = currentConsentText(rows, "marketing_question", language, now);
  if (r && r.body.trim())
    return {
      purpose: "marketing_question",
      language,
      version: r.version,
      body: r.body,
      textVersionId: r.id,
      published: true,
    };
  return {
    purpose: "marketing_question",
    language,
    version: BUILTIN_QUESTION_VERSION,
    body: BUILTIN_QUESTIONS[language],
    published: false,
  };
}

/**
 * The partner box is offered only (a) in a language with a *published* partner text (the draft names
 * no partner) and (b) once the contract stores per-purpose evidence (`perPurposeOnServer`, record.ts).
 */
export function offersPartnerSharing(
  rows: readonly ConsentTextRow[],
  language: VisitorLang,
  perPurpose: boolean,
  now = Date.now(),
): boolean {
  return perPurpose && currentConsentText(rows, "partner_sharing", language, now) !== null;
}

/** What the staff card shows. The text pinned when staff started reading stays until staff take the update. */
export function pinned(pin: ShownText | undefined, latest: ShownText): { shown: ShownText; updated: boolean } {
  if (!pin || pin.language !== latest.language) return { shown: latest, updated: false };
  // a draft or built-in placeholder is replaced by the first published text without asking
  if (!pin.published && latest.published) return { shown: latest, updated: false };
  const same = pin.version === latest.version && pin.textVersionId === latest.textVersionId && pin.body === latest.body;
  return { shown: pin, updated: !same };
}

const LABEL = /(?:datenschutz[a-zäöüß]*|privacy(?:\s+(?:notice|policy|statement))?)\s*:\s*(https:\/\/[^\s<>"]+)/i;

/**
 * The privacy page the QR links. The declared `privacy_url` of the published notice when the synced row has
 * it; else only a link the notice itself labels as the privacy page ("Datenschutzhinweise: https://…",
 * "Privacy notice: https://…"). Any other link (authority, template provider) gives no QR.
 */
export function privacyLink(notice: ShownText): string | null {
  if (notice.privacyUrl && /^https:\/\//i.test(notice.privacyUrl)) return notice.privacyUrl;
  if (!notice.published) return null;
  const m = LABEL.exec(notice.body);
  if (!m) return null;
  let url = m[1]!.replace(/[.,;:!?]+$/, "");
  // a closing bracket belongs to the URL only when it opened one inside it
  while (url.endsWith(")") && (url.match(/\(/g) ?? []).length < (url.match(/\)/g) ?? []).length) url = url.slice(0, -1);
  return url;
}
