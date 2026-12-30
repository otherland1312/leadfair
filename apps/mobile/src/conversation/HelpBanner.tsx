// @relation(US-247, scope=file)
// Over every screen: a colleague's open request for me ("Anna needs help at the booth · Hydraulics"
// with "On my way"), and for the sender: "Waiting for help" (with "not sent yet" while queued offline) until the
// first "On my way" turns it into "Jonas is on the way". Answered or expired requests leave by themselves.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { useQuery } from "@powersync/react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { answerHelp } from "@leadfair/capture-core";
import { Button } from "../components/Button";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import { typeRole, useTheme } from "../theme";
import { useMe } from "./hooks";
import { personLabel } from "./model";
import { Avatar } from "./parts";
import { myOpenHelp, openHelpForMe, ts, type HelpRow } from "./inbox";
import { useColleagueName } from "../push/names";

const HELP_SQL =
  "SELECT * FROM help_requests WHERE julianday(expires_at) > julianday(?) OR answered_at IS NOT NULL ORDER BY created_at DESC LIMIT 50";

/** Drawn inside every Screen (setScreenOverlay); renders nothing until signed in with an event. */
export function HelpBanner() {
  const s0 = useSession();
  // only the focused screen draws it (screens below in the stack stay mounted: one banner, one place to tap)
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  if (!focused || s0.status !== "ready" || !s0.eventId) return null;
  return <HelpBannerInner />;
}

// "Not now" / "OK" hold across screens (module state, not per screen)
let hiddenIds = new Set<string>();
const subs = new Set<() => void>();
const hideId = (id: string) => {
  hiddenIds = new Set([...hiddenIds, id]);
  subs.forEach((f) => f());
};
const useHidden = () =>
  useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => hiddenIds,
  );

function HelpBannerInner() {
  const [tick, setTick] = useState(() => Math.floor(Date.now() / 15_000));
  useEffect(() => {
    const h = setInterval(() => setTick(Math.floor(Date.now() / 15_000)), 15_000);
    return () => clearInterval(h);
  }, []);
  const since = useMemo(() => new Date(tick * 15_000 - 16 * 60_000).toISOString(), [tick]);
  const rows = useQuery<HelpRow>(HELP_SQL, [since]).data;
  const s = useSession();
  const t = useTheme();
  const c = t.color;
  const { t: tr } = useI18n();
  const me = useMe();
  // colleagues by their display name ("Nadine is on the way", not "Booth")
  const nameOf = useColleagueName();
  const hidden = useHidden();
  const insets = useSafeAreaInsets();
  const queued = new Set(
    useQuery<{ id: string }>(
      "SELECT json_extract(data, '$.id') AS id FROM ps_crud WHERE json_extract(data, '$.type') = 'help_requests'",
    ).data.map((r) => r.id),
  );
  const now = Date.now();
  const mine = useMemo(() => myOpenHelp(rows, me, now), [rows, me, now]);
  const open = useMemo(() => openHelpForMe(rows, me, now), [rows, me, now]);
  const onWay = rows.find(
    (r) =>
      r.requester_user_id === me.userId &&
      r.answered_at &&
      r.answered_by_user_id !== me.userId &&
      ts(r.answered_at) > now - 15 * 60_000 &&
      !hidden.has(r.id),
  );
  const ask = open.find((r) => !hidden.has(r.id));
  // the banner covers the conversation header, so it names the company itself
  const askCompany =
    useQuery<{ company: string | null }>(
      "SELECT company FROM leads WHERE id = ? UNION ALL SELECT company FROM team_conversations WHERE id = ? LIMIT 1",
      [ask?.lead_id ?? "-", ask?.lead_id ?? "-"],
    ).data[0]?.company ?? null;
  const hide = hideId;
  if (!ask && !onWay && !mine.length) return null;
  const box = { borderRadius: t.radius.md, padding: t.space[3], gap: t.space[2], ...t.elevation[2].native } as const;
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        top: insets.top + t.space[2],
        left: t.rhythm.insetScreen,
        right: t.rhythm.insetScreen,
        zIndex: t.z.toast,
        gap: t.space[2],
      }}
    >
      {ask ? (
        <View
          testID="help-banner"
          accessibilityLiveRegion="polite"
          style={{ ...box, backgroundColor: c.surface, borderWidth: t.borderWidth.focus, borderColor: c.brand }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}>
            <Avatar
              name={personLabel(ask.requester_label) ?? "?"}
              userId={ask.requester_user_id}
              label={ask.requester_label}
              testID="help-banner-avatar"
            />
            <Text style={{ ...typeRole(t, "body", "semibold"), color: c.text, flex: 1 }}>
              {tr("help.notify.title", {
                name: nameOf(ask.requester_user_id, ask.requester_label) ?? tr("handover.notify.someone"),
              })}
            </Text>
          </View>
          {ask.topic || askCompany ? (
            <Text testID="help-banner-topic" style={{ ...typeRole(t, "support"), color: c.text }}>
              {[askCompany, ask.topic].filter(Boolean).join(" · ")}
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", gap: t.space[2] }}>
            <Button
              testID="help-onmyway"
              label={tr("help.onmyway")}
              icon="walk-outline"
              size="min"
              flex={1}
              onPress={() =>
                s.device &&
                (hide(ask.id),
                void answerHelp(s.device, ask.id, {
                  userId: me.userId,
                  label: nameOf(me.userId, me.label) ?? me.label,
                }).then(() => ask.lead_id && router.push(`/conversation/${ask.lead_id}`)))
              }
            />
            <Button
              testID="help-later"
              label={tr("help.later")}
              variant="ghost"
              size="min"
              onPress={() => hide(ask.id)}
            />
          </View>
        </View>
      ) : null}
      {onWay ? (
        <View
          testID="help-onway"
          accessibilityLiveRegion="polite"
          style={{ ...box, backgroundColor: c.brandSubtle, flexDirection: "row", alignItems: "center" }}
        >
          <Avatar
            name={personLabel(onWay.answered_by_label) ?? "?"}
            userId={onWay.answered_by_user_id}
            label={onWay.answered_by_label}
            testID="help-onway-avatar"
          />
          <Text style={{ ...typeRole(t, "body", "semibold"), color: c.text, flex: 1 }}>
            {tr("help.onway", {
              name: nameOf(onWay.answered_by_user_id, onWay.answered_by_label) ?? tr("handover.notify.someone"),
            })}
          </Text>
          <Button
            testID="help-onway-ok"
            label={tr("help.ok")}
            variant="ghost"
            size="min"
            onPress={() => hide(onWay.id)}
          />
        </View>
      ) : null}
      {!onWay && mine[0] && !hidden.has(mine[0].id) ? (
        <View
          testID="help-waiting"
          style={{ ...box, backgroundColor: c.surfaceSunken, flexDirection: "row", alignItems: "center" }}
        >
          <Text style={{ ...typeRole(t, "support", "semibold"), color: c.text, flex: 1 }}>
            {queued.has(mine[0].id) ? tr("help.notsent") : tr("help.waiting")}
          </Text>
          <Button
            testID="help-waiting-hide"
            label={tr("help.ok")}
            variant="ghost"
            size="min"
            onPress={() => hide(mine[0]!.id)}
          />
        </View>
      ) : null}
    </View>
  );
}
