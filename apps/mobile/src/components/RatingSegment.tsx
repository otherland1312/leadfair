// @relation(US-219-AC1, scope=file)
// Rating segment (rating-segment.md, XG-TR-5): one segment per level, 56 dp, one tap, change any time. Neutral:
// unselected = outline, selected = `rating-selected` fill for every level (no traffic lights).
// D29: the levels come from the event's rating setting (Hot / Warm / Cold by default, A / B / C, or 2-5 custom levels,
// best first); `value` is the stored rating (a level key, or a legacy A / B / C that maps by position).
// `captions` (D24): on the A / B / C scale a short neutral word under each letter ("follow up now" /
// "follow up" / "info only"), small and quiet (XG-SP-2, XG-TR-5); word labels need no caption.
import { Text, View } from "react-native";
import { DEFAULT_RATING_CONFIG, RATING_A11Y, type RatingConfig } from "@leadfair/design-tokens/vocab";
import { typeRole, useTheme } from "../theme";
import { useI18n, type MessageKey } from "../i18n";
import { PressableBase } from "./PressableBase";
import { useToastControl } from "./Toast";
import { ratingA11y, ratingSegmentModel, type Rating } from "./model/rating";

export type { Rating };

export function RatingSegment({
  value,
  onChange,
  size = "booth",
  testID = "rating",
  captions = false,
  scale = DEFAULT_RATING_CONFIG,
}: {
  value: string | null;
  onChange: (key: string) => void;
  size?: "booth" | "min";
  testID?: string;
  captions?: boolean;
  scale?: RatingConfig;
}) {
  const t = useTheme();
  const { lang, t: tr } = useI18n();
  const c = t.color;
  const toast = useToastControl();
  const h = size === "booth" ? t.touch.booth : t.touch.min;
  const segs = ratingSegmentModel(scale, value, lang);
  const withCaptions = captions && segs.some((s) => s.captionKey);
  return (
    <View
      testID={testID}
      accessibilityRole="radiogroup"
      accessibilityLabel={RATING_A11Y[lang].group}
      style={{ flexDirection: "row", gap: t.space[2] }}
    >
      {segs.map((s) => {
        const on = s.selected;
        const caption = withCaptions && s.captionKey ? tr(s.captionKey as MessageKey) : null;
        return (
          <PressableBase
            key={s.key}
            testID={`${testID}-${s.key}`}
            size={size}
            feedback="rating"
            accessibilityRole="radio"
            accessibilityState={{ selected: on, checked: on }}
            accessibilityLabel={
              caption ? `${ratingA11y(s.label, on, lang)}, ${caption}` : ratingA11y(s.label, on, lang)
            }
            onPress={() => {
              onChange(s.key);
              toast.extend(); // a rating tap gives the capture toast timing.rating-extend more
            }}
            style={{
              flex: 1,
              minWidth: h,
              ...(withCaptions ? { minHeight: h, paddingVertical: t.space[1] } : { height: h }),
              borderRadius: t.radius.md,
              borderWidth: t.borderWidth.control,
              borderColor: on ? c.ratingSelected : c.ratingIdle,
              backgroundColor: on ? c.ratingSelected : c.surface,
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: t.space[1],
            }}
          >
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              style={{ ...typeRole(t, "body", "bold"), color: on ? c.onRatingSelected : c.text }}
            >
              {s.label}
            </Text>
            {caption ? (
              <Text
                testID={`${testID}-${s.key}-caption`}
                numberOfLines={1}
                adjustsFontSizeToFit
                style={{ ...typeRole(t, "caption"), color: on ? c.onRatingSelected : c.muted }}
              >
                {caption}
              </Text>
            ) : null}
          </PressableBase>
        );
      })}
    </View>
  );
}
