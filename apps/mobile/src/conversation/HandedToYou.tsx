// @relation(US-241, US-417, scope=file)
// D30: the list's "Handed to you" section: conversations colleagues handed to me (phone or console),
// until I open them. One row per conversation (person, company, from whom); a tap opens the conversation.
import { Text, View } from "react-native";
import { router } from "expo-router";
import { PressableBase } from "../components/PressableBase";
import { useI18n } from "../i18n";
import { typeRole, useTheme } from "../theme";
import { useHandedToMe, useMentionedMe } from "./HandoverHost";
import { personLabel } from "./model";
import { Avatar } from "./parts";

export function HandedToYou() {
  const rows = useHandedToMe();
  const mentions = useMentionedMe();
  const t = useTheme();
  const c = t.color;
  const { t: tr } = useI18n();
  if (!rows.length && !mentions.length) return null;
  // @relation(US-246, scope=range_start)
  return (
    <>
      {mentions.length ? (
        // "Mentioned you" until the conversation is opened
        <View
          testID="mentions"
          style={{ paddingHorizontal: t.rhythm.insetScreen, paddingBottom: t.space[2], gap: t.space[1] }}
        >
          <Text
            testID="mentions-title"
            accessibilityRole="header"
            style={{ ...typeRole(t, "label", "semibold"), color: c.brandText }}
          >
            {tr("mention.title")}
          </Text>
          {mentions.slice(0, 20).map((m) => (
            <PressableBase
              key={m.id}
              testID={`mention-row-${m.id}`}
              size="min"
              accessibilityRole="button"
              accessibilityLabel={tr("mention.open", {
                name: personLabel(m.author_label) ?? tr("handover.notify.someone"),
              })}
              onPress={() => router.push(`/conversation/${m.lead_id}`)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: t.space[2],
                padding: t.space[2],
                borderRadius: t.radius.md,
                backgroundColor: c.brandSubtle,
              }}
            >
              <Avatar
                name={personLabel(m.author_label) ?? "?"}
                userId={m.author_user_id}
                label={m.author_label}
                testID={`mention-row-${m.id}-avatar`}
              />
              <View style={{ flex: 1 }}>
                <Text numberOfLines={2} style={{ ...typeRole(t, "support", "semibold"), color: c.text }}>
                  {m.body}
                </Text>
                <Text numberOfLines={1} style={{ ...typeRole(t, "caption"), color: c.muted }}>
                  {tr("inbox.row", { name: personLabel(m.author_label) ?? tr("handover.notify.someone") })}
                </Text>
              </View>
            </PressableBase>
          ))}
        </View>
      ) : null}
      {rows.length ? (
        <View
          testID="inbox"
          style={{ paddingHorizontal: t.rhythm.insetScreen, paddingBottom: t.space[2], gap: t.space[1] }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}>
            <Text
              testID="inbox-title"
              accessibilityRole="header"
              style={{ ...typeRole(t, "label", "semibold"), color: c.brandText, flex: 1 }}
            >
              {tr("inbox.title")}
            </Text>
            <Text
              testID="inbox-count"
              style={{
                ...typeRole(t, "caption", "semibold"),
                color: c.onBrand,
                backgroundColor: c.brand,
                borderRadius: t.radius.pill,
                paddingHorizontal: t.space[2],
                overflow: "hidden",
              }}
            >
              {tr("inbox.count", { n: rows.length })}
            </Text>
          </View>
          {rows.slice(0, 20).map((r) => {
            const by = personLabel(r.handed_by_label) ?? tr("handover.notify.someone");
            const person = r.person_name ?? tr("conversation.visitor");
            return (
              <PressableBase
                key={r.id}
                testID={`inbox-row-${r.id}`}
                size="min"
                accessibilityRole="button"
                accessibilityLabel={tr("inbox.open", { person, name: by })}
                onPress={() => router.push(`/conversation/${r.id}`)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: t.space[2],
                  padding: t.space[2],
                  borderRadius: t.radius.md,
                  backgroundColor: c.brandSubtle,
                }}
              >
                <Avatar
                  name={by}
                  userId={r.handed_by_user_id}
                  label={r.handed_by_label}
                  testID={`inbox-row-${r.id}-avatar`}
                />
                <View style={{ flex: 1 }}>
                  <Text numberOfLines={1} style={{ ...typeRole(t, "support", "semibold"), color: c.text }}>
                    {[person, r.company].filter(Boolean).join(" · ")}
                  </Text>
                  <Text numberOfLines={1} style={{ ...typeRole(t, "caption"), color: c.muted }}>
                    {tr("inbox.row", { name: by })}
                  </Text>
                </View>
              </PressableBase>
            );
          })}
        </View>
      ) : null}
    </>
  );
  // @relation(US-246, scope=range_end)
}
