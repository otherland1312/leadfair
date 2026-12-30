// @relation(US-219, scope=file)
// The rating per event. The API stores the full setting (a preset with its levels), so SQL
// (lc_rating_index / lc_rating_level, migration 0797), the phones (sync contract 1.4) and the CRM push read one
// shape. Stored lead values are level keys; A / B / C stored before per-event scales map onto the scale by position.
import type { Queryable } from "@leadfair/db";
import type { RatingSetting } from "@leadfair/domain";
import {
  RATING_PRESETS,
  ratingConfigOf,
  ratingIndex,
  type RatingConfig,
  type RatingLevel,
} from "@leadfair/design-tokens/vocab";

export { ratingConfigOf, ratingIndex, type RatingConfig, type RatingLevel };

/** The validated request body -> the stored setting (presets get their levels; a custom scale keeps its own). */
export function normalizeRating(b: RatingSetting): RatingConfig {
  if (b.scale === "custom")
    return {
      enabled: b.enabled,
      scale: "custom",
      levels: b.levels!.map((l) => ({
        key: l.key,
        label_de: l.label_de,
        label_en: l.label_en,
        crm_value: l.crm_value,
        tone: l.tone,
      })),
    };
  return { enabled: b.enabled, scale: b.scale, levels: RATING_PRESETS[b.scale].map((l) => ({ ...l })) };
}

/** What the console and /v1 read for one conversation: the level the stored value resolves to, or null. */
export interface RatingLevelOut {
  index: number;
  key: string;
  label: { de: string; en: string };
  crmValue: string;
  tone: RatingLevel["tone"];
}
export const levelOut = (
  level: RatingLevel | null | undefined,
  index: number | null | undefined,
): RatingLevelOut | null =>
  level && index !== null && index !== undefined
    ? {
        index,
        key: level.key,
        label: { de: level.label_de, en: level.label_en },
        crmValue: level.crm_value,
        tone: level.tone,
      }
    : null;

/** resolve in TS (same rules as SQL lc_rating_index) */
export function resolveLevel(cfg: RatingConfig, stored: string | null | undefined): RatingLevelOut | null {
  const i = ratingIndex(cfg, stored);
  return i === null ? null : levelOut(cfg.levels[i], i);
}

/** The scale as the console shows it (settings, filters, preview). */
export const scaleOut = (cfg: RatingConfig) => ({
  enabled: cfg.enabled,
  scale: cfg.scale,
  levels: cfg.levels.map((l) => ({ ...l })),
});

/** CRM values the tenant's events can send (dry-run picklist checks); only events with the rating switched on. */
export async function tenantRatingValues(q: Queryable, tenantId: string): Promise<string[]> {
  const rows = (await q.query("select rating from event where tenant_id = $1 and deleted_at is null", [tenantId])).rows;
  const out = new Set<string>();
  for (const r of rows) {
    const cfg = ratingConfigOf(r.rating);
    if (cfg.enabled) for (const l of cfg.levels) out.add(l.crm_value);
  }
  return [...out];
}
