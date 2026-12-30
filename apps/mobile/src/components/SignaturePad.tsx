// @relation(REQ-F-100, scope=file)
// Visitor signature (flow b): drawn with a finger, stored as SVG path data on the
// consent record (small, vector, renders anywhere). "Clear" in the corner.
import { useRef, useState } from "react";
import { PanResponder, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { typeRole, sizes, useTheme } from "../theme";
import { PressableBase } from "./PressableBase";

export function SignaturePad(p: {
  value: string;
  onChange: (path: string) => void;
  label: string;
  clearLabel: string;
}) {
  const t = useTheme();
  const c = t.color;
  const [path, setPath] = useState(p.value);
  const ref = useRef(p.value);
  // the consent signature is capped (domain: 60 000 chars); further strokes are ignored
  const MAX = 50_000;
  const set = (v: string) => {
    if (v.length > MAX) return;
    ref.current = v;
    setPath(v);
  };
  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (e) =>
        set(`${ref.current} M${e.nativeEvent.locationX.toFixed(1)} ${e.nativeEvent.locationY.toFixed(1)}`.trim()),
      onPanResponderMove: (e) =>
        set(`${ref.current} L${e.nativeEvent.locationX.toFixed(1)} ${e.nativeEvent.locationY.toFixed(1)}`),
      onPanResponderRelease: () => p.onChange(ref.current),
    }),
  ).current;
  return (
    <View
      style={{
        borderWidth: t.borderWidth.control,
        borderStyle: "dashed",
        borderColor: c.borderStrong,
        borderRadius: t.radius.md,
        backgroundColor: c.surface,
      }}
    >
      <View
        testID="signature-pad"
        accessibilityLabel={p.label}
        style={{ height: sizes(t).signatureHeight }}
        {...responder.panHandlers}
      >
        <Svg width="100%" height="100%">
          <Path
            d={path || "M0 0"}
            stroke={c.text}
            strokeWidth={t.borderWidth.focus}
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </Svg>
      </View>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: t.space[3],
          borderTopWidth: t.borderWidth.hairline,
          borderTopColor: c.border,
        }}
      >
        <Text style={{ ...typeRole(t, "caption"), color: c.muted }}>{p.label}</Text>
        <PressableBase
          testID="signature-clear"
          size="min"
          accessibilityLabel={p.clearLabel}
          onPress={() => {
            set("");
            p.onChange("");
          }}
          style={{ justifyContent: "center", paddingHorizontal: t.space[2] }}
        >
          <Text style={{ ...typeRole(t, "support", "semibold"), color: c.brandText }}>{p.clearLabel}</Text>
        </PressableBase>
      </View>
    </View>
  );
}
