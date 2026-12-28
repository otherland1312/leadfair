// OS "reduce motion" setting: animations collapse to their end state (XG-AX).
import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

export function useReducedMotion(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    AccessibilityInfo.isReduceMotionEnabled?.()
      .then((v) => live && setOn(v))
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.("reduceMotionChanged", setOn);
    return () => {
      live = false;
      sub?.remove?.();
    };
  }, []);
  return on;
}
