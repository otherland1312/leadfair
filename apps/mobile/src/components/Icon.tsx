// Icon: the only way screens draw an icon glyph (lint rule raw-icon). Next to text, pass the text's
// role (and weight): `alignTo="body"` / `alignTo={["support", "semibold"]}`; the icon then moves down by the
// optical drop of that text (x-height middle vs. line-box middle, model/optical.ts), so icon and label share one
// vertical centre in every theme and face. Standalone icons (close, back, illustrations) take no alignTo.
import { Ionicons } from "@expo/vector-icons";
import type { StyleProp, TextStyle } from "react-native";
import { useTheme, type TypeRole } from "../theme";
import { iconShift, iconShiftFor } from "./model/optical";

export type IconName = keyof typeof Ionicons.glyphMap;
type Weight = "regular" | "medium" | "semibold" | "bold";

/** The text an icon sits next to: a type role, [role, weight], or a size outside the roles (font(t, …), visitor text). */
export type IconAlign = TypeRole | readonly [TypeRole, Weight] | { size: number; weight?: Weight };

export function Icon(p: {
  name: IconName;
  size: number;
  color: string;
  alignTo?: IconAlign;
  testID?: string;
  accessibilityLabel?: string;
  style?: StyleProp<TextStyle>;
}) {
  const t = useTheme();
  const a = p.alignTo;
  const shift = !a
    ? 0
    : typeof a === "string"
      ? iconShiftFor(t as never, a)
      : "size" in a
        ? iconShift(t.font.face[a.weight ?? "regular"], a.size)
        : iconShiftFor(t as never, a[0], a[1]);
  return (
    <Ionicons
      testID={p.testID}
      accessibilityLabel={p.accessibilityLabel}
      name={p.name}
      size={p.size}
      color={p.color}
      style={[shift ? { transform: [{ translateY: shift }] } : null, p.style]}
    />
  );
}
