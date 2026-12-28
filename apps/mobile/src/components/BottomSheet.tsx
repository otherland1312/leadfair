// Bottom sheet (bottom-sheet.md): scrim + sheet from the bottom, grab handle, title, content, at most
// `layout.sheet-max` of the screen. Tap on the scrim, the close button, the system back or a drag down closes it.
// ConfirmSheet states the scope in a sentence; the destructive choice is the secondary style, never the primary (O6).
// Motion (XG-SM-1; it felt "a bit clunky" on a phone): the Modal itself does not animate; the scrim fades on its own and the
// sheet rides a native-driver spring from motion.sheet; a drag follows the finger and a fling dismisses with its
// velocity. Reduce motion: end states at once.
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Animated,
  Easing,
  Modal,
  PanResponder,
  Pressable,
  Text,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { typeRole, sizes, useTheme } from "../theme";
import { useI18n } from "../i18n";
import { Button } from "./Button";
import { PressableBase } from "./PressableBase";
import { useReducedMotion } from "./useReducedMotion";
import { dragOffset, sheetRelease, sheetSpring } from "./model/sheet";
import { Icon } from "./Icon";

/**
 * The animated frame every sheet uses (BottomSheet, StackSheet): mounts a non-animated Modal, fades the scrim,
 * springs the sheet in and out, and handles drag-to-dismiss. `children` is the sheet body; `style` its surface.
 */
export function SheetFrame(p: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  testID?: string;
  scrimTestID?: string;
  scrimLabel: string;
  style?: StyleProp<ViewStyle>;
}) {
  const t = useTheme();
  const reduced = useReducedMotion();
  const { height } = useWindowDimensions();
  const [mounted, setMounted] = useState(p.open);
  const y = useRef(new Animated.Value(height)).current; // translateY of the sheet; rest = 0
  const fade = useRef(new Animated.Value(0)).current; // scrim opacity
  const sheetH = useRef(height);
  const fling = useRef(0); // release velocity of a dismissing drag, used by the exit spring
  const onClose = useRef(p.onClose);
  onClose.current = p.onClose;
  const m = t.motion.sheet;
  const fadeTo = (v: number, easing: readonly number[]) =>
    Animated.timing(fade, {
      toValue: v,
      duration: t.motion.duration.base,
      easing: Easing.bezier(easing[0]!, easing[1]!, easing[2]!, easing[3]!),
      useNativeDriver: true,
    });

  useEffect(() => {
    if (p.open) setMounted(true);
  }, [p.open]);

  useEffect(() => {
    if (!mounted) return;
    if (p.open) {
      if (reduced) {
        y.setValue(0);
        fade.setValue(1);
        return;
      }
      const a = Animated.parallel([Animated.spring(y, sheetSpring(m, 0)), fadeTo(1, t.motion.easing.enter)]);
      a.start();
      return () => a.stop();
    }
    const off = sheetH.current + t.space[8];
    if (reduced) {
      y.setValue(off);
      fade.setValue(0);
      setMounted(false);
      return;
    }
    const a = Animated.parallel([
      Animated.spring(y, sheetSpring(m, off, fling.current, true)),
      fadeTo(0, t.motion.easing.exit),
    ]);
    fling.current = 0;
    a.start(({ finished }) => finished && setMounted(false));
    return () => a.stop();
    // animations restart only when open, mounted or reduced motion change (not on every render)
  }, [p.open, mounted, reduced]);

  const pan = useRef(
    PanResponder.create({
      // only a clear downward drag takes over (taps and horizontal swipes stay with the content)
      onMoveShouldSetPanResponder: (_, g) => g.dy > t.space[2] && Math.abs(g.dy) > Math.abs(g.dx),
      onPanResponderMove: (_, g) => y.setValue(dragOffset(g.dy)),
      onPanResponderRelease: (_, g) => {
        if (sheetRelease(g.dy, g.vy, sheetH.current, m) === "dismiss") {
          fling.current = Math.max(0, g.vy) * 1000; // Animated.spring velocity is in units per second
          onClose.current();
        } else Animated.spring(y, sheetSpring(m, 0, g.vy * 1000)).start();
      },
      onPanResponderTerminate: () => Animated.spring(y, sheetSpring(m, 0)).start(),
    }),
  ).current;

  return (
    <Modal visible={mounted} transparent animationType="none" onRequestClose={p.onClose} statusBarTranslucent>
      <View style={{ flex: 1, justifyContent: "flex-end" }}>
        <Animated.View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, opacity: fade }}>
          {/* ds-lint-allow raw-pressable: the scrim is a full-screen close target without a pressed style */}
          <Pressable
            testID={p.scrimTestID}
            accessibilityRole="button"
            accessibilityLabel={p.scrimLabel}
            onPress={p.onClose}
            style={{ flex: 1, backgroundColor: t.color.scrim }}
          />
        </Animated.View>
        <Animated.View
          testID={p.testID}
          {...pan.panHandlers}
          onLayout={(e) => (sheetH.current = e.nativeEvent.layout.height)}
          style={[
            { maxHeight: height * t.layout.sheetMax, zIndex: t.z.sheet, transform: [{ translateY: y }] },
            p.style,
          ]}
        >
          {p.children}
        </Animated.View>
      </View>
    </Modal>
  );
}

export function BottomSheet({
  open,
  onClose,
  title,
  children,
  testID,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  children: ReactNode;
  testID?: string;
}) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const c = t.color;
  const s = sizes(t);
  return (
    <SheetFrame
      open={open}
      onClose={onClose}
      scrimLabel={tr("ds.close")}
      style={{
        backgroundColor: c.surface,
        borderTopLeftRadius: t.radius.xl,
        borderTopRightRadius: t.radius.xl,
        ...t.elevation[3].native,
      }}
    >
      <SafeAreaView edges={["bottom"]} testID={testID} style={{ flexShrink: 1 }}>
        <View style={{ alignItems: "center", paddingTop: t.space[2] }}>
          <View
            accessibilityElementsHidden
            style={{
              width: s.sheetHandle.width,
              height: s.sheetHandle.height,
              borderRadius: t.radius.pill,
              backgroundColor: c.borderStrong,
            }}
          />
        </View>
        {/* drag down anywhere on the sheet closes it; a visible 56 dp close stays for one-tap and screen readers */}
        <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: t.space[4] }}>
          <Text accessibilityRole="header" style={{ ...typeRole(t, "title", "bold"), color: c.text, flex: 1 }}>
            {title ?? ""}
          </Text>
          <PressableBase
            testID={testID ? `${testID}-close` : "sheet-close"}
            size="booth"
            accessibilityLabel={tr("ds.close")}
            onPress={onClose}
            style={{ alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="close" size={s.icon.lg} color={c.text} />
          </PressableBase>
        </View>
        <View style={{ padding: t.space[4], gap: t.space[3] }}>{children}</View>
      </SafeAreaView>
    </SheetFrame>
  );
}

export function ConfirmSheet(p: {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  destructive?: boolean;
  testID?: string;
}) {
  const t = useTheme();
  return (
    <BottomSheet open={p.open} onClose={p.onCancel} title={p.title} testID={p.testID}>
      <Text style={{ ...typeRole(t, "body"), color: t.color.text }}>{p.body}</Text>
      <View style={{ flexDirection: "row", gap: t.space[3] }}>
        <Button
          testID={p.testID ? `${p.testID}-cancel` : undefined}
          label={p.cancelLabel}
          onPress={p.onCancel}
          variant={p.destructive ? "primary" : "secondary"}
          flex={1}
        />
        <Button
          testID={p.testID ? `${p.testID}-confirm` : undefined}
          label={p.confirmLabel}
          onPress={p.onConfirm}
          variant={p.destructive ? "danger-secondary" : "primary"}
          flex={1}
        />
      </View>
    </BottomSheet>
  );
}
