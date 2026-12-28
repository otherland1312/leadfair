// Lead list item (lead-list-item.md): avatar initials, name, meta (company · time or the reason it
// needs attention), status pill + score. Incomplete = warning dot; error = danger bar + "Fix".
import { Text, View } from "react-native";
import type { LeadListItem as Item } from "@leadfair/capture-core";
import { typeRole, sizes, useTheme } from "../theme";
import { useI18n } from "../i18n";
import { StatusPill } from "./StatusPill";
import { PressableBase } from "./PressableBase";
import { syncLabel, syncStateOf } from "./model/sync";

export function LeadListItem({
  item,
  score,
  reason,
  onPress,
}: {
  item: Item;
  score: number | null;
  reason?: string;
  onPress: () => void;
}) {
  const t = useTheme();
  const { t: tr, lang } = useI18n();
  const c = t.color;
  const s = sizes(t);
  const r = item.row;
  const name = [r.first_name, r.last_name].filter(Boolean).join(" ");
  const initials = name
    ? name
        .split(/\s+/)
        .map((w) => w[0])
        .slice(0, 2)
        .join("")
        .toUpperCase()
    : "?";
  const time = new Date(r.captured_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const meta =
    reason ??
    (item.missing ? tr("reason.required", { n: item.missing }) : [r.company, time].filter(Boolean).join(" · "));
  const display = name || r.company || tr("lead.namefollows");
  const crmError = r.crm_status === "error";
  const state = syncStateOf(item.status, { missing: item.missing, crmError });
  return (
    <PressableBase
      testID={`lead-${r.id}`}
      size="none"
      pressed="fill"
      accessibilityLabel={`${display}, ${r.company ?? ""}, ${time}, ${syncLabel(state, lang, item.missing)}${score !== null ? `, score ${score}` : ""}`}
      onPress={onPress}
      style={{
        minHeight: s.rowMin,
        flexDirection: "row",
        alignItems: "center",
        gap: t.space[3],
        paddingVertical: t.space[3],
        paddingHorizontal: t.space[4],
        backgroundColor: c.surface,
        borderBottomWidth: t.borderWidth.hairline,
        borderBottomColor: c.border,
        borderLeftWidth: state === "needs" && item.status === "error" ? s.errorBar : 0,
        borderLeftColor: c.statusNeeds,
      }}
    >
      <View
        style={{
          width: s.avatar,
          height: s.avatar,
          borderRadius: s.avatar / 2,
          backgroundColor: c.surfaceSunken,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ ...typeRole(t, "support", "bold"), color: c.text }}>{initials}</Text>
      </View>
      <View style={{ flex: 1, gap: t.space[1] / 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}>
          <Text numberOfLines={1} style={{ ...typeRole(t, "body", "semibold"), color: c.text, flexShrink: 1 }}>
            {display}
          </Text>
          {item.missing ? (
            <View
              accessibilityLabel="incomplete"
              style={{ width: s.dot, height: s.dot, borderRadius: s.dot / 2, backgroundColor: c.warning }}
            />
          ) : null}
        </View>
        <Text numberOfLines={2} style={{ ...typeRole(t, "caption"), color: c.muted }}>
          {meta}
        </Text>
      </View>
      <View style={{ alignItems: "flex-end", gap: t.space[1] }}>
        <StatusPill status={item.status} missing={item.missing} crmError={crmError} />
        {score !== null ? (
          <Text style={{ ...typeRole(t, "caption"), color: c.muted, fontVariant: ["tabular-nums"] }}>{score}</Text>
        ) : null}
      </View>
    </PressableBase>
  );
}
