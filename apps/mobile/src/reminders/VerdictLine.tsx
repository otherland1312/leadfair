// @relation(US-331, scope=file)
// The end-of-day verdict: one sentence + one icon, pinned at the top of the Leads list and in
// Settings. The counters it replaced sit under a folded "Details". The colour role is the sync state's
// (paused = calm status-paused, never danger). Open work offers "Show" (opens Unfinished). Offline, the
// sentence is the banner's: there is no second text that could cover or contradict it.
import { useState } from "react";
import { Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Icon } from "../components/Icon";
import { SYNC_STATE, type SyncState } from "@leadfair/design-tokens/vocab";
import { PressableBase } from "../components/PressableBase";
import { roleColors, sizes, typeRole, useTheme } from "../theme";
import { useI18n, type MessageKey } from "../i18n";
import type { Verdict, VerdictKind } from "./day";

const STATE: Record<VerdictKind, SyncState | null> = {
  empty: null,
  signin: "local",
  waiting: "local",
  offline: "local",
  onphone: "local",
  sending: "sent",
  uploadstuck: "local",
  refused: "needs",
  needs: "needs",
  unfinished: "needs",
  crmerror: "sent",
  paused: "paused",
  waitcrm: "sent",
  csvonly: "sent",
  allcrm: "crm",
};

/** The sentence: exactly the key + params the one model chose (list and Settings render the same). */
export function verdictText(tr: (k: MessageKey, p?: Record<string, string | number>) => string, v: Verdict): string {
  return tr(v.key as MessageKey, v.params);
}

export function VerdictLine({ v, onNeeds, testID = "verdict" }: { v: Verdict; onNeeds?: () => void; testID?: string }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const c = t.color;
  const [open, setOpen] = useState(false);
  const state = STATE[v.kind];
  const role = state ? roleColors(t, SYNC_STATE[state].role) : { fg: c.muted, subtle: c.surfaceSunken, on: c.text };
  const icon = (
    v.kind === "offline" || v.kind === "onphone"
      ? "cloud-offline-outline"
      : state
        ? SYNC_STATE[state].icon.native
        : "today-outline"
  ) as keyof typeof Ionicons.glyphMap;
  const text = verdictText(tr, v);
  const d = v.details;
  return (
    <View
      testID={testID}
      style={{
        backgroundColor: role.subtle,
        paddingHorizontal: t.rhythm.insetScreen,
        paddingVertical: t.space[2],
        gap: t.space[1],
        minHeight: t.touch.booth,
        justifyContent: "center",
      }}
    >
      {/* the whole sentence, never ellipsized: German needs a third line next to "Anzeigen" */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[3] }}>
        <Icon name={icon} size={sizes(t).icon.md} color={role.fg} alignTo={["support", "semibold"]} />
        <Text
          testID={`${testID}-${v.kind}`}
          accessibilityLiveRegion="polite"
          style={{ ...typeRole(t, "support", "semibold"), color: c.text, flex: 1 }}
        >
          {text}
        </Text>
        {(v.kind === "needs" || v.kind === "unfinished" || v.kind === "refused") && onNeeds ? (
          <PressableBase
            testID={`${testID}-show`}
            size="min"
            accessibilityLabel={`${tr("list.verdict.open")}: ${text}`}
            onPress={onNeeds}
            style={{ justifyContent: "center", paddingHorizontal: t.space[2] }}
          >
            <Text
              style={{ ...typeRole(t, "support", "semibold"), color: c.brandText, textDecorationLine: "underline" }}
            >
              {tr("list.verdict.open")}
            </Text>
          </PressableBase>
        ) : null}
        {v.kind !== "empty" ? (
          <PressableBase
            testID={`${testID}-details`}
            size="min"
            accessibilityLabel={tr("list.verdict.details")}
            accessibilityState={{ expanded: open }}
            onPress={() => setOpen(!open)}
            style={{ justifyContent: "center", alignItems: "center" }}
          >
            <Icon name={open ? "chevron-up" : "chevron-down"} size={sizes(t).icon.md} color={c.muted} />
          </PressableBase>
        ) : null}
      </View>
      {open ? (
        <Text testID={`${testID}-counts`} style={{ ...typeRole(t, "caption"), color: c.muted }}>
          {[
            tr("settings.counts", { today: d.today, onphone: d.onPhone, incrm: d.inCrm }),
            d.sent ? `${d.sent} ${tr("list.details.sent")}` : null,
            d.paused ? `${d.paused} ${tr("list.details.paused")}` : null,
            d.needs ? `${d.needs} ${tr("list.details.needs")}` : null,
            d.unfinished ? `${d.unfinished} ${tr("list.details.unfinished")}` : null,
            d.refused ? `${d.refused} ${tr("list.details.refused")}` : null,
            d.crmError ? `${d.crmError} ${tr("list.details.crmerror")}` : null,
            d.yesterday ? `${d.yesterday} ${tr("list.details.yesterday")}` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      ) : null}
    </View>
  );
}
