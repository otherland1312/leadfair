// The lead entity on the sync wire (SPEC-05): patch paths, value schemas, merge kind per field,
// and the conversion between a stored lead and its flattened path map.
// Paths: eventId, source, capturedAt, capturedBy (create_only) · contact.<field> (lww) ·
// answers.<questionId> (map_merge, each answer LWW) · consent, notes, cardImage, rawQr,
// completedAt, deletedAt (lww; deletedAt is the tombstone) · status (state machine) ·
// score, crmStatus, crmReason (server_only) · rating, contactType, visitorLanguage (lww;
// null = not chosen). `notes` is the legacy single field (lww, kept for older app versions); the
// note log is its own entity (notes.ts, entity "note_entry"), never a per-field LWW value.
import { z } from "zod";
import {
  AnswerValue,
  CaptureSource,
  Consent,
  CONTACT_FIELD_KEYS,
  ContactType,
  Rating,
  VisitorLanguage,
  type ContactFields,
  type Lead,
} from "@leadfair/domain";
import type { Actor, EntitySpec, EntityState, FieldSpec } from "./merge.ts";

export const LEAD_STATUSES = [
  "draft",
  "captured",
  "enriched",
  "reviewed",
  "synced",
  "discarded",
  "needs_review",
] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

const iso = z.iso.datetime({ offset: true });
const nullable = <T extends z.ZodType>(t: T) => t.nullable();
const contactValue = nullable(z.string().max(500));
/** ~3 MB of base64: a downscaled card photo. S3 media upload replaces this later. */
export const MAX_CARD_IMAGE_CHARS = 3_000_000;
const cardImage = nullable(
  z
    .string()
    .max(MAX_CARD_IMAGE_CHARS)
    .regex(/^data:image\/(jpeg|png|webp);base64,/),
);

const FIELDS: Record<string, FieldSpec> = {
  eventId: { kind: "create_only", value: z.uuid() },
  source: { kind: "create_only", value: CaptureSource },
  capturedAt: { kind: "create_only", value: iso },
  capturedBy: { kind: "create_only", value: z.string().min(1).max(200) },
  consent: { kind: "lww", value: nullable(Consent) },
  notes: { kind: "lww", value: nullable(z.string().max(5000)) },
  cardImage: { kind: "lww", value: cardImage },
  rawQr: { kind: "lww", value: nullable(z.string().max(10_000)) },
  completedAt: { kind: "lww", value: nullable(iso) },
  deletedAt: { kind: "lww", value: nullable(iso) },
  status: { kind: "state", value: z.enum(LEAD_STATUSES) },
  score: { kind: "server_only", value: z.number().int().min(0).max(100) },
  crmStatus: { kind: "server_only", value: nullable(z.string()) },
  crmReason: { kind: "server_only", value: nullable(z.string()) },
  rating: { kind: "lww", value: nullable(Rating) },
  contactType: { kind: "lww", value: nullable(ContactType) },
  visitorLanguage: { kind: "lww", value: nullable(VisitorLanguage) },
};
const ANSWER: FieldSpec = { kind: "map_merge", value: nullable(AnswerValue) };
const CONTACT: FieldSpec = { kind: "lww", value: contactValue };
// Any question id the questionnaire allows (dots, spaces, umlauts), no control characters.
const QUESTION_ID = /^answers\.([^\u0000-\u001f]{1,200})$/;
const CONTACT_KEYS = new Set<string>(CONTACT_FIELD_KEYS);

/**
 * Status transitions a device may request. Everything else in the lead life cycle
 * (captured -> enriched -> reviewed -> synced, needs_review) is driven by the server.
 */
const DEVICE_TRANSITIONS: Record<string, readonly LeadStatus[]> = {
  draft: ["discarded"],
  captured: ["discarded"],
  needs_review: ["discarded"],
  discarded: ["draft"],
};
const SERVER_TRANSITIONS: Record<string, readonly LeadStatus[]> = {
  draft: ["captured", "discarded", "needs_review"],
  captured: ["draft", "enriched", "reviewed", "synced", "discarded", "needs_review"],
  enriched: ["reviewed", "synced", "discarded", "needs_review"],
  reviewed: ["synced", "discarded", "needs_review"],
  needs_review: ["draft", "captured", "reviewed", "synced", "discarded"],
  synced: ["needs_review"],
  discarded: ["draft"],
};

export function canTransition(from: LeadStatus | undefined, to: LeadStatus, actor: Actor): boolean {
  if (from === undefined) return actor === "server" || to === "draft"; // a device creates drafts only
  if (from === to) return true;
  return ((actor === "device" ? DEVICE_TRANSITIONS : SERVER_TRANSITIONS)[from] ?? []).includes(to);
}

export const LEAD_SPEC: EntitySpec = {
  name: "lead",
  field(path) {
    if (FIELDS[path]) return FIELDS[path]!;
    if (path.startsWith("contact.") && CONTACT_KEYS.has(path.slice(8))) return CONTACT;
    if (QUESTION_ID.test(path)) return ANSWER;
    return null;
  },
  requiredOnCreate: ["eventId", "source", "capturedAt", "capturedBy"],
  canTransition: (path, from, to, actor) =>
    path === "status" && canTransition(from as LeadStatus | undefined, to as LeadStatus, actor),
};

/** A lead as stored on the server (domain Lead + the columns the sync model adds). */
export interface StoredLead extends Lead {
  status: LeadStatus;
  deletedAt?: string;
  rating?: Rating;
  contactType?: ContactType;
  visitorLanguage?: string;
}

/** Flatten a stored lead into the path map the merge works on. */
export function flattenLead(l: StoredLead): Record<string, unknown> {
  const v: Record<string, unknown> = {
    eventId: l.eventId,
    source: l.source,
    capturedAt: l.capturedAt,
    capturedBy: l.capturedBy,
    status: l.status,
    consent: l.consent ?? null,
    notes: l.notes ?? null,
    cardImage: l.cardImage ?? null,
    rawQr: l.rawQr ?? null,
    completedAt: l.completedAt ?? null,
    deletedAt: l.deletedAt ?? null,
    rating: l.rating ?? null,
    contactType: l.contactType ?? null,
    visitorLanguage: l.visitorLanguage ?? null,
  };
  for (const k of CONTACT_FIELD_KEYS) if (l.contact[k] !== undefined) v[`contact.${k}`] = l.contact[k];
  for (const [k, a] of Object.entries(l.answers)) v[`answers.${k}`] = a;
  return v;
}

/** Inverse of flattenLead. Null values become absent optional fields. */
export function unflattenLead(id: string, v: Record<string, unknown>): StoredLead {
  const contact: ContactFields = {};
  const answers: Record<string, z.infer<typeof AnswerValue>> = {};
  for (const [path, value] of Object.entries(v)) {
    if (value === null || value === undefined) continue;
    if (path.startsWith("contact.")) (contact as Record<string, string>)[path.slice(8)] = value as string;
    else if (path.startsWith("answers.")) answers[path.slice(8)] = value as z.infer<typeof AnswerValue>;
  }
  const opt = <K extends string>(k: K, path: string) =>
    v[path] === null || v[path] === undefined ? {} : ({ [k]: v[path] } as Record<K, never>);
  return {
    id,
    eventId: v.eventId as string,
    source: v.source as Lead["source"],
    capturedAt: v.capturedAt as string,
    capturedBy: v.capturedBy as string,
    status: (v.status as LeadStatus | undefined) ?? "draft",
    contact,
    answers,
    ...opt("consent", "consent"),
    ...opt("notes", "notes"),
    ...opt("cardImage", "cardImage"),
    ...opt("rawQr", "rawQr"),
    ...opt("completedAt", "completedAt"),
    ...opt("deletedAt", "deletedAt"),
    ...opt("rating", "rating"),
    ...opt("contactType", "contactType"),
    ...opt("visitorLanguage", "visitorLanguage"),
  };
}

/**
 * Server-derived status after a merge (SPEC-06 life cycle): completing a draft makes it
 * "captured"; reopening a captured lead (completedAt cleared) makes it a draft again.
 * Later states are owned by the pipeline (extraction, review, CRM push).
 */
export function deriveStatus(prev: LeadStatus | undefined, values: Record<string, unknown>): LeadStatus {
  const status = (values.status as LeadStatus | undefined) ?? prev ?? "draft";
  if (status === "discarded") return status;
  if (values.completedAt && status === "draft") return "captured";
  if (!values.completedAt && status === "captured") return "draft";
  return status;
}

export function leadState(l: StoredLead | null, clocks: Record<string, string>): EntityState {
  return l
    ? { exists: true, values: flattenLead(l), clocks: { ...clocks } }
    : { exists: false, values: {}, clocks: {} };
}
