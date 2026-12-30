// Shared primitives of the public contract (SPEC-17/18): ids, timestamps, lead and CRM states.
import { z } from "zod";

/** Any 8-4-4-4-12 hex id (Postgres uuid); ids the API generates are random v4 UUIDs. */
export const ApiId = z.guid();
/** RFC 3339 date-time as the API returns it (always UTC, from Postgres). */
export const Timestamp = z.iso.datetime({ offset: true });
/**
 * RFC 3339 date-time the API accepts: years 1970..2999 (the documented pattern), normalised to UTC on
 * parse. Any RFC 3339 offset (up to +-23:59) is valid, but Postgres only takes +-15:59 and no year 0000.
 */
export const TimestampIn = z.iso
  .datetime({ offset: true })
  .regex(/^(?:19[7-9]\d|2\d{3})-/, "year must be within 1970..2999")
  // Zod keeps running checks after a failed one: leave unparseable input alone (it is already an issue)
  .overwrite((s) => {
    const t = Date.parse(s);
    return Number.isFinite(t) ? new Date(t).toISOString() : s;
  })
  .meta({ format: "date-time" });
export const LeadStatus = z.enum(["draft", "captured", "enriched", "reviewed", "synced", "discarded", "needs_review"]);
export type LeadStatus = z.infer<typeof LeadStatus>;
// @relation(US-206-AC2, scope=range_start)
// paused: CRM outage; csv_only: a conversation without a person and no matching CRM account
export const CrmSyncStatus = z.enum(["pending", "review", "error", "synced", "paused", "csv_only"]);
// @relation(US-206-AC2, scope=range_end)
export type CrmSyncStatus = z.infer<typeof CrmSyncStatus>;
export const Cursor = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[A-Za-z0-9_-]+$/);

/**
 * A trimmed, non-blank string. The pattern spells out the characters String#trim removes (instead of
 * \S, whose meaning differs between regex engines), so the documented schema matches what is accepted.
 */
export const nonBlank = (max: number) =>
  z
    .string()
    .max(max) // on the raw value, as documented
    .regex(/[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/, "must not be blank")
    .trim()
    .min(1);
