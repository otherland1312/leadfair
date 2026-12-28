// Empty state (empty-state.md): one sentence teaches the next step, offered as one button.
import { Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Icon } from "./Icon";
import { typeRole, sizes, useTheme } from "../theme";
import { Button } from "./Button";
import { layoutIntent } from "./layoutIntent";

export function EmptyState(p: {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  body: string;
  cta?: { label: string; onPress: () => void; icon?: keyof typeof Ionicons.glyphMap };
  testID?: string;
}) {
  const t = useTheme();
  const s = sizes(t);
  return (
    <View
      testID={p.testID ?? "empty-state"}
      nativeID={layoutIntent("center")}
      style={{
        alignItems: "center",
        gap: t.rhythm.stackGroup,
        paddingVertical: t.space[10],
        paddingHorizontal: t.space[6],
      }}
    >
      <View
        style={{
          width: s.emptyIllustration,
          height: s.emptyIllustration,
          borderRadius: s.emptyIllustration / 2,
          backgroundColor: t.color.brandSubtle,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name={p.icon} size={t.icon.xl + t.space[3]} color={t.color.brandText} />
      </View>
      <Text style={{ ...typeRole(t, "body", "bold"), color: t.color.text, textAlign: "center" }}>{p.title}</Text>
      <Text style={{ ...typeRole(t, "support"), color: t.color.muted, textAlign: "center" }}>{p.body}</Text>
      {p.cta ? (
        <Button
          testID="empty-state-cta"
          label={p.cta.label}
          onPress={p.cta.onPress}
          icon={p.cta.icon ?? "scan-outline"}
        />
      ) : null}
    </View>
  );
}
