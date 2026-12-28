// Person vs conversation, the note log, the team view. Shared by the API, the
// sync contract (@leadfair/sync-core contract.ts) and the apps. The frozen device contract is
// docs/sync-contract.md; these schemas are its value types.
import { z } from "zod";

/**
 * One-tap gut rating of a conversation (US-219). The computed score stays beside it. The value is
 * the KEY of a level of the event's rating scale (`hot`, `A`, a custom key); values stored before rating
 * scales existed are A / B / C
 * and map onto the scale by position (@leadfair/design-tokens/vocab ratingIndex, SQL lc_rating_index).
 */
export const Rating = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);
export type Rating = z.infer<typeof Rating>;

/** One level of an event's rating scale, best first. */
export const RatingLevelSetting = z
  .object({
    key: Rating,
    label_de: z.string().trim().min(1).max(40),
    label_en: z.string().trim().min(1).max(40),
    crm_value: z.string().trim().min(1).max(255),
    tone: z.enum(["strong", "normal", "quiet"]).default("normal"),
  })
  .strict();
/**
 * The event's rating setting. Presets (`hot_warm_cold`, `abc`) carry their fixed levels (the server fills
 * them in); `custom` needs 2-5 levels with unique keys, ordered best -> worst.
 */
export const RatingSetting = z
  .object({
    enabled: z.boolean().default(true),
    scale: z.enum(["hot_warm_cold", "abc", "custom"]).default("hot_warm_cold"),
    levels: z.array(RatingLevelSetting).min(2).max(5).optional(),
  })
  .strict()
  .refine((x) => x.scale !== "custom" || (x.levels?.length ?? 0) >= 2, {
    message: "a custom scale needs 2-5 levels",
    path: ["levels"],
  })
  .refine((x) => !x.levels || new Set(x.levels.map((l) => l.key)).size === x.levels.length, {
    message: "level keys must be unique",
    path: ["levels"],
  });
export type RatingSetting = z.infer<typeof RatingSetting>;

/** Contact type (US-218). Unset (null) means "prospect". */
export const ContactType = z.enum(["customer", "prospect", "competitor", "applicant", "press", "other"]);
export type ContactType = z.infer<typeof ContactType>;
export const DEFAULT_CONTACT_TYPE: ContactType = "prospect";
/** Types that go to sales (lead KPIs, CRM pipeline); the others are export-only by default (US-218). */
export const SALES_CONTACT_TYPES: ReadonlySet<ContactType> = new Set(["customer", "prospect"]);

/** BCP 47-ish language tag of the visitor (consent text, follow-up language): "de", "en", "pt-BR". */
export const VisitorLanguage = z
  .string()
  .regex(/^[a-z]{2,3}(-[A-Za-z0-9]{1,8})*$/)
  .max(35);

/** CRM state as the device sees it (lead.crm_status). `paused` = CRM outage, retried later (US-337). */
export const DeviceCrmStatus = z.enum(["pending", "review", "error", "synced", "paused", "csv_only"]);
export type DeviceCrmStatus = z.infer<typeof DeviceCrmStatus>;

/** The deduplicated visitor (server only; devices see the id). */
export const Person = z.object({
  id: z.uuid(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  company: z.string().nullable(),
  emails: z.array(z.string()),
  phones: z.array(z.string()),
  badgeIds: z.array(z.string()),
});
export type Person = z.infer<typeof Person>;

export const NOTE_MAX_CHARS = 5000;
/** One entry of a conversation's note log. `body` is "" once the author deleted it. */
export const NoteEntry = z.object({
  id: z.uuid(),
  leadId: z.uuid(),
  authorUserId: z.uuid().nullable(),
  authorLabel: z.string(),
  body: z.string().max(NOTE_MAX_CHARS),
  createdAt: z.string(),
  hlc: z.string(),
  editedAt: z.string().nullable(),
  deletedAt: z.string().nullable(),
});
export type NoteEntry = z.infer<typeof NoteEntry>;

/** A colleague's conversation as the team view shows it: nothing else leaves the owner's scope. */
export const TeamConversation = z.object({
  id: z.uuid(),
  eventId: z.uuid(),
  personId: z.uuid().nullable(),
  personName: z.string().nullable(),
  company: z.string().nullable(),
  ownerUserId: z.uuid().nullable(),
  ownerLabel: z.string().nullable(),
  /** null = "no topic yet" */
  intention: z.string().nullable(),
  capturedAt: z.string(),
  updatedAt: z.string(),
});
export type TeamConversation = z.infer<typeof TeamConversation>;

/** GET /api/sync/person-lookup answer (US-208 duplicate hint, US-209 return visit). */
export const PersonLookup = z.object({
  personId: z.uuid().nullable(),
  conversations: z.array(
    z.object({
      id: z.uuid(),
      ownerUserId: z.uuid().nullable(),
      ownerLabel: z.string().nullable(),
      capturedAt: z.string(),
      intention: z.string().nullable(),
      /** captured by the caller */
      mine: z.boolean(),
      /** 1.3: the person behind the key has a name compatible with the `name` the phone sent (absent: not asked) */
      nameChecked: z.boolean().optional(),
    }),
  ),
  /** server time spent (ms); the device gives up after LOOKUP_BUDGET_MS and shows no label */
  tookMs: z.number(),
});
export type PersonLookup = z.infer<typeof PersonLookup>;
export const LOOKUP_BUDGET_MS = 1500;
/** "same capture" window (US-208): a second source of the same person, same phone and staff, within it attaches */
export const SAME_CAPTURE_WINDOW_MS = 120_000;

/** A published consent / notice text version as synced to the phone (US-117). */
export const ConsentText = z.object({
  id: z.uuid(),
  // contract 1.2: `marketing_question` = the short spoken question staff read aloud
  purpose: z.enum(["marketing_email", "capture_notice", "partner_sharing", "marketing_question"]),
  language: z.string(),
  version: z.string(),
  body: z.string(),
  validFrom: z.string(),
  /** contract 1.2: the workspace's privacy page (`mail_policy.privacy_url`) on `capture_notice` rows, else null */
  privacyUrl: z.string().nullable().optional(),
});
export type ConsentText = z.infer<typeof ConsentText>;

/** The newest text of a purpose + language that is valid at `now` (what the phone must show). */
export function currentConsentText<
  T extends { purpose: string; language: string; version: string; validFrom?: string; valid_from?: string },
>(texts: readonly T[], purpose: string, language: string, now = Date.now()): T | null {
  const at = (t: T) => Date.parse(t.validFrom ?? t.valid_from ?? "");
  return (
    texts
      .filter((t) => t.purpose === purpose && t.language === language && at(t) <= now)
      .sort((a, b) => at(b) - at(a) || (a.version < b.version ? 1 : -1))[0] ?? null
  );
}

/**
 * The conversation's intention (US-208/AC6): the answer to the single-choice question flagged
 * `intention`, else null ("no topic yet"). The server derives lead.intention with the same rule
 * (migration 0700 `_lc_intention_of`).
 */
export function intentionOf(
  questionnaire: { questions: readonly { id: string; type: string; intention?: boolean | undefined }[] },
  answers: Record<string, unknown>,
): string | null {
  const q = questionnaire.questions.find((x) => x.intention === true);
  if (!q) return null;
  const v = answers[q.id];
  return typeof v === "string" && v !== "" ? v.slice(0, 500) : null;
}
