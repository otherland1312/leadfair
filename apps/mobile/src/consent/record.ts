// @relation(US-230-AC2, US-117-AC2, US-231-AC2, US-231-AC3, scope=file)
// What a consent tap stores. Every patch is built from the text
// object the screen showed at the moment of the tap (never from a language state captured in a closure:
// an earlier bug stored `en` while DE was shown). The recorder is not a device field: the server
// takes the authenticated uploader. Platform-free, unit-tested.
//
// Besides the legacy top-level fields (sync contract 1.1: one version /
// language for all purposes) every patch keeps per-purpose evidence in `consent.purposes`
// {marketing_email, partner_sharing}: answer (null = shown, no answer), method, text version + id,
// language, time, and for a spoken answer the question staff read. Contract 1.1 servers strip the
// unknown key (zod object, non-strict; tested), so it travels in the upload payload now and is stored
// once a contract amendment adds it; `perPurposeOnServer()` is the feature check.
import { Consent, type ConsentMethod } from "@leadfair/domain";
import type { LeadRepo } from "@leadfair/capture-core";
import type { ShownText, VisitorLang } from "./texts.ts";

export type PurposeKey = "marketing_email" | "partner_sharing";
export type SpokenOrScreen = Extract<ConsentMethod, "spoken" | "visitor_screen">;
export interface QuestionRef {
  version: string;
  language: VisitorLang;
  textVersionId?: string;
  /** true = the app's built-in question (no published question text yet) */
  builtin: boolean;
}
export interface PurposeEvidence {
  /** true / false = the answer; null = the visitor screen was shown and given back without an answer */
  given: boolean | null;
  method: SpokenOrScreen;
  version: string;
  language: VisitorLang;
  textVersionId?: string;
  at: string;
  question?: QuestionRef;
}
export type ConsentRecord = Consent & { purposes?: Partial<Record<PurposeKey, PurposeEvidence>> };
export type ConsentPatch = Partial<ConsentRecord> & { capturedAt: string; noticeVersion: string };
export type Answer = "yes" | "no";

/** Feature check: does the sync contract (the shared Consent schema) store per-purpose evidence yet? */
export function perPurposeOnServer(
  schema: { shape: Record<string, unknown> } = Consent as unknown as { shape: Record<string, unknown> },
): boolean {
  return "purposes" in schema.shape;
}

const evidence = (
  given: boolean | null,
  method: SpokenOrScreen,
  shown: ShownText,
  now: Date,
  question?: ShownText,
): PurposeEvidence => ({
  given,
  method,
  version: shown.version,
  language: shown.language,
  ...(shown.textVersionId ? { textVersionId: shown.textVersionId } : {}),
  at: now.toISOString(),
  ...(question
    ? {
        question: {
          version: question.version,
          language: question.language,
          ...(question.textVersionId ? { textVersionId: question.textVersionId } : {}),
          builtin: !question.published,
        },
      }
    : {}),
});

/** The marketing answer recorded so far: null = not asked yet, or shown and given back without an answer. */
export function answerOf(c: ConsentRecord | null | undefined): Answer | null {
  if (!c) return null;
  const e = c.purposes?.marketing_email;
  if (e) return e.given === null ? null : e.given ? "yes" : "no";
  if (c.purposes) return null; // per-purpose record without a marketing entry: never asked about e-mail
  if (c.method === "spoken" || c.method === "visitor_screen") return c.marketingEmail ? "yes" : "no";
  return c.marketingEmail ? "yes" : null;
}

/** How the standing marketing answer was obtained (null when none). */
export function answerMethod(c: ConsentRecord | null | undefined): SpokenOrScreen | null {
  if (answerOf(c) === null) return null;
  const m = c?.purposes?.marketing_email?.method ?? c?.method;
  return m === "spoken" || m === "visitor_screen" ? m : null;
}

/** The visitor screen was given back without an answer (not a "no"). */
export function shownWithoutAnswer(c: ConsentRecord | null | undefined): boolean {
  return c?.purposes?.marketing_email?.given === null;
}

/** The visitor screen shows a box ticked only when the visitor ticked it there themselves. */
export function visitorTicked(c: ConsentRecord | null | undefined, key: "marketingEmail" | "partnerShare"): boolean {
  const e = c?.purposes?.[key === "marketingEmail" ? "marketing_email" : "partner_sharing"];
  if (e) return e.method === "visitor_screen" && e.given === true;
  if (key === "partnerShare") return false;
  return c?.method === "visitor_screen" && c.marketingEmail === true;
}

/**
 * What a staff tap on Yes / No does. The same answer that already stands is never rewritten (a
 * visitor's own tick is the stronger evidence); a different answer over the visitor's own tick needs a
 * confirmation.
 */
export function staffTap(
  c: ConsentRecord | null | undefined,
  yes: boolean,
  question: ShownText,
): "skip" | "write" | "confirm" {
  const cur = answerOf(c);
  const want: Answer = yes ? "yes" : "no";
  if (cur === want) {
    // re-asked in another language: the record follows what was said this time (spoken only)
    const e = c?.purposes?.marketing_email;
    const spokenOther =
      answerMethod(c) === "spoken" &&
      (e
        ? e.question?.language !== question.language || e.question?.version !== question.version
        : c?.language !== question.language);
    return spokenOther ? "write" : "skip";
  }
  return answerMethod(c) === "visitor_screen" ? "confirm" : "write";
}

/** Staff taps Yes / No (method `spoken`, with the question read aloud), or the visitor ticks / declines (`visitor_screen`). */
export function marketingPatch(
  yes: boolean,
  method: SpokenOrScreen,
  shown: ShownText,
  now: Date,
  cur?: ConsentRecord | null,
  question?: ShownText,
): ConsentPatch {
  return {
    marketingEmail: yes,
    method,
    capturedAt: now.toISOString(),
    noticeVersion: shown.version,
    language: shown.language,
    // explicit undefined drops a stale id of an earlier text (JSON has no undefined)
    textVersionId: shown.textVersionId,
    purposes: {
      ...cur?.purposes,
      marketing_email: evidence(yes, method, shown, now, method === "spoken" ? question : undefined),
    },
  };
}

/**
 * Partner sharing (visitor screen only, offered once the contract stores per-purpose evidence). The legacy
 * top-level version / language / time stay those of a standing marketing yes (they describe that consent on
 * contract 1.1 servers); the partner evidence is its own entry. Without a marketing answer the top-level
 * method is `visitor_screen`.
 */
export function partnerPatch(
  on: boolean,
  cur: ConsentRecord | null | undefined,
  shown: ShownText,
  now: Date,
): ConsentPatch {
  const purposes = { ...cur?.purposes, partner_sharing: evidence(on, "visitor_screen", shown, now) };
  if (cur?.marketingEmail === true)
    return { partnerShare: on, capturedAt: cur.capturedAt, noticeVersion: cur.noticeVersion, purposes };
  return {
    partnerShare: on,
    capturedAt: now.toISOString(),
    noticeVersion: shown.version,
    language: shown.language,
    textVersionId: undefined,
    ...(answerOf(cur) === null ? { method: "visitor_screen" as const } : {}),
    purposes,
  };
}

/** The visitor screen was given back with no answer and none stood before: "shown, no answer" (not a no). */
export function shownNoAnswerPatch(
  cur: ConsentRecord | null | undefined,
  shown: ShownText,
  now: Date,
): ConsentPatch | null {
  if (answerOf(cur) !== null) return null;
  return {
    capturedAt: cur?.capturedAt ?? now.toISOString(),
    noticeVersion: cur?.noticeVersion ?? shown.version,
    ...(cur?.language ? {} : { language: shown.language }),
    purposes: { ...cur?.purposes, marketing_email: evidence(null, "visitor_screen", shown, now) },
  };
}

/** Optional signature (extra evidence, never required): keeps the answers, their times, texts and languages. */
export function signaturePatch(
  path: string,
  cur: ConsentRecord | null | undefined,
  shown: ShownText,
  now: Date,
): ConsentPatch {
  if (cur?.capturedAt && cur.noticeVersion)
    return { signature: path, capturedAt: cur.capturedAt, noticeVersion: cur.noticeVersion };
  return { signature: path, capturedAt: now.toISOString(), noticeVersion: shown.version, language: shown.language };
}

/**
 * The conversation's visitor language (lead.visitor_language, a device-writable LWW path):
 * capture-core's `LeadRepo.setVisitorLanguage`, which refuses a
 * discarded lead.
 */
export async function setVisitorLanguage(repo: LeadRepo, id: string, lang: VisitorLang): Promise<void> {
  return repo.setVisitorLanguage(id, lang);
}
