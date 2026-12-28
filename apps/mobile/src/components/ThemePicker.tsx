// Theme picker (theme-picker.md): Settings → Appearance. One radio row per theme with a small swatch drawn from
// that theme's own tokens (page, card, action, accent, its corner radius), the name and one line of character.
// A tap switches live (ThemeProvider re-renders every screen) and persists on the device.
import { Text, View } from "react-native";
import { Icon } from "./Icon";
import { theme as themeOf } from "@leadfair/design-tokens";
import {
  SYSTEM_PAIR,
  THEME_PREFERENCES,
  sizes,
  swatch,
  typeRole,
  useTheme,
  type ThemeMode,
  type ThemePreference,
} from "../theme";
import { PressableBase } from "./PressableBase";

/** Swatch: the theme's page colour with a card on it, an action bar and an accent dot, in the theme's radius. */
function Swatch({ mode }: { mode: ThemeMode }) {
  const t = useTheme();
  const o = themeOf(mode);
  const [bg, surface, brand, accent] = swatch(mode);
  const w = t.space[12] + t.space[4]; // 64
  const h = t.space[10] + t.space[2]; // 48
  return (
    <View
      style={{
        width: w,
        height: h,
        borderRadius: Math.min(o.radius.md, t.radius.md),
        backgroundColor: bg,
        borderWidth: t.borderWidth.hairline,
        borderColor: t.color.border,
        padding: t.space[1],
        justifyContent: "space-between",
      }}
    >
      <View
        style={{
          height: t.space[5],
          borderRadius: Math.min(o.radius.sm, t.radius.sm),
          backgroundColor: surface,
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: t.space[1],
          gap: t.space[1],
        }}
      >
        <View style={{ width: t.space[2], height: t.space[2], borderRadius: o.radius.pill, backgroundColor: accent }} />
        <View style={{ flex: 1, height: t.space[1], backgroundColor: o.color.text }} />
      </View>
      <View
        style={{ height: t.space[3], borderRadius: Math.min(o.radius.pill, t.space[3] / 2), backgroundColor: brand }}
      />
    </View>
  );
}

/** System = its light and dark theme side by side (follows the phone). */
function SystemSwatch() {
  const t = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        width: t.space[12] + t.space[4],
        height: t.space[10] + t.space[2],
        borderRadius: t.radius.sm,
        overflow: "hidden",
        borderWidth: t.borderWidth.hairline,
        borderColor: t.color.border,
      }}
    >
      {([SYSTEM_PAIR.light, SYSTEM_PAIR.dark] as const).map((m) => {
        const [bg, , brand] = swatch(m);
        return (
          <View key={m} style={{ flex: 1, backgroundColor: bg, justifyContent: "flex-end", padding: t.space[1] }}>
            <View style={{ height: t.space[3], borderRadius: t.radius.sm, backgroundColor: brand }} />
          </View>
        );
      })}
    </View>
  );
}

export function ThemePicker(p: {
  value: ThemePreference;
  onChange: (v: ThemePreference) => void;
  label: (v: ThemePreference) => { name: string; sub: string };
  groupLabel: string;
}) {
  const t = useTheme();
  const c = t.color;
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={p.groupLabel} style={{ gap: t.space[2] }}>
      {THEME_PREFERENCES.map((v) => {
        const selected = v === p.value;
        const { name, sub } = p.label(v);
        return (
          <PressableBase
            key={v}
            testID={`theme-${v}`}
            size="min"
            pressed="fill"
            feedback="select"
            accessibilityRole="radio"
            accessibilityState={{ checked: selected, selected }}
            accessibilityLabel={`${name}. ${sub}`}
            onPress={() => p.onChange(v)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: t.space[3],
              padding: t.space[2],
              borderRadius: t.radius.md,
              borderWidth: t.borderWidth.control,
              borderColor: selected ? c.brand : c.border,
              backgroundColor: pressed ? c.surfaceSunken : selected ? c.brandSubtle : c.surface,
            })}
          >
            {v === "system" ? <SystemSwatch /> : <Swatch mode={v} />}
            <View style={{ flex: 1, gap: t.space[1] }}>
              <Text
                style={{
                  ...typeRole(t, "body", selected ? "semibold" : "medium"),
                  color: selected ? c.brandText : c.text,
                }}
              >
                {name}
              </Text>
              <Text style={{ ...typeRole(t, "support"), color: selected ? c.brandText : c.muted }}>{sub}</Text>
            </View>
            {selected ? (
              <Icon
                testID={`theme-${v}-selected`}
                name="checkmark-circle"
                size={sizes(t).icon.lg}
                color={c.brandText}
              />
            ) : null}
          </PressableBase>
        );
      })}
    </View>
  );
}
