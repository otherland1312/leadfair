// @relation(US-216-AC5, US-241, scope=file)
// The event team's member strip (D28): a horizontal row of chips (photo or initials, name, role, optional count).
// Used by the Team tab (tap filters to that colleague) and by "Hand to…" (D30: tap picks the colleague who
// takes the conversation; a member who cannot take it is shown dimmed with the reason).
import { ScrollView, Text, View } from "react-native";
import { PressableBase } from "../components/PressableBase";
import { useI18n, type MessageKey } from "../i18n";
import { typeRole, useTheme } from "../theme";
import { Avatar } from "./parts";
import type { StripEntry } from "./model";

const ROLES = new Set(["booth_staff", "expert", "event_manager"]);

export function MemberStrip(p: {
  entries: readonly StripEntry[];
  /** one key (Team tab, hand-over) or a set (help request: several colleagues) */
  selected: string | null | ReadonlySet<string>;
  onPress: (e: StripEntry) => void;
  /** accessibility label of one chip (the Team tab: "Show X's conversations today"; hand-over: "Hand to X") */
  actionLabel: (name: string) => string;
  /** a reason the chip cannot be picked (shown under it), or null */
  blocked?: (e: StripEntry) => string | null;
  testID?: string;
  /** chip test ids: `${prefix}-${key}` (Team tab: team-member) */
  prefix?: string;
  inset?: number;
}) {
  const t = useTheme();
  const c = t.color;
  const { t: tr } = useI18n();
  const prefix = p.prefix ?? "team-member";
  return (
    <ScrollView
      testID={p.testID}
      horizontal
      showsHorizontalScrollIndicator={false}
      accessibilityLabel={tr("team.strip")}
      keyboardShouldPersistTaps="handled"
      style={{ flexGrow: 0 }}
      contentContainerStyle={{
        gap: t.space[2],
        paddingHorizontal: p.inset ?? t.rhythm.insetScreen,
        paddingBottom: t.space[2],
      }}
    >
      {p.entries.map((e) => {
        const on = typeof p.selected === "string" || p.selected === null ? p.selected === e.key : p.selected.has(e.key);
        const name = e.me ? tr("team.strip.you") : e.name;
        const role = e.role ? tr((ROLES.has(e.role) ? `team.role.${e.role}` : "team.role.other") as MessageKey) : null;
        const why = p.blocked?.(e) ?? null;
        const sub =
          why ?? [role, e.count !== null ? tr("team.member.count", { n: e.count }) : null].filter(Boolean).join(" · ");
        return (
          <PressableBase
            key={e.key}
            testID={`${prefix}-${e.key}`}
            size="min"
            pressed="fill"
            accessibilityRole="button"
            accessibilityState={{ selected: on, disabled: !!why }}
            accessibilityLabel={[p.actionLabel(name), sub].filter(Boolean).join(", ")}
            onPress={() => !why && p.onPress(e)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: t.space[2],
              paddingHorizontal: t.space[2],
              paddingVertical: t.space[1],
              borderRadius: t.radius.md,
              borderWidth: on ? t.borderWidth.focus : t.borderWidth.hairline,
              borderColor: on ? c.brand : c.border,
              backgroundColor: on ? c.brandSubtle : c.surface,
              maxWidth: t.touch.hero * 3,
              opacity: why ? 0.55 : 1,
            }}
          >
            <Avatar
              name={e.name || name}
              me={e.me}
              userId={e.userId ?? null}
              {...(e.photo !== undefined ? { photo: e.photo } : {})}
              testID={`${prefix}-${e.key}-avatar`}
            />
            <View style={{ flexShrink: 1 }}>
              <Text
                testID={`${prefix}-${e.key}-name`}
                numberOfLines={1}
                style={{ ...typeRole(t, "caption", "semibold"), color: on ? c.brandText : c.text }}
              >
                {name}
              </Text>
              {sub ? (
                <Text
                  testID={`${prefix}-${e.key}-sub`}
                  numberOfLines={2}
                  style={{ ...typeRole(t, "caption"), color: c.muted }}
                >
                  {sub}
                </Text>
              ) : null}
            </View>
          </PressableBase>
        );
      })}
    </ScrollView>
  );
}
