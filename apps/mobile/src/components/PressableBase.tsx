// Base tappable (XG-SM-2): every tappable element shares one pressed style (scale +
// opacity from motion.press), an optional haptic from tokens.feedback, the minimum touch size and a
// visible disabled state. The Pressable lint forbids raw Pressable/Touchable* elsewhere in screens.
import type { ReactNode } from "react";
import {
  Pressable,
  type AccessibilityActionInfo,
  type AccessibilityRole,
  type AccessibilityState,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { haptic, type HapticKind } from "../haptics";
import { useTheme } from "../theme";

export interface PressableBaseProps {
  onPress?: () => void;
  onLongPress?: () => void;
  /** haptic event name from tokens.feedback, fired on press */
  feedback?: HapticKind;
  /** "booth" = 56 (default for booth actions), "min" = 48, "none" = caller sizes it (e.g. a hero shutter) */
  size?: "booth" | "min" | "none";
  /** pressed style: "scale" (default), "fill" (rows: surface-sunken background), "none" */
  /** extra hit area around a visually small target; never set it on rows (they would overlap) */
  hitSlop?: number;
  pressed?: "scale" | "fill" | "none";
  disabled?: boolean;
  testID?: string;
  /** layout intent for the device layout check (layoutIntent()) */
  nativeID?: string;
  accessibilityRole?: AccessibilityRole;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  accessibilityState?: AccessibilityState;
  accessibilityActions?: AccessibilityActionInfo[];
  onAccessibilityAction?: () => void;
  style?: StyleProp<ViewStyle> | ((p: { pressed: boolean }) => StyleProp<ViewStyle>);
  children: ReactNode | ((p: { pressed: boolean }) => ReactNode);
}

export function PressableBase(p: PressableBaseProps) {
  const t = useTheme();
  const min = p.size === "none" ? 0 : p.size === "booth" ? t.touch.booth : t.touch.min;
  const mode = p.pressed ?? "scale";
  return (
    <Pressable
      testID={p.testID}
      nativeID={p.nativeID}
      accessibilityRole={p.accessibilityRole ?? "button"}
      accessibilityLabel={p.accessibilityLabel}
      accessibilityHint={p.accessibilityHint}
      accessibilityActions={p.accessibilityActions}
      onAccessibilityAction={p.onAccessibilityAction}
      accessibilityState={{ disabled: !!p.disabled, ...p.accessibilityState }}
      hitSlop={p.hitSlop}
      onPress={() => {
        // disabled stays tappable so it can explain itself (K10), but it never confirms with a haptic
        if (p.feedback && !p.disabled) haptic(p.feedback);
        p.onPress?.();
      }}
      onLongPress={p.onLongPress}
      style={({ pressed }) => [
        { minHeight: min, minWidth: min },
        typeof p.style === "function" ? p.style({ pressed }) : p.style,
        pressed && mode === "scale"
          ? { transform: [{ scale: t.motion.press.scale }], opacity: t.motion.press.opacity }
          : null,
        pressed && mode === "fill" ? { backgroundColor: t.color.surfaceSunken } : null,
        p.disabled ? { opacity: t.motion.press.opacityDisabled } : null,
      ]}
    >
      {p.children}
    </Pressable>
  );
}
