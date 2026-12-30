// @relation(US-219-AC2, scope=file)
// Rating badge + compact picker (D27): in the lead list the rating is a small, quiet badge, not a row of
// buttons. The badge is the level's short label (A, Hot, Kalt; the initial of a longer custom label) in a hairline
// outline (neutral, never coloured by value, XG-TR-5); nothing is drawn for an unrated conversation, and nothing when
// the event switched the rating off (D29). The hit area is the 48 dp minimum (hitSlop around the small mark).
// Tapping it opens RatingPicker: a BottomSheet (SheetFrame motion) with the event's levels; one tap sets or changes
// the rating and closes the sheet.
import { Text, View } from "react-native";
import { DEFAULT_RATING_CONFIG, type RatingConfig } from "@leadfair/design-tokens/vocab";
import { typeRole, useTheme } from "../theme";
import { useI18n, type MessageKey } from "../i18n";
import { PressableBase } from "./PressableBase";
import { BottomSheet } from "./BottomSheet";
import { RatingSegment } from "./RatingSegment";
import { ratingBadgeModel } from "./model/rating";

export function RatingBadge({
  value,
  onPress,
  testID = "rating-badge",
  scale = DEFAULT_RATING_CONFIG,
}: {
  value: string | null;
  onPress?: () => void;
  testID?: string;
  scale?: RatingConfig;
}) {
  const t = useTheme();
  const { t: tr, lang } = useI18n();
  const c = t.color;
  const m = ratingBadgeModel(value, scale, lang);
  if (!m) return null;
  const side = t.space[6];
  const mark = (
    <View
      style={{
        minWidth: side,
        height: side,
        paddingHorizontal: t.space[1],
        borderRadius: t.radius.sm,
        borderWidth: t.borderWidth.hairline,
        borderColor: c.ratingIdle,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text testID={`${testID}-${m.key}`} style={{ ...typeRole(t, "caption", "semibold"), color: c.muted }}>
        {m.short}
      </Text>
    </View>
  );
  const label = m.captionKey
    ? tr("list.row.rating.change", { r: m.label, caption: tr(m.captionKey as MessageKey) })
    : tr("list.row.rating.changePlain", { r: m.label });
  if (!onPress)
    return (
      <View testID={testID} accessibilityLabel={tr("list.row.rating", { r: m.label })}>
        {mark}
      </View>
    );
  return (
    <PressableBase
      testID={testID}
      size="none"
      hitSlop={(t.touch.min - side) / 2}
      accessibilityLabel={label}
      onPress={onPress}
      style={{ alignItems: "center", justifyContent: "center" }}
    >
      {mark}
    </PressableBase>
  );
}

export function RatingPicker({
  open,
  value,
  onPick,
  onClose,
  testID = "rating-picker",
  scale = DEFAULT_RATING_CONFIG,
}: {
  open: boolean;
  value: string | null;
  onPick: (key: string) => void;
  onClose: () => void;
  testID?: string;
  scale?: RatingConfig;
}) {
  const { t: tr } = useI18n();
  return (
    <BottomSheet open={open} onClose={onClose} title={tr("list.row.rate")} testID={testID}>
      <RatingSegment
        testID={`${testID}-rating`}
        captions
        scale={scale}
        value={value}
        onChange={(r) => {
          onPick(r);
          onClose();
        }}
      />
    </BottomSheet>
  );
}
