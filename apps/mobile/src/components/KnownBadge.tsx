// The "known" badge. A desk-mode capture whose visitor I talked to before gets this quiet mark instead of
// the return-visit picker (nobody stands at the desk to answer it); the lead list offers the match ("Same person as
// …? Link"). Same look as the rating badge: hairline outline, neutral colour, never a status colour (XG-TR-5).
import { Text, View } from "react-native";
import { typeRole, useTheme } from "../theme";
import { useI18n } from "../i18n";

export function KnownBadge({ testID = "known-badge", label }: { testID?: string; label?: string }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const c = t.color;
  return (
    <View
      testID={testID}
      accessible
      accessibilityLabel={tr("known.a11y")}
      style={{
        height: t.space[6],
        paddingHorizontal: t.space[2],
        borderRadius: t.radius.sm,
        borderWidth: t.borderWidth.hairline,
        borderColor: c.ratingIdle,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text style={{ ...typeRole(t, "caption", "semibold"), color: c.muted }}>{label ?? tr("known.badge")}</Text>
    </View>
  );
}
