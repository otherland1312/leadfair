// @relation(US-122, scope=file)
// Sign-in (XG-CL-1): no password, server address or key in the production build. The invite link,
// the join QR (+ name) or an e-mail link opens this screen with its token (leadfair://login?invite=… / ?join=… /
// ?link=…) and signs in by itself; progress replaces itself in place; every failure names its reason within 10 s.
// Developer fields (dev login, device key, server) exist only in dev / fixture builds (EXPO_PUBLIC_DEV_SIGNIN,
// EXPO_PUBLIC_EN1, __DEV__); in a dev build without the flag, 7 taps on the version line show them.
import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { Screen } from "../src/components/Screen";
import { TextField } from "../src/components/TextField";
import { Button } from "../src/components/Button";
import { PressableBase } from "../src/components/PressableBase";
import { SignInError, useSession, type Preview, type SignInReason } from "../src/session";
import { useI18n } from "../src/i18n";
import { haptic } from "../src/haptics";
import { typeRole, useTheme } from "../src/theme";
import { APP_VERSION } from "../src/build-env";

const DEV_BUILD =
  (typeof __DEV__ !== "undefined" && __DEV__) ||
  process.env.EXPO_PUBLIC_EN1 === "1" ||
  process.env.EXPO_PUBLIC_DEV_SIGNIN === "1";
const DEV_OPEN = process.env.EXPO_PUBLIC_EN1 === "1" || process.env.EXPO_PUBLIC_DEV_SIGNIN === "1";

type Phase =
  | { kind: "idle" }
  | { kind: "busy"; event: string | null }
  | { kind: "confirm"; preview: Preview | null }
  | { kind: "choose"; workspaces: { tenantId: string; name: string | null }[] }
  | { kind: "error"; reason: SignInReason; inviter?: string }
  | { kind: "sent" }
  | { kind: "linkFailed" };

export default function Login() {
  const s = useSession();
  const { t: tr, lang } = useI18n();
  const t = useTheme();
  const params = useLocalSearchParams<{ invite?: string; join?: string; link?: string }>();
  const token = { invite: str(params.invite), join: str(params.join), link: str(params.link) };
  const hasToken = !!(token.invite || token.join || token.link);
  // M-4: a link never signs in by itself: it shows who and where first, one tap confirms
  const [phase, setPhase] = useState<Phase>(hasToken ? { kind: "confirm", preview: null } : { kind: "idle" });
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [taps, setTaps] = useState(0);
  const started = useRef<string | null>(null);
  const [look, setLook] = useState(0);

  const run = useCallback(
    async (tenantId?: string) => {
      setPhase({ kind: "busy", event: phase.kind === "confirm" ? (phase.preview?.event ?? null) : null });
      try {
        // @relation(US-242, scope=range_start)
        // a token on a phone someone is signed in on: the shift-change guard first
        if (s.status === "ready" && !(await s.signOut({ mode: "ask" }))) {
          router.replace("/");
          return;
        }
        // @relation(US-242, scope=range_end)
        await s.redeem({ ...token, ...(token.join ? { name } : {}), ...(tenantId ? { tenantId } : {}) });
        haptic("success");
        router.replace("/");
      } catch (e) {
        const err = e instanceof SignInError ? e : new SignInError("failed", String(e));
        if (err.reason === "chooseWorkspace" && err.workspaces?.length)
          setPhase({ kind: "choose", workspaces: err.workspaces });
        else setPhase({ kind: "error", reason: err.reason, ...(err.inviter ? { inviter: err.inviter } : {}) });
      }
      // token values are read once per link; name only for the join step
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [s.status, s.signOut, s.redeem, token.invite, token.join, token.link, name, phase],
  );

  // a deep link: look up what it would do (account, workspace, event), once per token; nothing happens yet
  useEffect(() => {
    const key = token.invite ?? token.join ?? token.link ?? null;
    if (!key || started.current === key || !s.db) return;
    started.current = key;
    s.preview(key).then(
      (p) => setPhase(p.expired ? { kind: "error", reason: "expired" } : { kind: "confirm", preview: p }),
      (e) => setPhase({ kind: "error", reason: e instanceof SignInError ? e.reason : "failed" }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token.invite, token.join, token.link, s.db, look]);
  // "Try again" after a failure: look the link up again and confirm again (never a silent sign-in)
  const retry = () => {
    started.current = null;
    setPhase({ kind: "confirm", preview: null });
    setLook((n) => n + 1);
  };

  // signed in already and no token (e.g. a sign-out that was cancelled): back to the app
  useEffect(() => {
    if (s.status === "ready" && !hasToken && phase.kind === "idle") router.replace("/");
  }, [s.status, hasToken, phase.kind]);

  const sendLink = async () => {
    setPhase({ kind: "busy", event: null });
    // never "sent" without the server's answer
    const out = await s.requestLink(email, lang).catch(() => "noConnection" as const);
    setPhase(
      out === "sent" ? { kind: "sent" } : out === "busy" ? { kind: "error", reason: "busy" } : { kind: "linkFailed" },
    );
  };

  const reasonText = (p: Extract<Phase, { kind: "error" }>) =>
    p.reason === "offline"
      ? tr("signin.offline")
      : p.reason === "timeout"
        ? tr("signin.timeout")
        : p.reason === "expired" || p.reason === "used"
          ? p.inviter
            ? tr("signin.expired", { inviter: p.inviter })
            : tr("signin.expiredPlain")
          : p.reason === "full"
            ? tr("signin.full")
            : p.reason === "noMembership"
              ? tr("signin.removed")
              : p.reason === "invalid"
                ? tr("signin.invalid")
                : p.reason === "busy"
                  ? tr("signin.busy")
                  : tr("signin.timeout");

  const showDev = DEV_BUILD && (DEV_OPEN || taps >= 7);
  const ended = s.notice?.kind === "sessionEnded" ? s.notice : null;
  const notice = s.wiped
    ? tr("wiped")
    : s.notice?.kind === "accessEnded"
      ? tr(s.notice.reason === "no_workspace" ? "access.noWorkspace" : "access.ended")
      : null;
  const pv = phase.kind === "confirm" ? phase.preview : null;
  const where = pv ? [pv.event, pv.workspace].filter(Boolean).join(" · ") : "";

  if (phase.kind === "busy") {
    return (
      <Screen>
        <View
          testID="signin-progress"
          accessibilityLiveRegion="polite"
          style={{ flex: 1, justifyContent: "center", padding: t.space[6], gap: t.space[4] }}
        >
          <Text style={{ ...typeRole(t, "title", "bold"), color: t.color.text }}>
            {phase.event ? tr("signin.progress", { event: phase.event }) : tr("signin.progressPlain")}
          </Text>
          {/* skeleton line, no spinner-only wait (XG-SM-4) */}
          <View
            style={{
              height: t.space[3],
              width: "60%",
              borderRadius: t.radius.pill,
              backgroundColor: t.color.surfaceSunken,
            }}
          />
        </View>
      </Screen>
    );
  }

  return (
    <Screen title={token.join ? tr("login.joinTitle") : tr("login.title")}>
      <ScrollView contentContainerStyle={{ padding: t.space[4], gap: t.space[4] }} keyboardShouldPersistTaps="handled">
        {ended && !s.wiped ? (
          // the server ended this session; say it plainly, and that nothing unsent is lost
          <View
            testID="signed-out"
            accessibilityLiveRegion="polite"
            style={{
              gap: t.space[2],
              padding: t.space[4],
              borderRadius: t.radius.md,
              borderWidth: t.borderWidth.control,
              borderColor: t.color.borderStrong,
              backgroundColor: t.color.surface,
            }}
          >
            <Text
              testID="signed-out-title"
              accessibilityRole="header"
              style={{ ...typeRole(t, "title", "bold"), color: t.color.text }}
            >
              {tr("access.signedOut.title")}
            </Text>
            <Text testID="signed-out-body" style={{ ...typeRole(t, "body"), color: t.color.text }}>
              {(ended.pending ?? 0) > 0
                ? tr("access.signedOut.pending", { n: ended.pending ?? 0 })
                : tr("access.signedOut.none")}
            </Text>
          </View>
        ) : null}
        {!s.apiBase ? (
          // a release build without EXPO_PUBLIC_API_URL: say so instead of failing every sign-in
          <View
            testID="login-no-server"
            accessibilityLiveRegion="polite"
            style={{
              gap: t.space[2],
              padding: t.space[4],
              borderRadius: t.radius.md,
              borderWidth: t.borderWidth.control,
              borderColor: t.color.borderStrong,
              backgroundColor: t.color.surface,
            }}
          >
            <Text accessibilityRole="header" style={{ ...typeRole(t, "title", "bold"), color: t.color.text }}>
              {tr("login.noServer.title")}
            </Text>
            <Text style={{ ...typeRole(t, "body"), color: t.color.text }}>{tr("login.noServer.body")}</Text>
          </View>
        ) : null}
        {notice ? (
          <Text
            testID="login-notice"
            style={{ ...typeRole(t, "body", "semibold"), color: s.wiped ? t.color.danger : t.color.text }}
          >
            {notice}
          </Text>
        ) : null}
        {phase.kind === "error" ? (
          <View testID="signin-error" accessibilityLiveRegion="polite" style={{ gap: t.space[3] }}>
            <Text style={{ ...typeRole(t, "body", "semibold"), color: t.color.danger }}>{reasonText(phase)}</Text>
            {hasToken ? (
              <Button testID="signin-retry" variant="secondary" label={tr("signin.retry")} onPress={retry} />
            ) : null}
            {phase.reason === "expired" || phase.reason === "used" || phase.reason === "invalid" ? (
              <Text style={{ ...typeRole(t, "body"), color: t.color.muted }}>{tr("signin.scanQr")}</Text>
            ) : null}
          </View>
        ) : null}

        {phase.kind === "confirm" ? (
          <View testID="signin-confirm" style={{ gap: t.space[3] }}>
            {pv ? (
              <>
                {pv.account ? (
                  <Text style={{ ...typeRole(t, "title", "bold"), color: t.color.text }}>
                    {tr("signin.as", { account: pv.account })}
                  </Text>
                ) : null}
                {where ? (
                  <Text testID="signin-where" style={{ ...typeRole(t, "body", "semibold"), color: t.color.text }}>
                    {where}
                  </Text>
                ) : null}
                {s.status === "ready" && s.label ? (
                  <Text style={{ ...typeRole(t, "support"), color: t.color.muted }}>
                    {tr("signin.switch", { name: s.label })}
                  </Text>
                ) : null}
                {token.join ? (
                  <>
                    <Text style={{ ...typeRole(t, "support"), color: t.color.muted }}>{tr("signin.joinPending")}</Text>
                    <TextField
                      testID="login-name"
                      label={tr("login.name")}
                      value={name}
                      onChange={setName}
                      autoCapitalize="words"
                    />
                  </>
                ) : null}
                <Button
                  testID={token.join ? "login-join" : "signin-go"}
                  label={token.join ? tr("login.join") : tr("signin.go")}
                  onPress={() => void run()}
                  disabled={!!token.join && name.trim().length < 2}
                />
                <Button
                  testID="signin-not-me"
                  variant="ghost"
                  label={tr("signin.notMe")}
                  onPress={() => router.replace("/")}
                />
              </>
            ) : (
              <View
                style={{
                  height: t.space[3],
                  width: "60%",
                  borderRadius: t.radius.pill,
                  backgroundColor: t.color.surfaceSunken,
                }}
              />
            )}
          </View>
        ) : phase.kind === "choose" ? (
          <View testID="signin-choose" style={{ gap: t.space[3] }}>
            <Text style={{ ...typeRole(t, "body", "semibold"), color: t.color.text }}>
              {tr("signin.chooseWorkspace")}
            </Text>
            {phase.workspaces.map((w) => (
              <Button
                key={w.tenantId}
                variant="secondary"
                label={w.name ?? w.tenantId.slice(0, 8)}
                onPress={() => void run(w.tenantId)}
              />
            ))}
          </View>
        ) : !hasToken && s.apiBase ? (
          <View style={{ gap: t.space[3] }}>
            <Text style={{ ...typeRole(t, "body"), color: t.color.text }}>{tr("login.hint")}</Text>
            {phase.kind === "sent" ? (
              <Text
                testID="login-sent"
                accessibilityLiveRegion="polite"
                style={{ ...typeRole(t, "body", "semibold"), color: t.color.text }}
              >
                {tr("login.linkSent")}
              </Text>
            ) : (
              <>
                {phase.kind === "linkFailed" ? (
                  <Text
                    testID="login-link-error"
                    accessibilityLiveRegion="polite"
                    style={{ ...typeRole(t, "body", "semibold"), color: t.color.danger }}
                  >
                    {tr("login.noConnection")}
                  </Text>
                ) : null}
                <TextField
                  testID="login-email"
                  label={tr("login.email")}
                  value={email}
                  onChange={setEmail}
                  keyboard="email-address"
                  autoCapitalize="none"
                  placeholder="name@company.com"
                />
                <Button
                  testID="login-link"
                  variant="secondary"
                  label={tr("login.newLink")}
                  onPress={() => void sendLink()}
                  disabled={!/^\S+@\S+\.\S+$/.test(email.trim())}
                />
              </>
            )}
            <Text style={{ ...typeRole(t, "support"), color: t.color.muted }}>{tr("signin.offline")}</Text>
          </View>
        ) : null}

        {showDev && !hasToken ? <DevSignIn /> : null}

        <PressableBase
          testID="login-version"
          size="min"
          accessibilityLabel={`leadfair ${APP_VERSION}`}
          onPress={() => setTaps((n) => n + 1)}
          style={{ alignSelf: "center" }}
        >
          <Text style={{ ...typeRole(t, "support"), color: t.color.muted }}>leadfair {APP_VERSION}</Text>
        </PressableBase>
      </ScrollView>
    </Screen>
  );
}

/** Dev / fixture builds only: dev login by e-mail, a booth device key, the server address (labels kept for the UI test flows). */
function DevSignIn() {
  const s = useSession();
  const { t: tr } = useI18n();
  const t = useTheme();
  const [base, setBase] = useState(s.apiBase);
  const [email, setEmail] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await s.signIn({
        base: base.trim().replace(/\/+$/, ""),
        ...(key.trim() ? { deviceKey: key.trim() } : { email: email.trim() }),
      });
      router.replace("/events");
    } catch (e) {
      setError(tr("login.failed", { reason: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <View
      testID="login-dev"
      style={{
        gap: t.space[3],
        paddingTop: t.space[4],
        borderTopWidth: t.borderWidth.hairline,
        borderTopColor: t.color.border,
      }}
    >
      <Text style={{ ...typeRole(t, "support", "semibold"), color: t.color.muted }}>{tr("login.dev")}</Text>
      <TextField
        testID="login-dev-email"
        label={tr("login.email")}
        value={email}
        onChange={setEmail}
        keyboard="email-address"
        autoCapitalize="none"
        placeholder="name@company.com"
      />
      <TextField
        testID="login-key"
        label={tr("login.devkey")}
        value={key}
        onChange={setKey}
        autoCapitalize="none"
        placeholder="lfk_…"
      />
      <TextField
        testID="login-server"
        label={tr("login.server")}
        value={base}
        onChange={setBase}
        keyboard="url"
        autoCapitalize="none"
      />
      <Button
        testID="login-submit"
        variant="secondary"
        label={tr("login.submit")}
        onPress={() => void submit()}
        loading={busy}
        disabled={!email.trim() && !key.trim()}
      />
      {error ? <Text style={{ ...typeRole(t, "support", "semibold"), color: t.color.danger }}>{error}</Text> : null}
    </View>
  );
}

const str = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;
