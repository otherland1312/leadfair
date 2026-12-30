// @relation(US-303-AC2, scope=file)
// OS notification: one local notification for today's
// reminder time while conversations still miss answers; replaced when the time or the open work changes,
// cancelled when nothing is open or the reminder is off. The in-app toast (ReminderHost) stays the reminder
// while the app is open. expo-notifications is loaded lazily: an installed build without the native module
// (an APK older than this change) keeps the in-app reminder only and never crashes.
import { osReminderAt } from "./schedule.ts";

type N = typeof import("expo-notifications");
let mod: Promise<N | null> | null = null;
const load = () => (mod ??= import("expo-notifications").then((m) => m as N).catch(() => null));
/** tests: a stand-in for expo-notifications */
export function __setNotificationsModule(m: Partial<N> | null) {
  mod = Promise.resolve(m as N | null);
}
const ID = "leadfair-reminder";

export interface ReminderText {
  title: string;
  body: string;
}

/**
 * The permission is asked ONLY here, when the user picks a reminder time in Settings (the
 * screen says why first), never from a capture screen or a background sync; a denial is respected (the OS answers
 * canAskAgain = false and nothing asks again).
 */
export async function askReminderPermission(): Promise<boolean> {
  const n = await load();
  if (!n) return false;
  try {
    let perm = await n.getPermissionsAsync();
    if (!perm.granted && perm.canAskAgain) perm = await n.requestPermissionsAsync();
    return perm.granted;
  } catch {
    return false;
  }
}

/** D30: whether OS notifications are allowed (never asks; Settings shows "Allow" otherwise). */
export async function notificationsGranted(): Promise<boolean> {
  const n = await load();
  if (!n) return false;
  try {
    return (await n.getPermissionsAsync()).granted;
  } catch {
    return false;
  }
}

/** Schedule (or cancel) today's OS reminder. Never asks for the permission: without it the in-app reminder stays. */
export async function syncOsReminder(
  now: number,
  time: string | null,
  open: number,
  lastFired: string | null,
  text: ReminderText,
): Promise<"scheduled" | "cancelled" | "unavailable"> {
  const n = await load();
  if (!n) return "unavailable";
  try {
    await n.cancelScheduledNotificationAsync(ID).catch(() => {});
    const at = osReminderAt(now, time, open, { lastFired });
    if (at === null) return "cancelled";
    const perm = await n.getPermissionsAsync();
    if (!perm.granted) return "unavailable";
    await n.scheduleNotificationAsync({
      identifier: ID,
      content: { title: text.title, body: text.body, data: { url: "/(tabs)" } },
      trigger: { type: n.SchedulableTriggerInputTypes.DATE, date: new Date(at) },
    });
    return "scheduled";
  } catch {
    return "unavailable";
  }
}
