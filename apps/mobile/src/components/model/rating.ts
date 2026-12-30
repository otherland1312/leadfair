// Rating segment model (XG-TR-5): neutral levels, one tap, a11y wording. Pure: node-tested.
// D29: the levels come from the event's rating setting (on/off, Hot / Warm / Cold by default, A / B / C or custom
// levels); a stored value is a level key, and A / B / C stored before D29 map onto the scale by position.
import {
  DEFAULT_RATING_CONFIG,
  RATINGS,
  RATING_A11Y,
  CONTACT_TYPE,
  TYPE_A11Y,
  ratingIndex,
  ratingLabel,
  ratingShort,
  type ContactType,
  type Lang,
  type Rating,
  type RatingConfig,
  type RatingLevel,
} from "@leadfair/design-tokens/vocab";
import { format } from "@leadfair/design-tokens/format";

export { RATINGS, type Rating, type RatingConfig, type RatingLevel };

/** "Rating Hot" / "Bewertung Heiß": the selection is announced by accessibilityState, not repeated here. */
export function ratingA11y(r: string, _selected: boolean, lang: Lang): string {
  return format(lang, RATING_A11Y[lang].label, { r });
}

/** Tapping the selected level again keeps it (rating is "change any time", not a toggle). */
export function nextRating<T extends string>(current: T | null, tapped: T): T {
  return tapped ?? current;
}

/** Chip shows the icon only; the word only in the sheet and in the a11y label. */
export function typeChipModel(type: ContactType, lang: Lang) {
  const spec = CONTACT_TYPE[type];
  return {
    icon: spec.icon.native,
    word: spec.word[lang],
    a11y: format(lang, TYPE_A11Y[lang].label, { type: spec.word[lang] }),
    sales: spec.sales,
  };
}

/** The A / B / C captions ("follow up now" / "follow up" / "info only") belong to the letter scale only (D24); word labels speak for themselves. */
export const ratingCaptionKey = (cfg: RatingConfig, index: number): string | null =>
  cfg.scale === "abc" && index < 3 ? `ds.rating.caption.${RATINGS[index]}` : null;

/** One segment per level of the event's scale, best first; `selected` = the level the stored value resolves to. */
export function ratingSegmentModel(cfg: RatingConfig, stored: string | null | undefined, lang: Lang) {
  const sel = ratingIndex(cfg, stored);
  return cfg.levels.map((l, i) => ({
    key: l.key,
    label: ratingLabel(l, lang),
    selected: sel === i,
    captionKey: ratingCaptionKey(cfg, i),
  }));
}

// @relation(US-219-AC2, scope=range_start)
/**
 * D27: the list row's quiet rating badge. Nothing for an unrated conversation (the row's "⋯" sheet
 * offers "Rate the conversation" instead) and nothing when the event switched the rating off (D29); a rated one shows
 * the level's short label (A, Hot, Kalt; the initial of a longer label), the picker opens on tap.
 */
export function ratingBadgeModel(
  rating: string | null | undefined,
  cfg: RatingConfig = DEFAULT_RATING_CONFIG,
  lang: Lang = "en",
): { key: string; short: string; label: string; index: number; captionKey: string | null } | null {
  const i = ratingIndex(cfg, rating);
  if (i === null) return null;
  const l = cfg.levels[i]!;
  return {
    key: l.key,
    short: ratingShort(l, lang),
    label: ratingLabel(l, lang),
    index: i,
    captionKey: ratingCaptionKey(cfg, i),
  };
}
// @relation(US-219-AC2, scope=range_end)
