// @relation(US-303-AC2, US-214, scope=file)
// Reminders reachable on every screen: mounted once at the root, so the 13:00
// and the morning reminder show over the camera (where the app opens), a lead or the list. A reminder
// counts as shown only here, where it is visible. "Open" goes to the Leads list and opens Unfinished.
// Also drops the in-memory card thumbnails on sign-out / wipe. The OS notification for today's time
// is kept in step with the open work here too (notifications.ts).
import { useEffect, useState } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Toast, type ToastModel } from "../components/Toast";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import { useTheme } from "../theme";
import { remindable } from "./day";
import { clearThumbs, requestUnfinished, useBoothDay, useReminders, useReminderTime } from "./hooks";
import { syncOsReminder } from "./notifications";

function Reminders({ eventId }: { eventId: string }) {
  const { t: tr } = useI18n();
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const { items, loaded } = useBoothDay(eventId);
  const open = remindable(items);
  const { due, seen } = useReminders(open, loaded);
  const [time, , timeLoaded] = useReminderTime();
  const [toast, setToast] = useState<ToastModel | null>(null);
  useEffect(() => {
    if (!loaded || !timeLoaded) return;
    void syncOsReminder(Date.now(), time, open, null, {
      title: tr("list.reminder", { n: open }),
      body: tr("list.reminder.open"),
    });
  }, [loaded, timeLoaded, time, open, tr]);
  useEffect(() => {
    if (!due) return;
    setToast({
      id: "reminder",
      kind: "info",
      title: tr("list.reminder", { n: open }),
      action: {
        label: tr("list.reminder.open"),
        onPress: () => {
          setToast(null);
          requestUnfinished();
          router.navigate("/(tabs)");
        },
      },
    });
    seen();
  }, [due, seen, open, tr]);
  if (!toast) return null;
  return (
    <View
      testID="reminder-host"
      pointerEvents="box-none"
      style={{
        position: "absolute",
        top: insets.top + t.space[2],
        left: t.rhythm.insetScreen,
        right: t.rhythm.insetScreen,
        zIndex: t.z.toast,
      }}
    >
      <Toast toast={toast} onDone={() => setToast(null)} />
    </View>
  );
}

export function ReminderHost() {
  const s = useSession();
  useEffect(() => {
    if (s.status === "signedOut") clearThumbs();
  }, [s.status]);
  if (s.status !== "ready" || !s.eventId) return null;
  return <Reminders eventId={s.eventId} />;
}
