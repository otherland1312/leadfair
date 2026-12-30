// @relation(US-230-AC4, US-231-AC4, scope=file)
// Optional visitor signature on the visitor screen. Replaces the
// DS SignaturePad here because that pad (a) shows the value of its first render only, so a stored signature
// looked empty on reopen and the next stroke replaced it, (b) called a stale onChange, (c) lost a stroke the
// scroll view took over, (d) uploaded the full path on every stroke. This field: shows the stored signature,
// adds new strokes to it (never a silent replace; only "Clear / Zurücksetzen" removes it), keeps the stroke
// against the scroll view and saves on a take-over too, debounces the save, flushes on unmount. The label sits
// above the pad in visitor text (no caption size of its own).
import { useEffect, useRef, useState } from "react";
import { PanResponder, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { visitorText } from "../components/VisitorFrame";
import { PressableBase } from "../components/PressableBase";
import { sizes, typeRole, useTheme } from "../theme";
import { appendPoint } from "./signature.ts";

const SAVE_DEBOUNCE_MS = 500;

export function SignatureField(p: {
  value: string;
  onChange: (path: string) => void;
  label: string;
  clearLabel: string;
}) {
  const t = useTheme();
  const c = t.color;
  const [path, setPath] = useState(p.value);
  const ref = useRef(p.value);
  const drawing = useRef(false);
  const saved = useRef(p.value);
  const onChange = useRef(p.onChange);
  onChange.current = p.onChange;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // the stored value arrives after the first render (live query) or changes elsewhere: show it unless a stroke is open
  useEffect(() => {
    if (!drawing.current && timer.current === null && p.value !== ref.current) {
      ref.current = p.value;
      saved.current = p.value;
      setPath(p.value);
    }
  }, [p.value]);

  const flush = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (ref.current !== saved.current) {
      saved.current = ref.current;
      onChange.current(ref.current);
    }
  };
  const scheduleSave = () => {
    drawing.current = false;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, SAVE_DEBOUNCE_MS);
  };
  useEffect(() => () => flush(), []);

  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      // the visitor frame's scroll view must not take a stroke over (it would be drawn but not saved)
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => {
        drawing.current = true;
        const v = appendPoint(ref.current, "M", e.nativeEvent.locationX, e.nativeEvent.locationY);
        if (v !== null) setPath((ref.current = v));
      },
      onPanResponderMove: (e) => {
        const v = appendPoint(ref.current, "L", e.nativeEvent.locationX, e.nativeEvent.locationY);
        if (v !== null) setPath((ref.current = v));
      },
      onPanResponderRelease: scheduleSave,
      onPanResponderTerminate: scheduleSave,
    }),
  ).current;

  return (
    <View style={{ gap: t.space[2] }}>
      <Text style={visitorText(t)}>{p.label}</Text>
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
            justifyContent: "flex-end",
            borderTopWidth: t.borderWidth.hairline,
            borderTopColor: c.border,
          }}
        >
          <PressableBase
            testID="signature-clear"
            size="booth"
            accessibilityLabel={p.clearLabel}
            onPress={() => {
              if (timer.current) clearTimeout(timer.current);
              timer.current = null;
              ref.current = "";
              setPath("");
              saved.current = "";
              onChange.current("");
            }}
            style={{ justifyContent: "center", paddingHorizontal: t.space[4] }}
          >
            <Text style={{ ...typeRole(t, "support", "semibold"), color: c.brandText }}>{p.clearLabel}</Text>
          </PressableBase>
        </View>
      </View>
    </View>
  );
}
