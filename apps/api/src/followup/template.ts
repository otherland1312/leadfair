// @relation(REQ-F-050, scope=file)
// Follow-up e-mail templates (SPEC-23 MVP): variants chosen by questionnaire answers and
// language, conditional attachments. Conditions use the questionnaire's own condition semantics
// (SPEC-07: equals / includes, hidden-branch answers ignored). Rendering is plain text with a fixed
// placeholder whitelist (no template code runs; MJML/Handlebars are deferred).
import { z } from "zod";
import { Condition, type Answers, type AnswerValue, type Lead, type Questionnaire } from "@leadfair/domain";
import { effectiveAnswers } from "@leadfair/questionnaire-engine";

export const LANGS = ["en", "de"] as const;
export type Lang = (typeof LANGS)[number];

const noCrLf = (s: string) => !/[\r\n]/.test(s);
/**
 * a display name is a name: no address, no link, nothing a mail client could show as the
 * sender's domain ("PayPal <security@paypal.com>", "www.bank.example").
 */
export const safeDisplayName = (s: string) =>
  noCrLf(s) &&
  !/[<>@"\\;:\x00-\x1f]/.test(s.replace(/,/g, "")) &&
  !/(\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|de|eu|io|co|info|biz|app|example|test)\b)/i.test(s);

export const Variant = z
  .object({
    key: z.string().regex(/^[a-z0-9_-]{1,40}$/),
    language: z.enum(LANGS),
    /** all must hold; empty / absent = the fallback variant for its language */
    when: z.array(Condition).max(10).optional(),
    subject: z.string().max(200).trim().min(1).refine(noCrLf, "no line breaks in a subject"),
    body: z.string().max(20_000).trim().min(1),
  })
  .strict();

export const AttachmentRule = z
  .object({
    assetId: z.uuid(),
    when: z.array(Condition).max(10).optional(),
    languages: z.array(z.enum(LANGS)).optional(),
  })
  .strict();

export const FollowUpTemplate = z
  .object({
    defaultLanguage: z.enum(LANGS),
    fromName: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine(safeDisplayName, "a display name without addresses, links, quotes or angle brackets"),
    replyTo: z.email().max(320).optional(),
    variants: z.array(Variant).min(1).max(50),
    attachments: z.array(AttachmentRule).max(20).default([]),
  })
  .strict()
  .refine((t) => new Set(t.variants.map((v) => v.key)).size === t.variants.length, "variant keys must be unique")
  .refine(
    (t) => t.variants.some((v) => v.language === t.defaultLanguage && !v.when?.length),
    "a fallback variant (no conditions) in the default language is required",
  );
export type FollowUpTemplate = z.infer<typeof FollowUpTemplate>;

function matches(c: Condition, v: AnswerValue | undefined): boolean {
  if (v === undefined) return false;
  if (c.includes !== undefined) return Array.isArray(v) ? v.includes(c.includes) : v === c.includes;
  if (c.equals !== undefined) return Array.isArray(v) ? false : v === c.equals;
  return Array.isArray(v) ? v.length > 0 : typeof v === "string" ? v.trim() !== "" : true;
}
const holds = (when: Condition[] | undefined, answers: Answers) =>
  (when ?? []).every((c) => matches(c, answers[c.question]));

/** Language of the visitor: the consent text language, else the device locale, else the template default. */
export function leadLanguage(
  lead: Pick<Lead, "consent" | "locale">,
  t: Pick<FollowUpTemplate, "defaultLanguage">,
): Lang {
  const cand = (lead.consent?.language ?? lead.locale ?? "").slice(0, 2).toLowerCase();
  return (LANGS as readonly string[]).includes(cand) ? (cand as Lang) : t.defaultLanguage;
}

export interface Selection {
  variant: z.infer<typeof Variant>;
  language: Lang;
  attachments: string[];
}

// @relation(REQ-F-050, scope=range_start)
/** The first conditional variant whose conditions hold, else the language's fallback. */
export function selectVariant(
  t: FollowUpTemplate,
  q: Questionnaire,
  lead: Pick<Lead, "answers" | "consent" | "locale">,
): Selection {
  const answers = effectiveAnswers(q, lead.answers);
  let language = leadLanguage(lead, t);
  if (!t.variants.some((v) => v.language === language)) language = t.defaultLanguage;
  const pool = t.variants.filter((v) => v.language === language);
  const variant =
    pool.find((v) => v.when?.length && holds(v.when, answers)) ??
    pool.find((v) => !v.when?.length) ??
    t.variants.find((v) => v.language === t.defaultLanguage && !v.when?.length)!;
  // the fallback may be in another language; attachments and the record follow the variant sent
  language = variant.language;
  const attachments = t.attachments
    .filter((a) => (!a.languages?.length || a.languages.includes(language)) && holds(a.when, answers))
    .map((a) => a.assetId);
  return { variant, language, attachments: [...new Set(attachments)] };
}
// @relation(REQ-F-050, scope=range_end)

const PLACEHOLDERS: Record<string, (x: RenderInput) => string | undefined> = {
  "contact.firstName": (x) => x.contact.firstName,
  "contact.lastName": (x) => x.contact.lastName,
  "contact.company": (x) => x.contact.company,
  "contact.jobTitle": (x) => x.contact.jobTitle,
  "event.name": (x) => x.eventName,
  "sender.name": (x) => x.senderName,
};
export const PLACEHOLDER_KEYS = Object.keys(PLACEHOLDERS);

interface RenderInput {
  contact: Lead["contact"];
  eventName: string;
  senderName: string;
}

/** Fill {{placeholder}} from the whitelist; unknown placeholders render empty. CR/LF never reach a subject. */
export function render(text: string, x: RenderInput, opts: { subject?: boolean } = {}): string {
  // own keys only: "constructor" and friends must not resolve through the prototype
  const out = text.replace(/\{\{\s*([a-zA-Z_.]+)\s*\}\}/g, (_, k: string) =>
    (Object.hasOwn(PLACEHOLDERS, k) ? (PLACEHOLDERS[k]!(x) ?? "") : "").toString(),
  );
  return opts.subject ? out.replace(/[\r\n]+/g, " ").slice(0, 250) : out;
}

// @relation(US-341-AC3, scope=range_start)
/**
 * The default template of an event without a saved one, sent in the company's name. The lead page previews it and the
 * event settings start from it, so both agree that a template exists (same text as the console starter).
 */
export function defaultTemplate(companyName: string, _eventName = "", lang: Lang = "en"): FollowUpTemplate {
  // the sender is the company (the event name goes into the subject through {{event.name}})
  const name = safeDisplayName(companyName) && companyName.trim() ? companyName.trim().slice(0, 100) : "Messe-Team";
  void _eventName;
  return {
    defaultLanguage: lang,
    fromName: name,
    variants: [
      {
        key: "default-en",
        language: "en",
        subject: "Thank you for visiting us at {{event.name}}",
        body: "Hello {{contact.firstName}} {{contact.lastName}},\n\nthank you for the conversation at {{event.name}}. As promised, here is more information.\n\nBest regards\n{{sender.name}}",
      },
      {
        key: "default-de",
        language: "de",
        subject: "Danke für Ihren Besuch auf der {{event.name}}",
        body: "Guten Tag {{contact.firstName}} {{contact.lastName}},\n\nvielen Dank für das Gespräch auf der {{event.name}}. Wie versprochen erhalten Sie weitere Informationen.\n\nMit freundlichen Grüßen\n{{sender.name}}",
      },
    ],
    attachments: [],
  };
}
// @relation(US-341-AC3, scope=range_end)
