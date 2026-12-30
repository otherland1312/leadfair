// @relation(US-242-AC1, scope=file)
// Sign-out guard (XG-TR-1): one plain warning when this person still has unsent leads, with
// "Send now" (progress in place) and "Sign out anyway (they stay on this phone and upload as yours)".
// Settings wires it with one call in settings.tsx:
//   const signOut = useSignOutGuard();  onPress={async () => { if (await signOut()) router.replace("/login"); }}
// The sheet itself is mounted once by SessionProvider, so every caller gets the same behaviour. Also here: the
// session notices (lost phone, access ended), shown once over any screen.
import { useEffect } from "react";
import { Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { BottomSheet } from "../components/BottomSheet";
import { Button } from "../components/Button";
import { PressableBase } from "../components/PressableBase";
import { useI18n } from "../i18n";
import { typeRole, useTheme } from "../theme";
import { haptic } from "../haptics";
import { useSession } from "../session";

/** Guarded sign-out: resolves true when signed out, false when the person cancelled. */
export function useSignOutGuard(): () => Promise<boolean> {
  const s = useSession();
  return () => s.signOut({ mode: "ask" });
}

export function SignOutGuardSheet() {
  const s = useSession();
  const g = s.guard;
  const t = useTheme();
  const { t: tr } = useI18n();
  return (
    <BottomSheet
      open={g.open}
      onClose={g.cancel}
      title={tr("signout.pending", { n: g.pending })}
      testID="signout-guard"
    >
      {s.label ? (
        <Text testID="signout-who" style={{ ...typeRole(t, "support", "semibold"), color: t.color.muted }}>
          {tr("signin.signedInAs", { name: s.label })}
        </Text>
      ) : null}
      <Text style={{ ...typeRole(t, "body"), color: t.color.text }}>{tr("signout.body")}</Text>
      {g.error ? (
        <Text
          testID="signout-error"
          accessibilityLiveRegion="polite"
          style={{ ...typeRole(t, "body", "semibold"), color: t.color.danger }}
        >
          {tr("signout.offline")}
        </Text>
      ) : null}
      {g.sending ? (
        <Text accessibilityLiveRegion="polite" style={{ ...typeRole(t, "support"), color: t.color.muted }}>
          {tr("signout.sending")}
        </Text>
      ) : null}
      <Button testID="signout-send" label={tr("signout.send")} onPress={() => void g.sendNow()} loading={g.sending} />
      <Button
        testID="signout-anyway"
        variant="danger-secondary"
        label={tr("signout.anyway")}
        onPress={() => void g.signOutAnyway()}
        disabled={g.sending}
      />
    </BottomSheet>
  );
}

/** One-time notices of the session (lost phone, access ended, signed out elsewhere) over any screen. */
export function SessionNotice() {
  const s = useSession();
  const t = useTheme();
  const { t: tr } = useI18n();
  const n = s.notice;
  useEffect(() => {
    // "Signed out — sign in again" stays on the sign-in screen until the next sign-in
    if (!n || n.kind === "sessionEnded") return;
    if (n.kind === "lostPhone") haptic("select");
    const h = setTimeout(s.dismissNotice, 12_000);
    return () => clearTimeout(h);
  }, [n, s.dismissNotice]);
  if (!n || (n.kind !== "lostPhone" && s.status !== "ready")) return null;
  const text =
    n.kind === "lostPhone"
      ? tr("signin.lostPhone", { n: n.pending })
      : n.kind === "pending"
        ? tr("signin.pendingNotice")
        : n.kind === "accessEnded"
          ? tr(n.reason === "no_workspace" ? "access.noWorkspace" : "access.ended")
          : tr("access.again");
  return (
    <SafeAreaView
      edges={["top"]}
      pointerEvents="box-none"
      style={{ position: "absolute", top: 0, left: 0, right: 0, zIndex: t.z.sheet }}
    >
      <PressableBase
        testID="session-notice"
        size="min"
        accessibilityLabel={text}
        onPress={s.dismissNotice}
        style={{
          margin: t.space[3],
          padding: t.space[4],
          borderRadius: t.radius.md,
          backgroundColor: t.color.surface,
          borderWidth: t.borderWidth.control,
          borderColor: t.color.borderStrong,
          ...t.elevation[3].native,
        }}
      >
        <View accessibilityLiveRegion="polite">
          <Text style={{ ...typeRole(t, "body", "semibold"), color: t.color.text }}>{text}</Text>
        </View>
      </PressableBase>
    </SafeAreaView>
  );
}

/** "Signed in as …" for Settings (mounted next to Sign out) */
export function SignedInAs() {
  const s = useSession();
  const t = useTheme();
  const { t: tr } = useI18n();
  if (s.status !== "ready" || !s.label) return null;
  return (
    <Text testID="signed-in-as" style={{ ...typeRole(t, "body", "semibold"), color: t.color.text }}>
      {tr("signin.signedInAs", { name: s.label })}
    </Text>
  );
}
