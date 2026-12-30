// @relation(US-249-AC7, US-210-AC6, scope=file)
// Settings section "Notifications" (D36), the only notification section of Settings (the D30
// hand-over block and its second "Allow" button are folded in here): first the OS permission state with its fix
// ("Allow" asks once; after a denial "Open phone settings"), then one switch per kind (a real switch with
// the kind as its accessible name and a fixed width; kept on the server so a switched-off kind is never pushed, and
// on the phone so the live sync stays quiet too). Below, its own row "Customers offline" with the count, the
// time of the last update and the button.
import { useCallback, useEffect, useState } from "react";
import { AppState, Linking, Switch, Text, View } from "react-native";
import { kvSet } from "@leadfair/capture-core";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import { typeRole, useTheme } from "../theme";
import { Button } from "../components/Button";
import { ALL_ON, PUSH_KINDS, prefsKey, type PushKind, type PushPrefs } from "./model";
import { loadNotifications, registerPushToken } from "./native";
import { useMe } from "../conversation/hooks";
import { onCacheChange, readCache, refreshCache } from "../accounts/useAccountCache";
import { cacheSummary } from "../accounts/model";

type Perm = "granted" | "ask" | "denied" | "unknown";

export function NotificationSettings() {
  const s = useSession();
  const me = useMe();
  const { t: tr, lang } = useI18n();
  const t = useTheme();
  const c = t.color;
  const [prefs, setPrefs] = useState<PushPrefs | null>(null);
  const [perm, setPerm] = useState<Perm>("unknown");
  const [cache, setCache] = useState<"idle" | "busy" | "ok" | "off" | "failed">("idle");
  const [summary, setSummary] = useState<{ count: number; fetchedAt: string } | null>(null);

  const readPerm = useCallback(async () => {
    const n = await loadNotifications();
    if (!n) return setPerm("unknown");
    const p = await n.getPermissionsAsync().catch(() => null);
    setPerm(!p ? "unknown" : p.granted ? "granted" : p.canAskAgain ? "ask" : "denied");
  }, []);
  useEffect(() => {
    void readPerm();
    const sub = AppState.addEventListener("change", (st) => st === "active" && void readPerm());
    return () => sub.remove();
  }, [readPerm]);
  const keep = useCallback(
    (p: PushPrefs) => {
      setPrefs(p);
      if (s.local && me.userId) void kvSet(s.local, prefsKey(me.userId), JSON.stringify(p)).catch(() => {});
    },
    [s.local, me.userId],
  );
  useEffect(() => {
    void s.api?.get<PushPrefs>("/api/push/prefs").then(keep, () => setPrefs(ALL_ON));
  }, [s.api, keep]);
  const readSummary = useCallback(async () => {
    if (!s.local || !s.eventId) return setSummary(null);
    setSummary(cacheSummary(await readCache(s.local, s.eventId)));
  }, [s.local, s.eventId]);
  useEffect(() => {
    void readSummary();
    return onCacheChange(() => void readSummary());
  }, [readSummary]);

  const toggle = (k: PushKind) => {
    if (!prefs || !s.api?.put) return;
    const prev = prefs;
    const next = { ...prefs, [k]: !prefs[k] };
    keep(next);
    void s.api.put<PushPrefs>("/api/push/prefs", next).then(keep, () => keep(prev));
  };
  const allow = async () => {
    const n = await loadNotifications();
    if (!n) return;
    if (perm === "denied") return void Linking.openSettings().catch(() => {});
    const p = await n.requestPermissionsAsync().catch(() => null);
    await readPerm();
    if (p?.granted && s.api && s.device) void registerPushToken(s.api, s.device.id, lang === "en" ? "en" : "de");
  };
  const line = (text: string, testID?: string) => (
    <Text testID={testID} style={{ ...typeRole(t, "support"), color: c.muted }}>
      {text}
    </Text>
  );
  const head = (text: string) => (
    <Text accessibilityRole="header" style={{ ...typeRole(t, "label", "semibold"), color: c.muted }}>
      {text}
    </Text>
  );
  const time = summary
    ? new Date(summary.fetchedAt).toLocaleTimeString(lang === "en" ? "en-GB" : "de-DE", {
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";

  return (
    <View style={{ gap: t.rhythm.stackSection }}>
      <View testID="settings-push" style={{ gap: t.space[2] }}>
        {head(tr("push.settings.title"))}
        {perm === "granted" ? (
          line(tr("push.permission.on"), "push-permission-on")
        ) : (
          <View style={{ gap: t.space[1] }}>
            {line(
              perm === "denied" ? tr("push.permission.denied") : tr("push.permission.off"),
              `push-permission-${perm === "denied" ? "denied" : "off"}`,
            )}
            <Button
              testID="push-permission-fix"
              variant="secondary"
              label={perm === "denied" ? tr("push.permission.open") : tr("push.permission.allow")}
              onPress={() => void allow()}
            />
          </View>
        )}
        {line(tr("push.settings.sub"))}
        {PUSH_KINDS.map((k) => {
          const on = prefs?.[k] !== false;
          const name = tr(`push.kind.${k}`);
          return (
            <View
              key={k}
              style={{ flexDirection: "row", alignItems: "center", gap: t.space[2], minHeight: t.touch.min }}
            >
              <Text style={{ ...typeRole(t, "body"), color: c.text, flex: 1 }}>{name}</Text>
              <View style={{ width: t.touch.min * 1.5, alignItems: "flex-end" }}>
                <Switch
                  testID={`push-${k}-${on ? "on" : "off"}`}
                  accessibilityRole="switch"
                  accessibilityLabel={name}
                  accessibilityState={{ checked: on, disabled: !prefs }}
                  value={on}
                  disabled={!prefs}
                  onValueChange={() => toggle(k)}
                  trackColor={{ true: c.brand, false: c.borderStrong }}
                />
              </View>
            </View>
          );
        })}
      </View>
      {s.eventId ? (
        <View testID="settings-customers" style={{ gap: t.space[2] }}>
          {head(tr("keyacc.cache.title"))}
          {line(
            summary ? tr("keyacc.cache.summary", { n: summary.count, time }) : tr("keyacc.cache.none"),
            "accounts-summary",
          )}
          <Button
            testID="accounts-refresh"
            variant="secondary"
            loading={cache === "busy"}
            label={tr("keyacc.cache.refresh")}
            onPress={() => {
              if (!s.api || !s.local || !s.eventId) return;
              setCache("busy");
              void refreshCache(s.api, s.local, s.eventId).then(setCache);
            }}
          />
          {cache === "ok"
            ? line(tr("keyacc.cache.ok"), "accounts-refresh-ok")
            : cache === "off"
              ? line(tr("keyacc.cache.off"), "accounts-refresh-off")
              : cache === "failed"
                ? line(tr("keyacc.cache.failed"), "accounts-refresh-failed")
                : null}
        </View>
      ) : null}
    </View>
  );
}
