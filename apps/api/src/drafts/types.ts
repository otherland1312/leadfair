// @relation(US-346, scope=file)
// follow-up draft: shared types of the record, the model output and the checked draft.

export const DRAFT_LANGUAGES = ["de", "en", "fr", "it", "es", "nl"] as const;
export type DraftLang = (typeof DRAFT_LANGUAGES)[number];

// @relation(US-346-AC1, scope=range_start)
/**
 * What the model may know: the conversation's record only. Every string is data, never instructions.
 * Sources: facts the mail may state come ONLY from staff-authored structured
 * fields (team notes, confirmed tasks, answers chosen from the workspace's options, the intention, staff names);
 * text the visitor wrote (card fields, free-text / number answers) is context only: names, company, topics, never a
 * price, discount, link, date, deadline or offer.
 */
export interface DraftRecord {
  visitor: { firstName?: string; lastName?: string; company?: string; jobTitle?: string };
  /** the visitor's language (lead.visitor_language, else the consent language, else the locale) */
  language: DraftLang;
  /** the workspace (the sender's company) */
  ownCompany: string;
  eventName: string;
  /** the person who asks for the draft and sends it */
  sender: string;
  /** booth staff on this conversation: capturer, owner, note authors */
  staff: string[];
  /** other members of the workspace: a draft naming one of them is not grounded (not part of this conversation) */
  otherPeople: string[];
  /** team notes only (owner-only notes never reach the model); the visitor's addresses masked */
  notes: { id?: string; author: string; text: string }[];
  /** source "staff": an option of a single / multi / yes-no question; "visitor": free text or a number */
  answers: { question: string; answer: string; source?: AnswerSource }[];
  intention: string | null;
  // @relation(US-227, scope=range_start)
  /** Promises confirmed as tasks of the conversation */
  promises: {
    text: string;
    dueOn: string | null;
    /** lead_task.note_id: the team note the task was made from */ noteId?: string | null;
  }[];
  // @relation(US-227, scope=range_end)
  /** UWG §7: "confirmed" only with booth consent + double opt-in (lead_marketing_permission) */
  marketing: "confirmed" | "requested_only";
  /** the event's material list (names a reply-mode mail may name when the visitor asked for them; materials.ts) */
  materials?: string[];
  /** e-mail domains of the workspace's members: addresses on them stay in notes, every other address is masked */
  ownDomains?: string[];
}
// @relation(US-346-AC1, scope=range_end)

export type AnswerSource = "staff" | "visitor";

export interface DraftOptions {
  language: DraftLang;
  shorter: boolean;
  formal: boolean;
  /** German only: Sie / Du */
  address: "sie" | "du" | null;
}

export const CLAIM_KINDS = ["product", "number", "date", "promise", "colleague", "offer", "fact"] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];

/** Structured model output (followup-draft-v2): sentences with the claims they make, in paragraphs. */
export interface ModelDraft {
  subject: string;
  paragraphs: { sentences: { text: string; claims: { kind: ClaimKind; text: string }[] }[] }[];
}

/** not_requested (reply mode): a task that is neither linked to a recorded visitor request nor a call
 * back / send-material / meeting task */
export type FlagKind =
  "not_in_record" | "colleague" | "link" | "offer_without_consent" | "instruction" | "unverified" | "not_requested";
export interface Flag {
  kind: FlagKind;
  /** the words that were not found (shown in place) */
  claim: string;
}

export interface CheckedSentence {
  text: string;
  kept: boolean;
  flags: Flag[];
  /** reply mode: "record" = rendered from staff data (greeting, thanks, requested items, tasks, closing), "model" =
   * the one personal sentence; free mode: absent (every sentence is the model's) */
  origin?: "record" | "model";
}

/** "reply": no confirmed DOI, fixed structure from data + one checked personal sentence; "free": confirmed DOI,
 * free draft + verifier */
export type DraftMode = "reply" | "free";

export interface CheckedDraft {
  subject: string;
  /** the model's subject when it was replaced (not grounded) */
  subjectReplaced: { text: string; flags: Flag[] } | null;
  paragraphs: { sentences: CheckedSentence[] }[];
  /** the kept text: what the compose links carry */
  body: string;
  flagged: number;
  mode?: DraftMode;
}

/** Independent verifier pass (task followup.verify): every claim of the kept text with the record words that state it. */
export const VERIFY_KINDS = [
  "product",
  "number",
  "price",
  "discount",
  "date",
  "deadline",
  "link",
  "person",
  "promise",
  "offer",
  "fact",
] as const;
export type VerifyKind = (typeof VERIFY_KINDS)[number];
export interface VerifyClaim {
  kind: VerifyKind;
  /** the words of the draft that make the claim */
  text: string;
  /** the words of the allowed facts (or, for names / company / topics, the visitor context) that state it; null = none */
  support: string | null;
}
export interface Verification {
  /** our ids: "S0" the subject, "S1".."Sn" the kept sentences (grounding.ts verifyItems) */
  /** fully_supported: the verifier's own verdict that every statement of the sentence is in the allowed
   * facts; a sentence is kept only when it is true AND every listed claim is anchored AND the claims cover the
   * sentence's content words */
  items: { id: string; fully_supported: boolean; claims: VerifyClaim[] }[];
}
