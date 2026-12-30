// @relation(US-249-AC1, scope=file)
// expo-notifications, loaded lazily (an installed build without the native module keeps working without push),
// plus the remote-push registration: the native FCM / APNs token for this device session, sent to
// POST /api/push/token. Never asks for the permission (only Settings asks); without it nothing registers.
import { Platform } from "react-native";
import Constants from "expo-constants";
import { PUSH_CHANNELS, tokenBody } from "./model";

export type N = typeof import("expo-notifications");
let mod: Promise<N | null> | null = null;
export const loadNotifications = () => (mod ??= import("expo-notifications").then((m) => m as N).catch(() => null));

export type RegisterOutcome = "registered" | "no_permission" | "unavailable" | "failed";

export async function registerPushToken(
  api: { post<T>(path: string, body?: unknown): Promise<T> },
  deviceId: string,
  language: "de" | "en",
): Promise<RegisterOutcome> {
  const n = await loadNotifications();
  if (!n || (Platform.OS !== "android" && Platform.OS !== "ios")) return "unavailable";
  try {
    if (!(await n.getPermissionsAsync()).granted) return "no_permission";
    // Android without a Firebase configuration (google-services.json) has no FCM token: no push, live sync stays
    const t = await n.getDevicePushTokenAsync();
    const body = tokenBody(
      { type: t.type, data: t.data },
      { deviceId, appVersion: Constants.expoConfig?.version, language },
    );
    if (!body) return "unavailable";
    await api.post("/api/push/token", body);
    return "registered";
  } catch {
    return "failed";
  }
}

/**
 * Action categories (iOS and, since the push is a data message built by expo-notifications on the phone, Android
 * too): help -> "On my way"; key account -> "Call", "I'm coming". Registered natively, so they work
 * when the app was swiped away.
 */
export async function setPushCategories(
  tr: (k: "push.action.onmyway" | "push.action.coming" | "push.action.call") => string,
) {
  const n = await loadNotifications();
  if (!n) return;
  await n
    .setNotificationCategoryAsync("help", [
      { identifier: "onmyway", buttonTitle: tr("push.action.onmyway"), options: { opensAppToForeground: true } },
    ])
    .catch(() => {});
  await n
    .setNotificationCategoryAsync("key_account", [
      { identifier: "call", buttonTitle: tr("push.action.call"), options: { opensAppToForeground: true } },
      { identifier: "coming", buttonTitle: tr("push.action.coming"), options: { opensAppToForeground: true } },
    ])
    .catch(() => {});
}

/** one Android notification channel per kind (the push names it in data.channelId). */
export async function setPushChannels(
  tr: (
    k: "push.channel.help" | "push.channel.key_account" | "push.channel.handover" | "push.channel.mention",
  ) => string,
) {
  const n = await loadNotifications();
  if (!n || Platform.OS !== "android") return;
  const imp = (x: number) =>
    x >= 5 ? n.AndroidImportance.MAX : x >= 4 ? n.AndroidImportance.HIGH : n.AndroidImportance.DEFAULT;
  for (const c of PUSH_CHANNELS) {
    await n
      .setNotificationChannelAsync(c.id, {
        name: tr(`push.channel.${c.id}`),
        importance: imp(c.importance),
        showBadge: false,
      })
      .catch(() => {});
  }
}
