// Root: theme (design tokens), language, session (encrypted local store + sync), router.
import { View } from "react-native";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { PowerSyncContext } from "@powersync/react-native";
import { ThemeProvider, statusBarStyle, useTheme } from "../src/theme";
import { I18nProvider } from "../src/i18n";
import { SessionProvider, useSession } from "../src/session";
import { CameraFirst } from "../modules/capture-ui/CameraFirst";
import { ReminderHost } from "../src/reminders/ReminderHost";
import { CustomerBrandProvider } from "../src/branding/CustomerBrand";
import { HandoverHost } from "../src/conversation/HandoverHost";
import { CallNoteHost } from "../src/conversation/Contact";

function Gate() {
  const s = useSession();
  const t = useTheme();
  if (!s.db) {
    return (
      // the local database opens in milliseconds: a calm empty screen, no spinner flash (XG-SM-4)
      <View style={{ flex: 1, backgroundColor: t.color.bg }} />
    );
  }
  // @relation(US-124, US-303-AC2, US-248, scope=range_start)
  return (
    <PowerSyncContext.Provider value={s.db}>
      {/* the customer's logo and accent colour (per theme, where it passes) below this point */}
      <CustomerBrandProvider>
        {/* icons follow the chosen theme, not the OS: a forced dark theme on a light phone keeps light icons */}
        <StatusBar style={statusBarStyle(t)} />
        <CameraFirst />
        <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: t.color.bg } }}>
          <Stack.Screen name="scan" options={{ presentation: "fullScreenModal", animation: "fade" }} />
        </Stack>
        {/* reminders over every screen, incl. the camera */}
        <ReminderHost />
        {/* D30: hand-overs to me: local notification + "Handed to you" (live sync, no remote push) */}
        {s.status === "ready" ? <HandoverHost /> : null}
        {/* back from a call started on a conversation -> the call note */}
        {s.status === "ready" ? <CallNoteHost /> : null}
      </CustomerBrandProvider>
    </PowerSyncContext.Provider>
  );
  // @relation(US-124, US-303-AC2, US-248, scope=range_end)
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <ThemeProvider>
          <I18nProvider>
            <SessionProvider>
              <Gate />
            </SessionProvider>
          </I18nProvider>
        </ThemeProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
