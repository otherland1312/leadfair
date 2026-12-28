// Button (button.md v0.2): primary / secondary / ghost / danger / danger-secondary. Height touch.booth,
// radius md, 2 px outline, shared pressed style (PressableBase). "Disabled" stays tappable and explains
// itself (K10). Loading keeps the label and width (no layout jump) and blocks a second tap.
import { useEffect, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Icon } from "./Icon";
import { typeRole, sizes, useTheme } from "../theme";
import { PressableBase } from "./PressableBase";
import { layoutIntent } from "./layoutIntent";
import type { HapticKind } from "../haptics";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "danger-secondary";

export function Button(p: {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  icon?: keyof typeof Ionicons.glyphMap;
  disabled?: boolean;
  loading?: boolean;
  flex?: number;
  testID?: string;
  feedback?: HapticKind;
  size?: "booth" | "min";
}) {
  const t = useTheme();
  const c = t.color;
  // A label that wraps (German in a two-button dock) drops its icon and centres its lines: Android gives a wrapped
  // text the whole width, so icon + left-aligned lines sat up to 22 dp off centre (device layout check).
  // Once wrapped it stays so for this label (no flip-flop when the freed icon width would let it fit).
  const [wrapped, setWrapped] = useState(false);
  useEffect(() => setWrapped(false), [p.label]);
  const v = p.variant ?? "primary";
  const fill = p.disabled
    ? c.surfaceSunken
    : v === "primary"
      ? c.brand
      : v === "danger"
        ? c.danger
        : v === "ghost"
          ? "transparent"
          : c.surface;
  const fg = p.disabled
    ? c.muted
    : v === "primary"
      ? c.onBrand
      : v === "danger"
        ? c.onDanger
        : v === "danger-secondary"
          ? c.danger
          : c.brandText;
  const outline =
    v === "ghost" || p.disabled
      ? "transparent"
      : v === "secondary"
        ? c.borderStrong
        : v === "danger-secondary"
          ? c.danger
          : fill;
  // ds-lint-allow spinner: in-place loading of a button the user just pressed (allow-list)
  const spinner = <ActivityIndicator color={fg} />;
  return (
    <PressableBase
      testID={p.testID}
      nativeID={layoutIntent("center")}
      size={p.size ?? "booth"}
      feedback={p.feedback}
      accessibilityLabel={p.label}
      accessibilityState={{ disabled: !!p.disabled, busy: !!p.loading }}
      onPress={p.loading ? undefined : p.onPress}
      style={{
        flex: p.flex,
        paddingHorizontal: t.space[5],
        borderRadius: t.radius.md,
        borderWidth: t.borderWidth.control,
        borderColor: outline,
        backgroundColor: fill,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}>
        {p.loading ? (
          spinner
        ) : p.icon && !wrapped ? (
          <Icon name={p.icon} size={sizes(t).icon.md} color={fg} alignTo={["body", "semibold"]} />
        ) : null}
        <Text
          onTextLayout={(e) => e.nativeEvent.lines.length > 1 && !wrapped && setWrapped(true)}
          style={{ ...typeRole(t, "body", "semibold"), color: fg, textAlign: "center", flexShrink: 1 }}
        >
          {p.label}
        </Text>
      </View>
    </PressableBase>
  );
}
