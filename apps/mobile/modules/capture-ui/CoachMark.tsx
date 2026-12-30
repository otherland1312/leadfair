// @relation(US-133, scope=file)
// First-run hint: one coach mark on the camera for <= 3 s, never again on this install.
// The "seen" marker is a file in the app's document directory, so it survives sign-out and event
// changes (the encrypted local DB is cleared on sign-out). The flag is read through the session's
// `takeFirstLaunch("coachmark")` (the same marker file).
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { font, useTheme } from "../../src/theme";
import { takeFirstLaunch } from "../../src/session/first-launch";
import { timing } from "./timing";

export function useCoachMark(enabled: boolean): boolean {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!enabled || !takeFirstLaunch("coachmark")) return;
    setShow(true);
    const h = setTimeout(() => setShow(false), timing["coach-mark"]);
    return () => clearTimeout(h);
  }, [enabled]);
  return show;
}

export function CoachMark({ text }: { text: string }) {
  const t = useTheme();
  return (
    <View
      testID="coach-mark"
      accessibilityLiveRegion="polite"
      style={{
        alignSelf: "center",
        maxWidth: t.touch.hero * 4,
        backgroundColor: t.color.surface,
        borderRadius: t.radius.md,
        paddingVertical: t.space[3],
        paddingHorizontal: t.space[4],
        ...t.elevation[3].native,
      }}
    >
      <Text style={{ ...font(t, "md", "semibold"), color: t.color.text, textAlign: "center" }}>{text}</Text>
    </View>
  );
}
