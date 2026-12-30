// @relation(US-208, scope=file)
// Conversation hint (conversation-hint.md): "Also met Jonas · 10:14 · Drives" with a text action
// "Add to Jonas's conversation". A label, not a decision (B2): never a dialog, never a default.
// Fits the toast's fixed hint row: text up to two lines on the left, the 56 dp action on the same line on the
// right (never wraps under it, so the row never grows). Slides in with motion.duration.base /
// easing.enter; no animation with reduced motion.
import { useEffect, useRef } from "react";
import { Animated, Easing, Text } from "react-native";
import { Icon } from "./Icon";
import { sizes, typeRole, useTheme } from "../theme";
import { PressableBase } from "./PressableBase";
import { useReducedMotion } from "./useReducedMotion";

export function ConversationHint({
  text,
  actionLabel,
  onAction,
  testID = "conversation-hint",
}: {
  text: string;
  actionLabel?: string;
  onAction?: () => void;
  testID?: string;
}) {
  const t = useTheme();
  const c = t.color;
  const reduced = useReducedMotion();
  const enter = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduced) {
      enter.setValue(1);
      return;
    }
    const [x1, y1, x2, y2] = t.motion.easing.enter;
    Animated.timing(enter, {
      toValue: 1,
      duration: t.motion.duration.base,
      easing: Easing.bezier(x1, y1, x2, y2),
      useNativeDriver: true,
    }).start();
  }, [enter, reduced, t.motion.duration.base, t.motion.easing.enter]);
  const translateY = enter.interpolate({ inputRange: [0, 1], outputRange: [t.space[2], 0] });
  return (
    <Animated.View
      testID={testID}
      accessibilityLiveRegion="polite"
      style={{
        opacity: enter,
        transform: [{ translateY }],
        flexDirection: "row",
        alignItems: "center",
        gap: t.space[2],
      }}
    >
      <Icon name="people-outline" size={sizes(t).icon.sm} color={c.muted} alignTo="support" />
      <Text numberOfLines={2} style={{ ...typeRole(t, "support"), color: c.muted, flex: 1 }}>
        {text}
      </Text>
      {actionLabel && onAction ? (
        <PressableBase
          testID={`${testID}-action`}
          size="booth"
          accessibilityLabel={actionLabel}
          onPress={onAction}
          style={{ justifyContent: "center", flexShrink: 1, maxWidth: "55%" }}
        >
          <Text
            numberOfLines={2}
            style={{
              ...typeRole(t, "support", "semibold"),
              color: c.brandText,
              textDecorationLine: "underline",
              textAlign: "right",
            }}
          >
            {actionLabel}
          </Text>
        </PressableBase>
      ) : null}
    </Animated.View>
  );
}
