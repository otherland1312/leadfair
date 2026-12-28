// Scan button (scan-button.md): hero size, white ring on the camera surface, brand core; the core
// flashes `accent` with a check after a capture. Disabled explains itself on tap.
import { useEffect, useState } from "react";
import { View } from "react-native";
import { Icon } from "./Icon";
import { sizes, useTheme } from "../theme";
import { PressableBase } from "./PressableBase";
import { layoutIntent } from "./layoutIntent";

export function ScanButton(p: {
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  flashKey: number;
  label: string;
}) {
  const t = useTheme();
  const c = t.color;
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    if (!p.flashKey) return;
    setFlash(true);
    const h = setTimeout(() => setFlash(false), t.motion.duration.slow);
    return () => clearTimeout(h);
  }, [p.flashKey, t.motion.duration.slow]);
  const ring = p.disabled ? c.borderStrong : p.busy ? c.accent : c.onCamera;
  const core = p.disabled ? c.surfaceSunken : flash ? c.accent : c.brand;
  const d = t.touch.hero;
  return (
    <PressableBase
      testID="scan-button"
      nativeID={layoutIntent("center-screen", "center")}
      size="none"
      pressed="none"
      accessibilityLabel={p.label}
      accessibilityState={{ disabled: !!p.disabled, busy: !!p.busy }}
      onPress={p.onPress}
    >
      {({ pressed }) => (
        <View
          style={{
            width: d,
            height: d,
            borderRadius: d / 2,
            borderWidth: sizes(t).scanRing,
            borderColor: ring,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <View
            style={{
              width: d - t.space[4] - t.space[1] / 2,
              height: d - t.space[4] - t.space[1] / 2,
              borderRadius: d,
              backgroundColor: core,
              alignItems: "center",
              justifyContent: "center",
              transform: [{ scale: pressed ? t.motion.press.scaleHero : 1 }],
            }}
          >
            <Icon
              name={flash ? "checkmark" : p.disabled ? "close" : "scan-outline"}
              size={sizes(t).icon.lg}
              color={flash ? c.onAccent : p.disabled ? c.muted : c.onBrand}
            />
          </View>
        </View>
      )}
    </PressableBase>
  );
}
