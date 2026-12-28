// Event selection: the events of the user's scope, synced by PowerSync (event_config bucket).
import { FlatList, Text } from "react-native";
import { router } from "expo-router";
import { Icon } from "../src/components/Icon";
import { Screen } from "../src/components/Screen";
import { EmptyState } from "../src/components/EmptyState";
import { useEvents } from "../src/hooks";
import { useSession } from "../src/session";
import { useI18n } from "../src/i18n";
import { PressableBase } from "../src/components/PressableBase";
import { font, sizes, useTheme } from "../src/theme";

export default function Events() {
  const s = useSession();
  const events = useEvents();
  const { t: tr } = useI18n();
  const t = useTheme();
  return (
    <Screen title={tr("events.title")} onBack={s.eventId ? () => router.back() : undefined}>
      <FlatList
        data={events}
        keyExtractor={(e) => e.id}
        ListEmptyComponent={
          <EmptyState icon="calendar-outline" title={tr("events.none")} body={tr("events.none.sub")} />
        }
        renderItem={({ item }) => (
          <PressableBase
            testID={`event-${item.slug ?? item.id}`}
            accessibilityRole="button"
            size="none"
            pressed="fill"
            feedback="select"
            onPress={async () => {
              await s.selectEvent(item.id);
              router.replace("/(tabs)");
            }}
            style={{
              minHeight: sizes(t).rowMin,
              flexDirection: "row",
              alignItems: "center",
              gap: t.space[3],
              paddingHorizontal: t.space[4],
              backgroundColor: t.color.surface,
              borderBottomWidth: t.borderWidth.hairline,
              borderBottomColor: t.color.border,
            }}
          >
            <Icon
              name={item.id === s.eventId ? "radio-button-on" : "radio-button-off"}
              size={sizes(t).icon.md}
              color={t.color.brand}
              alignTo={["body", "semibold"]}
            />
            <Text style={{ ...font(t, "md", "semibold"), color: t.color.text, flex: 1 }}>{item.name}</Text>
            {item.starts_on ? <Text style={{ ...font(t, "xs"), color: t.color.muted }}>{item.starts_on}</Text> : null}
          </PressableBase>
        )}
      />
    </Screen>
  );
}
