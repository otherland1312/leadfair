// Feedback vocabulary (docs/design/README.md): the haptic per event comes from tokens.feedback,
// so the feel is controlled from the same token file as the look.
import * as Haptics from "expo-haptics";
import { tokens } from "@leadfair/design-tokens";
import type { Haptic } from "@leadfair/capture-core";

/** Event names from tokens.feedback (camelCase, e.g. "rating", "noteSent", "undo"). */
export type HapticKind = Haptic | Exclude<keyof typeof tokens.feedback, "soundCapture">;

export function haptic(kind: HapticKind): void {
  const v: string = tokens.feedback[kind];
  const run = (): Promise<void> => {
    switch (v) {
      case "impact-light":
        return Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      case "impact-medium":
        return Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      case "impact-heavy":
        return Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
      case "notification-success":
        return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      case "notification-warning":
        return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      case "notification-error":
        return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      case "selection":
        return Haptics.selectionAsync();
      default:
        return Promise.resolve();
    }
  };
  run().catch(() => {});
}
