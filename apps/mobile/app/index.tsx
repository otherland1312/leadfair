// @relation(US-214, scope=file)
// Entry: sign-in -> event selection -> capture. With an active event the app opens on the camera
// ; the lead list is one tap away (Done / close).
import { View } from "react-native";
import { Redirect } from "expo-router";
import { useSession } from "../src/session";
import { useTheme } from "../src/theme";

export default function Index() {
  const s = useSession();
  const t = useTheme();
  if (s.status === "loading") {
    return (
      // the local database opens in milliseconds: a calm empty screen, no spinner flash (XG-SM-4)
      <View style={{ flex: 1, backgroundColor: t.color.bg }} />
    );
  }
  if (s.status === "signedOut") return <Redirect href="/login" />;
  if (!s.eventId) return <Redirect href="/events" />;
  return <Redirect href="/scan" />;
}
