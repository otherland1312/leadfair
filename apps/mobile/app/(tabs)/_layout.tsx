// @relation(US-303, scope=file)
// Tab bar: Leads | a large scan button in the centre, within thumb reach (two equal slots centre it, model/tabbar.ts) |
// Settings. The Leads tab shows the count of today's unfinished conversations.
// Team = `(tabs)/team.tsx`. Screens end above the bar, so their toasts (ToastHost) never sit under it.
import { Text, View } from "react-native";
import { Tabs, router } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { Icon } from "../../src/components/Icon";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useQuery } from "@powersync/react-native";
import { PressableBase } from "../../src/components/PressableBase";
import { useSession } from "../../src/session";
import { useI18n } from "../../src/i18n";
import { sizes, typeRole, useTheme } from "../../src/theme";
import { tabBarRow } from "../../src/components/model/tabbar";
import { layoutIntent } from "../../src/components/layoutIntent";

interface TabBarProps {
  state: { index: number; routes: { name: string }[] };
  navigation: { navigate(name: string): void };
}

/** Conversations of the event not completed yet, any day (the same set as "Unfinished"). */
function useUnfinishedCount(): number {
  const { eventId } = useSession();
  return (
    useQuery<{ n: number }>(
      "SELECT count(*) AS n FROM leads WHERE event_id = ? AND deleted_at IS NULL AND completed_at IS NULL",
      [eventId ?? ""],
    ).data[0]?.n ?? 0
  );
}

function TabBar({ state, navigation }: TabBarProps) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const insets = useSafeAreaInsets();
  const c = t.color;
  const s = sizes(t);
  const unfinished = useUnfinishedCount();
  const tab = (name: string, label: string, icon: keyof typeof Ionicons.glyphMap, count = 0) => {
    const active = state.routes[state.index]?.name === name;
    return (
      <PressableBase
        testID={`tab-${name}`}
        size="booth"
        pressed="none"
        accessibilityRole="tab"
        accessibilityState={{ selected: active }}
        accessibilityLabel={count ? `${label}, ${tr("list.unfinished", { n: count })}` : label}
        onPress={() => navigation.navigate(name)}
        style={{ ...tabBarRow.tab, alignItems: "center", justifyContent: "center", gap: t.space[1] / 2 }}
      >
        <View>
          <Icon name={icon} size={s.icon.md} color={active ? c.brandText : c.muted} />
          {count ? (
            <View
              testID={`tab-${name}-count`}
              style={{
                position: "absolute",
                top: -t.space[2],
                left: s.icon.md - t.space[1],
                minWidth: s.icon.md,
                paddingHorizontal: t.space[1],
                borderRadius: t.radius.pill,
                backgroundColor: c.statusNeeds,
                alignItems: "center",
              }}
            >
              <Text style={{ ...typeRole(t, "caption", "bold"), color: c.onStatusNeeds }}>{count}</Text>
            </View>
          ) : null}
        </View>
        <Text
          style={{ ...typeRole(t, "caption", active ? "semibold" : "regular"), color: active ? c.brandText : c.muted }}
        >
          {label}
        </Text>
      </PressableBase>
    );
  };
  const d = t.touch.booth;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        backgroundColor: c.surface,
        borderTopWidth: t.borderWidth.hairline,
        borderTopColor: c.border,
        paddingBottom: insets.bottom,
      }}
    >
      {/* two equal slots around the fixed scan button, so it sits on the screen centre line (model/tabbar.ts) */}
      <View style={tabBarRow.start}>{tab("index", tr("tabs.leads"), "list", unfinished)}</View>
      <PressableBase
        testID="tab-scan"
        nativeID={layoutIntent("center-screen", "center")}
        size="none"
        accessibilityLabel={tr("tabs.scan")}
        onPress={() => router.push("/scan")}
        style={{
          ...tabBarRow.centre,
          width: d,
          height: d,
          borderRadius: d / 2,
          backgroundColor: c.brand,
          alignItems: "center",
          justifyContent: "center",
          marginTop: -t.space[4],
          ...t.elevation[2].native,
        }}
      >
        <Icon name="scan-outline" size={s.icon.lg} color={c.onBrand} />
      </PressableBase>
      {/* the Team tab (screen `(tabs)/team.tsx`) */}
      <View style={tabBarRow.end}>
        {tab("team", tr("team.tab"), "people-outline")}
        {tab("settings", tr("tabs.settings"), "settings-outline")}
      </View>
    </View>
  );
}

export default function TabsLayout() {
  return (
    <Tabs
      screenOptions={{ headerShown: false }}
      tabBar={(p) => (
        <TabBar
          state={p.state}
          navigation={{
            navigate: (name) => {
              const r = p.state.routes.find((x) => x.name === name);
              if (r) p.navigateToTab(r.key);
            },
          }}
        />
      )}
    >
      <Tabs.Screen name="index" />
      <Tabs.Screen name="team" />
      <Tabs.Screen name="settings" />
    </Tabs>
  );
}
