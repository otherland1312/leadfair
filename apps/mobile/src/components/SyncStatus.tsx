// Sync status (status-pill.md v0.2): one vocabulary for phone and console (design-tokens/vocab):
// On phone · Sent · In CRM · Needs you (· Needs 2 answers) · CRM paused. Always icon + word; colour role
// per state; `font.size.pill` semibold; changes in place with a short cross-fade (never re-mounts the row).
import { useEffect, useRef } from "react";
import { Animated, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Icon } from "./Icon";
import { SYNC_STATE, SYNC_A11Y, type SyncState } from "@leadfair/design-tokens/vocab";
import { format } from "@leadfair/design-tokens/format";
import { roleColors, sizes, typeRole, useTheme } from "../theme";
import { useReducedMotion } from "./useReducedMotion";
import { useI18n } from "../i18n";
import { syncLabel } from "./model/sync";

export type { SyncState };

/**
 * `under`: for "needs", the sync state underneath (e.g. still on the phone): its icon stays visible, so the
 * pill keeps telling where the lead is. In the contrast theme pills are solid (bold status).
 */
export function SyncStatus({
  state,
  count,
  variant = "pill",
  under,
  testID,
}: {
  state: SyncState;
  count?: number;
  variant?: "pill" | "solid" | "inline";
  under?: SyncState;
  testID?: string;
}) {
  const t = useTheme();
  const { lang } = useI18n();
  const spec = SYNC_STATE[state];
  const role = roleColors(t, spec.role);
  const label = syncLabel(state, lang, count);
  const reduced = useReducedMotion();
  const fade = useRef(new Animated.Value(1)).current;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (reduced) return;
    fade.setValue(0.4);
    Animated.timing(fade, { toValue: 1, duration: t.timing.statusCrossfade, useNativeDriver: true }).start();
  }, [state, fade, reduced, t.timing.statusCrossfade]);
  const v = variant === "pill" && t.mode === "contrast" ? "solid" : variant;
  const fg = v === "solid" ? role.on : role.fg;
  const bg = v === "solid" ? role.fg : v === "pill" ? role.subtle : "transparent";
  const icon = state === "needs" && under && under !== "needs" ? SYNC_STATE[under].icon.native : spec.icon.native;
  const dot = icon === "ellipse";
  return (
    <Animated.View
      testID={testID ?? `sync-${state}`}
      accessible
      accessibilityLabel={format(lang, SYNC_A11Y[lang], { status: label })}
      style={{ opacity: fade, alignSelf: "flex-start" }}
    >
      <View
        style={{
          minHeight: sizes(t).pillHeight,
          borderRadius: t.radius.pill,
          paddingHorizontal: v === "inline" ? 0 : t.space[3],
          flexDirection: "row",
          alignItems: "center",
          gap: t.space[1],
          backgroundColor: bg,
        }}
      >
        <Icon
          name={icon as keyof typeof Ionicons.glyphMap}
          size={dot ? sizes(t).dot : t.icon.sm}
          color={fg}
          alignTo={["support", "semibold"]}
        />
        <Text style={{ ...typeRole(t, "support", "semibold"), color: fg }}>{label}</Text>
      </View>
    </Animated.View>
  );
}
