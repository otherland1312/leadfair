// @relation(US-331-AC2, US-303-AC2, US-242, scope=file)
// Settings: the same end-of-day verdict sentence as the list, the reminder time
// for unfinished leads, appearance (theme picker: System, Light, Dark, High contrast for bright
// halls XG-AX-4, and the stylized token sets; live switch, persisted, DS `useThemePreference`),
// event, language, and the technical lines (last sync, changes waiting to upload, clock offset, device id)
// folded under "Details". Sign-out goes through the session's sign-out guard (the sheet is mounted once by
// SessionProvider) with "Signed in as …" next to it: nothing here signs out or
// updates by itself during a fair (XG-EN-2).
import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import { useQuery } from "@powersync/react-native";
import { LANGS } from "@leadfair/capture-core";
import { Screen } from "../../src/components/Screen";
import { Button } from "../../src/components/Button";
import { Chip } from "../../src/components/Chip";
import { PressableBase } from "../../src/components/PressableBase";
import { ThemePicker } from "../../src/components/ThemePicker";
import { Logo } from "../../src/components/Logo";
import { useCustomerBrand } from "../../src/branding/CustomerBrand";
import { TextField } from "../../src/components/TextField";
import { useEvent } from "../../src/hooks";
import { SignedInAs, useSession, useSignOutGuard } from "../../src/session";
import { useI18n } from "../../src/i18n";
import { typeRole, useTheme, useThemePreference } from "../../src/theme";
import { REMINDER_TIMES } from "../../src/reminders/schedule";
import { askReminderPermission } from "../../src/reminders/notifications";
import { useBoothDay, useReminderTime } from "../../src/reminders/hooks";
import { verdictText } from "../../src/reminders/VerdictLine";
import { useCaptureSound } from "../../src/captureSettings";
import { CardCapture, type RecorderStatus } from "../../modules/card-capture";
import { ProfilePhoto } from "../../src/photos/ProfilePhoto";
// @relation(US-248-AC4, scope=range_start)
import { OwnTeamsAddress } from "../../src/conversation/OwnTeamsAddress";
// @relation(US-248-AC4, scope=range_end)
import { NotificationSettings } from "../../src/push/NotificationSettings";

export default function Settings() {
  const s = useSession();
  const { t: tr, lang, setLang } = useI18n();
  const t = useTheme();
  const c = t.color;
  const { preference, setPreference } = useThemePreference();
  const { event } = useEvent(s.eventId);
  // the same verdict as the list: same items (refused leads too), same debounced network, a minute tick
  const { v } = useBoothDay(s.eventId);
  const queue = useQuery<{ n: number }>("SELECT count(*) AS n FROM ps_crud").data[0]?.n ?? 0;
  const [time, setTime] = useReminderTime();
  const [details, setDetails] = useState(false);
  const [phone, setPhone] = useState("");
  const [phoneMsg, setPhoneMsg] = useState<"saved" | "invalid" | null>(null);
  useEffect(() => {
    void s.api?.get<{ phone: string | null }>("/api/me/profile").then(
      (r) => setPhone(r.phone ?? ""),
      () => {},
    );
  }, [s.api]);
  const signOut = useSignOutGuard();
  const customer = useCustomerBrand();
  const [sound, setSound] = useCaptureSound();
  // hidden developer menu: 7 taps on the device line (analysis-frame recorder for the capture replay harness)
  const [devTaps, setDevTaps] = useState(0);
  const [rec, setRec] = useState<RecorderStatus | null>(null);
  const refreshRec = () => setRec(CardCapture.recorderStatus());
  const head = (text: string) => (
    <Text accessibilityRole="header" style={{ ...typeRole(t, "label", "semibold"), color: c.muted }}>
      {text}
    </Text>
  );
  const line = (text: string, testID?: string) => (
    <Text testID={testID} style={{ ...typeRole(t, "support"), color: c.muted }}>
      {text}
    </Text>
  );
  const d = v.details;
  // @relation(US-125, US-249-AC7, US-210, US-248, US-248-AC4, US-124, scope=range_start)
  return (
    <Screen title={tr("settings.title")}>
      <ScrollView
        contentContainerStyle={{
          padding: t.rhythm.insetScreen,
          gap: t.rhythm.stackSection,
          paddingBottom: t.touch.hero * 2,
        }}
      >
        <View style={{ gap: t.space[2] }}>
          {head(tr("settings.verdict"))}
          <Text
            testID={`settings-verdict-${v.kind}`}
            accessibilityLiveRegion="polite"
            style={{ ...typeRole(t, "body", "semibold"), color: c.text }}
          >
            {verdictText(tr, v)}
          </Text>
          <PressableBase
            testID="settings-details"
            size="min"
            accessibilityState={{ expanded: details }}
            accessibilityLabel={details ? tr("settings.details.hide") : tr("settings.details")}
            onPress={() => setDetails(!details)}
            style={{ justifyContent: "center", alignSelf: "flex-start" }}
          >
            <Text
              style={{ ...typeRole(t, "support", "semibold"), color: c.brandText, textDecorationLine: "underline" }}
            >
              {details ? tr("settings.details.hide") : tr("settings.details")}
            </Text>
          </PressableBase>
          {details ? (
            <View testID="settings-details-body" style={{ gap: t.space[1] }}>
              {line(tr("settings.counts", { today: d.today, onphone: d.onPhone, incrm: d.inCrm }))}
              {line(
                s.lastSyncAt
                  ? tr("settings.lastsync", { time: s.lastSyncAt.toLocaleTimeString() })
                  : tr("settings.never"),
              )}
              {line(tr("settings.queue", { n: queue }), "settings-queue")}
              {line(tr("settings.skew", { s: Math.round((s.device?.hlc.offset ?? 0) / 1000) }))}
              <PressableBase
                testID="settings-device"
                accessibilityRole="text"
                onPress={() => {
                  const n = devTaps + 1;
                  setDevTaps(n);
                  if (n === 7) refreshRec();
                }}
                style={{ alignSelf: "flex-start" }}
              >
                {line(tr("settings.device", { id: s.device?.id ?? "" }))}
              </PressableBase>
            </View>
          ) : null}
        </View>

        {/* own profile photo (optional; initials stay the fallback) */}
        <ProfilePhoto />

        <View style={{ gap: t.space[2] }}>
          {head(tr("settings.reminder"))}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: t.touch.gap }}>
            {REMINDER_TIMES.map((x) => (
              <Chip
                key={x}
                testID={`reminder-${x}`}
                label={x}
                selected={time === x}
                onPress={() => {
                  setTime(x);
                  void askReminderPermission();
                }}
              />
            ))}
            <Chip
              testID="reminder-off"
              label={tr("settings.reminder.off")}
              selected={time === null}
              onPress={() => setTime(null)}
            />
          </View>
          {line(tr("settings.reminder.sub"))}
          {line(tr("settings.reminder.permission"))}
        </View>

        {/* D36: the one notifications section (permission + one switch per kind; the D30 hand-over
            block is folded in), then the offline customer list */}
        <NotificationSettings />

        {/* the member's own number (only they set it) for Call / WhatsApp from colleagues' phones */}
        <View style={{ gap: t.space[2] }}>
          {head(tr("settings.phone"))}
          {line(tr("settings.phone.sub"))}
          <TextField
            testID="settings-phone"
            label={tr("settings.phone")}
            value={phone}
            onChange={(v) => {
              setPhone(v);
              setPhoneMsg(null);
            }}
            keyboard="phone-pad"
            autoCapitalize="none"
            error={phoneMsg === "invalid" ? tr("settings.phone.invalid") : undefined}
          />
          <Button
            testID="settings-phone-save"
            variant="secondary"
            label={tr("settings.phone.save")}
            onPress={() => {
              const v = phone.replace(/[\s()-]/g, "");
              if (v && !/^\+[1-9][0-9]{6,14}$/.test(v)) return setPhoneMsg("invalid");
              void s.api?.put?.("/api/me/profile", { phone: v || null }).then(
                () => setPhoneMsg("saved"),
                () => setPhoneMsg("invalid"),
              );
            }}
          />
          {phoneMsg === "saved" ? line(tr("settings.phone.saved"), "settings-phone-saved") : null}
        </View>

        {/* D36: the member's own Teams address */}
        <OwnTeamsAddress />

        <View style={{ gap: t.space[2] }}>
          {head(tr("settings.event"))}
          <Text style={{ ...typeRole(t, "body"), color: c.text }}>{event?.name ?? "–"}</Text>
          <Button
            testID="settings-switch"
            variant="secondary"
            label={tr("settings.switch")}
            onPress={() => router.push("/events")}
          />
        </View>

        <View style={{ gap: t.space[2] }}>
          {head(tr("settings.language"))}
          <View style={{ flexDirection: "row", gap: t.touch.gap }}>
            {LANGS.map((l) => (
              <Chip
                key={l}
                testID={`lang-${l}`}
                label={l.toUpperCase()}
                selected={l === lang}
                onPress={() => setLang(l)}
              />
            ))}
          </View>
        </View>

        <View testID="settings-appearance" style={{ gap: t.space[2] }}>
          {head(tr("settings.appearance"))}
          <ThemePicker
            groupLabel={tr("settings.appearance")}
            value={preference}
            onChange={setPreference}
            label={(v) => ({ name: tr(`settings.theme.${v}`), sub: tr(`settings.theme.${v}.sub`) })}
          />
        </View>

        <View style={{ gap: t.space[2] }}>
          {head(tr("settings.sound"))}
          <View style={{ flexDirection: "row", gap: t.touch.gap }}>
            <Chip testID="sound-on" label={tr("settings.sound.on")} selected={sound} onPress={() => setSound(true)} />
            <Chip
              testID="sound-off"
              label={tr("settings.sound.off")}
              selected={!sound}
              onPress={() => setSound(false)}
            />
          </View>
        </View>

        {devTaps >= 7 && rec ? (
          <View testID="settings-dev" style={{ gap: t.space[2] }}>
            {head(tr("settings.dev"))}
            {line(
              rec.recording
                ? tr("settings.dev.recording", { n: rec.remaining })
                : tr("settings.dev.status", { frames: rec.frames, clips: rec.clips }),
              "settings-dev-status",
            )}
            {rec.lastClip ? line(rec.lastClip) : null}
            <Button
              testID="settings-dev-record"
              variant="secondary"
              label={rec.recording ? tr("settings.dev.stop") : tr("settings.dev.record")}
              onPress={() => setRec(rec.recording ? CardCapture.stopRecordingFrames() : CardCapture.recordFrames(150))}
            />
            <Button
              testID="settings-dev-delete"
              variant="danger-secondary"
              label={tr("settings.dev.delete")}
              onPress={() => {
                CardCapture.deleteRecordedFrames();
                refreshRec();
              }}
            />
          </View>
        ) : null}

        {/* the app wears the customer's logo; the tool says its name here, small */}
        {customer ? (
          <View
            testID="settings-via-leadfair"
            accessible
            accessibilityLabel={tr("settings.via")}
            style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}
          >
            <Logo kind="mark" height={t.space[5]} accessibilityLabel="" />
            {line(tr("settings.via"))}
          </View>
        ) : null}
        <View style={{ gap: t.space[2] }}>
          <SignedInAs />
          <Button
            testID="settings-signout"
            variant="danger-secondary"
            label={tr("settings.signout")}
            onPress={async () => {
              if (await signOut()) router.replace("/login");
            }}
          />
        </View>
      </ScrollView>
    </Screen>
  );
  // @relation(US-125, US-249-AC7, US-210, US-248, US-248-AC4, US-124, scope=range_end)
}
