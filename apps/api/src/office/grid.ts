// @relation(US-301, scope=file)
// The office grid. Rating, contact type, intention, owner and captured-by (name) next to the
// CRM state; filters for rating and contact type; sort "rating, then time". The rating is read on the
// event's scale (lc_rating_index / lc_rating_level, migration 0797): "top" = the best level of each event,
// a level key matches every stored value that resolves to that level (legacy A / B / C by position).
// Same scoping as the leads grid:
// event scopes, own leads only for booth roles (readsOwnLeadsOnly), no capturer in lists while
// per-person statistics are off (the lead page keeps it).
import { z } from "zod";
import type { Queryable } from "@leadfair/db";
import { can, readsOwnLeadsOnly, visibleEvents } from "@leadfair/policy";
import type { Principal } from "../auth/principal.ts";
import { perPersonEnabled } from "../privacy/works-council.ts";
import { marketingState } from "../mail/doi.ts";
import { CAPTURER_COLS, CAPTURER_JOINS, capturedByName } from "./names.ts";
import { levelOut, ratingConfigOf, scaleOut, type RatingLevel } from "../rating.ts";

const csv = <T extends string>(values: readonly [T, ...T[]]) =>
  z
    .string()
    .max(200)
    .transform((s) =>
      s
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values)).max(values.length));

export const GridQuery = z.object({
  event: z.uuid().optional(),
  q: z.string().max(100).trim().optional(),
  /** level keys of the event's scale ("hot,warm"; a legacy A / B / C matches by position), "top" = the best level,
   *  "none" = not rated */
  rating: z
    .string()
    .max(200)
    .transform((s) =>
      s
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string().regex(/^[A-Za-z0-9_-]{1,32}$/)).max(7))
    .optional(),
  /** "customer,prospect"; an unset type counts as prospect */
  type: csv(["customer", "prospect", "competitor", "applicant", "press", "other"] as const).optional(),
  /** a member id, or "none" (needs owner) */
  owner: z.union([z.uuid(), z.literal("none")]).optional(),
  sync: z.enum(["pending", "synced", "error", "review", "paused", "csv_only"]).optional(),
  status: z.enum(["draft", "captured", "enriched", "reviewed", "synced", "discarded", "needs_review"]).optional(),
  sort: z.enum(["rating", "capturedAt", "score", "name", "company"]).default("capturedAt"),
  dir: z.enum(["asc", "desc"]).default("desc"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
export type GridQuery = z.infer<typeof GridQuery>;

// position on the event's scale (0 = best); unrated, switched off or unknown last
const RATING_ORDER = "coalesce(lc_rating_index(e.rating, l.rating), 99)";
const SORTS: Record<GridQuery["sort"], (dir: string) => string> = {
  // "rating, then time": the top level first, newest first within a level (dir flips the rating order only)
  rating: (dir) => `${RATING_ORDER} ${dir === "desc" ? "asc" : "desc"}, l.captured_at desc`,
  capturedAt: (dir) => `l.captured_at ${dir}`,
  score: (dir) => `l.score ${dir} nulls last`,
  name: (dir) => `lower(coalesce(l.contact ->> 'lastName', '')) ${dir}`,
  company: (dir) => `lower(coalesce(l.contact ->> 'company', '')) ${dir}`,
};

export const GENERIC_ERROR = "the CRM did not accept this lead yet; an admin can see the details";

export async function gridRows(q: Queryable, p: Principal, f: GridQuery) {
  const own = readsOwnLeadsOnly(p) ? p.ref : null;
  const ratings = f.rating ?? null;
  const types = f.type ?? null;
  const params: unknown[] = [
    p.tenantId,
    visibleEvents(p),
    f.event ?? null,
    own,
    f.q ? `%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null,
    ratings ? ratings.filter((r) => r !== "none" && r !== "top") : null,
    ratings ? ratings.includes("none") : false,
    types,
    f.owner && f.owner !== "none" ? f.owner : null,
    f.owner === "none",
    f.sync ?? null,
    f.status ?? null,
    ratings ? ratings.includes("top") : false,
  ];
  const where = `l.tenant_id = $1 and l.deleted_at is null and ($2::uuid[] is null or l.event_id = any($2)) and ($3::uuid is null or l.event_id = $3)
    and ($4::text is null or l.captured_by_principal = $4)
    and ($5::text is null or (coalesce(l.contact ->> 'firstName', '') || ' ' || coalesce(l.contact ->> 'lastName', '')) ilike $5 or (l.contact ->> 'company') ilike $5 or (l.contact ->> 'email') ilike $5)
    and ($6::text[] is null and not $7 and not $13
         or exists (select 1 from unnest($6::text[]) k where lc_rating_index(e.rating, l.rating) = lc_rating_index(e.rating, k))
         or ($7 and lc_rating_index(e.rating, l.rating) is null) or ($13 and lc_rating_index(e.rating, l.rating) = 0))
    and ($8::text[] is null or coalesce(l.contact_type, 'prospect') = any($8))
    and ($9::uuid is null or l.owner_user_id = $9) and (not $10 or l.owner_source = 'unrouted')
    and ($11::text is null or coalesce(s.status, 'pending') = $11) and ($12::text is null or l.status = $12)`;
  const from = `lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm'`;
  const total = (await q.query(`select count(*)::int as n from ${from} where ${where}`, params)).rows[0].n as number;
  const rows = (
    await q.query(
      `select l.id, l.event_id, e.name as event_name, e.ends_on, l.contact, l.source, l.status, l.score, l.rating, l.contact_type, l.intention,
              lc_rating_index(e.rating, l.rating) as rating_index, lc_rating_level(e.rating, l.rating) as rating_level,
              l.owner_user_id, l.owner_label, l.owner_source, l.captured_at, l.captured_by_principal, ${CAPTURER_COLS},
              coalesce(s.status, 'pending') as sync_status, s.reason as sync_reason, s.updated_at as sync_at,
              (l.card_image is not null or l.card_image_sealed is not null) as has_card,
              lead_marketing_permission(l.tenant_id, l.id) as mkt_ok, cr.id as cr_id, cr.doi_status, cr.withdrawn_at as mkt_withdrawn, cr.doi_confirmed_at,
              exists (select 1 from suppression x where x.tenant_id = l.tenant_id and x.subject_hash = cr.doi_recipient_hash) as mkt_suppressed
       from ${from}
       left join consent_record cr on cr.tenant_id = l.tenant_id and cr.lead_id = l.id and cr.purpose = 'marketing_email'
       ${CAPTURER_JOINS}
       where ${where} order by ${SORTS[f.sort](f.dir)}, l.id limit ${f.limit} offset ${f.offset}`,
      params,
    )
  ).rows;
  const perPerson = await perPersonEnabled(q, p.tenantId);
  // the scale the filter chips offer: the selected event's, or the one every visible event shares (else null:
  // the console offers "top level" and "not rated" only)
  const scales = (
    await q.query(
      "select e.rating from event e where e.tenant_id = $1 and e.deleted_at is null and ($2::uuid[] is null or e.id = any($2)) and ($3::uuid is null or e.id = $3)",
      [p.tenantId, visibleEvents(p), f.event ?? null],
    )
  ).rows.map((r) => ratingConfigOf(r.rating));
  const same = scales.length > 0 && scales.every((s) => JSON.stringify(s) === JSON.stringify(scales[0]));
  return {
    total,
    perPerson,
    scale: same ? scaleOut(scales[0]!) : null,
    items: rows.map((r) => ({
      id: r.id as string,
      eventId: r.event_id as string,
      eventName: r.event_name as string,
      name: [r.contact?.firstName, r.contact?.lastName].filter(Boolean).join(" "),
      company: (r.contact?.company as string | undefined) ?? null,
      email: (r.contact?.email as string | undefined) ?? null,
      source: r.source as string,
      status: r.status as string,
      rating: (r.rating as string | null) ?? null,
      ratingLevel: levelOut(r.rating_level as RatingLevel | null, r.rating_index as number | null),
      contactType: (r.contact_type as string | null) ?? "prospect",
      intention: (r.intention as string | null) ?? null,
      owner:
        r.owner_user_id && r.owner_source !== "unrouted"
          ? {
              userId: r.owner_user_id as string,
              name: (r.owner_label as string | null) ?? null,
              source: r.owner_source as string,
            }
          : null,
      // "Needs owner" = routing found no rule (owner_source 'unrouted'), as in the Owners queue and the nav count
      needsOwner: r.owner_source === "unrouted",
      // no capturer in lists while per-person statistics are off
      capturedBy: perPerson ? capturedByName(r) : null,
      score: (r.score as number | null) ?? null,
      capturedAt: new Date(r.captured_at).toISOString(),
      hasCard: Boolean(r.has_card),
      // the derived marketing state in words, never the raw booth flag
      consent: r.mkt_ok === true,
      marketing: r.cr_id
        ? marketingState(
            { doi_status: r.doi_status, withdrawn_at: r.mkt_withdrawn, doi_confirmed_at: r.doi_confirmed_at },
            r.mkt_suppressed,
          )
        : "none",
      sync: {
        status: r.sync_status as string,
        reason:
          r.sync_status === "error" && !can(p, "sync.read", { eventId: r.event_id }).allow
            ? GENERIC_ERROR
            : ((r.sync_reason as string | null) ?? null),
      },
    })),
  };
}
