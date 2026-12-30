// @relation(US-209, US-216, scope=file)
// Small building blocks of the conversation screens: the topic as a neutral
// chip (`surface-sunken` / `text`, never coloured by value), the owner as an initials avatar, the
// return-visit picker and a Team row. Built on DS tokens and components; the brief's
// `ConversationPicker` / `TeamRow` are not in the DS v0.2 set, so they live here.
import { ScrollView, Text, View, useWindowDimensions } from "react-native";
import { layoutIntent } from "../components/layoutIntent";
import { Icon } from "../components/Icon";
import type { AvatarPhoto } from "@leadfair/design-tokens/avatar";
import { MemberAvatar } from "../components/MemberAvatar";
import { sizes, typeRole, useTheme } from "../theme";
import { useI18n } from "../i18n";
import { BottomSheet } from "../components/BottomSheet";
import { Button } from "../components/Button";
import { PressableBase } from "../components/PressableBase";
import { personLabel, whenLabel, type ConversationRef } from "./model";

export function TopicChip({ topic, testID }: { topic: string | null; testID?: string }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  return (
    <View
      testID={testID}
      style={{
        alignSelf: "flex-start",
        paddingHorizontal: t.space[2],
        paddingVertical: t.space[1] / 2,
        borderRadius: t.radius.pill,
        backgroundColor: t.color.surfaceSunken,
      }}
    >
      <Text
        nativeID={layoutIntent("trunc")}
        numberOfLines={1}
        style={{ ...typeRole(t, "caption", "semibold"), color: t.color.text }}
      >
        {topic ?? tr("topic.none")}
      </Text>
    </View>
  );
}

/**
 * A colleague's avatar: their photo when they set one (cached for offline), else initials; me as a person icon
 * without a photo (never "YO" / "IC"). Pass userId / label where known; a bare name matches only a unique
 * display name of the event team.
 */
export function Avatar({
  name,
  me,
  userId,
  label,
  photo,
  testID,
}: {
  name: string;
  me?: boolean;
  userId?: string | null;
  label?: string | null;
  photo?: AvatarPhoto | null;
  testID?: string;
}) {
  return (
    <MemberAvatar
      name={name}
      me={!!me}
      userId={userId ?? null}
      label={label ?? null}
      {...(photo !== undefined ? { photo } : {})}
      {...(testID ? { testID } : {})}
      size="sm"
    />
  );
}

// @relation(US-209, scope=range_start)
/**
 * Return visit: the only sheet after a capture (it is my own history). Each row says whose conversation
 * it is and with whom ("Your conversation · Anna Becker", topic chip, time) and is a button: tap = continue that
 * one. The fresh capture already is a new conversation: "New conversation" (the safe default,
 * primary) and closing keep it; "Continue" says what happens to it (added to the old one, or kept as well).
 */
export function ConversationPicker({
  open,
  person,
  rows,
  plan,
  onContinue,
  onPick,
  onNew,
  docked,
}: {
  open: boolean;
  person: string | null;
  rows: ConversationRef[];
  plan: "move" | "keep" | null;
  onContinue: () => void;
  onPick: (r: ConversationRef) => void;
  onNew: () => void;
  docked?: boolean;
}) {
  const t = useTheme();
  const { t: tr, lang } = useI18n();
  const { height } = useWindowDimensions();
  const whose = (r: ConversationRef) =>
    r.mine
      ? tr("picker.row.mine")
      : personLabel(r.ownerLabel)
        ? tr("picker.row.other", { owner: personLabel(r.ownerLabel)! })
        : tr("picker.row.anon");
  const title = person ? tr("picker.title", { person }) : tr("picker.title.anon");
  const body = (
    <>
      <View style={{ gap: t.space[1] }}>
        {rows.map((r) => {
          const line = [whose(r), r.personName].filter(Boolean).join(" · ");
          return (
            <PressableBase
              key={r.id}
              testID={`picker-row-${r.id}`}
              size="min"
              pressed="fill"
              accessibilityRole="button"
              accessibilityLabel={`${line}, ${r.intention ?? tr("topic.none")}, ${whenLabel(r.capturedAt, lang)}`}
              accessibilityHint={tr("picker.row.hint")}
              onPress={() => onPick(r)}
              style={{ flexDirection: "row", alignItems: "center", gap: t.space[3], paddingVertical: t.space[1] }}
            >
              <Avatar
                name={personLabel(r.ownerLabel) ?? "?"}
                me={r.mine}
                userId={r.ownerUserId ?? null}
                label={r.ownerLabel}
              />
              <View style={{ flex: 1, gap: t.space[1] / 2 }}>
                <Text
                  nativeID={layoutIntent("trunc")}
                  numberOfLines={1}
                  style={{ ...typeRole(t, "support", "semibold"), color: t.color.text }}
                >
                  {line}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}>
                  <TopicChip topic={r.intention} />
                  <Text style={{ ...typeRole(t, "caption"), color: t.color.muted }}>
                    {whenLabel(r.capturedAt, lang)}
                  </Text>
                </View>
              </View>
              <Icon name="chevron-forward" size={sizes(t).icon.md} color={t.color.muted} />
            </PressableBase>
          );
        })}
      </View>
      {plan ? (
        <Text testID="picker-plan" style={{ ...typeRole(t, "caption"), color: t.color.muted }}>
          {plan === "move" ? tr("picker.continue.moves") : tr("picker.continue.keeps")}
        </Text>
      ) : null}
      {/* no pre-selected default (D20): both actions look the same */}
      <View style={{ flexDirection: "row", gap: t.space[3] }}>
        <Button
          testID="picker-continue"
          label={tr("picker.continue")}
          onPress={onContinue}
          variant="secondary"
          flex={1}
        />
        <Button testID="picker-new" label={tr("picker.new")} onPress={onNew} variant="secondary" flex={1} />
      </View>
    </>
  );
  if (!docked)
    return (
      <BottomSheet open={open} onClose={onNew} title={title} testID="conversation-picker">
        {body}
      </BottomSheet>
    );
  // on the camera the choice is docked at the top, without a scrim or a modal: shutter, mode chips and the code
  // reader stay usable, so the next visitor never waits; a new capture replaces it
  if (!open) return null;
  return (
    <View
      testID="conversation-picker"
      style={{
        position: "absolute",
        top: t.space[12],
        left: t.rhythm.insetScreen,
        right: t.rhythm.insetScreen,
        maxHeight: height * 0.45,
        backgroundColor: t.color.surface,
        borderRadius: t.radius.xl,
        zIndex: t.z.sheet,
        ...t.elevation[3].native,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: t.space[4] }}>
        <Text
          nativeID={layoutIntent("trunc")}
          accessibilityRole="header"
          numberOfLines={2}
          style={{ ...typeRole(t, "body", "bold"), color: t.color.text, flex: 1 }}
        >
          {title}
        </Text>
        <PressableBase
          testID="conversation-picker-close"
          size="booth"
          accessibilityLabel={tr("ds.close")}
          onPress={onNew}
          style={{ alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="close" size={sizes(t).icon.lg} color={t.color.text} />
        </PressableBase>
      </View>
      <ScrollView contentContainerStyle={{ paddingHorizontal: t.space[4], paddingBottom: t.space[4], gap: t.space[3] }}>
        {body}
      </ScrollView>
    </View>
  );
}
// @relation(US-209, scope=range_end)

export function TeamRow({
  row,
  onPress,
}: {
  row: {
    id: string;
    person_name: string | null;
    company: string | null;
    intention: string | null;
    captured_at: string;
    notes: number;
  };
  onPress: () => void;
}) {
  const t = useTheme();
  const { t: tr, lang } = useI18n();
  const c = t.color;
  const name = row.person_name ?? tr("conversation.visitor");
  return (
    <PressableBase
      testID={`team-row-${row.id}`}
      size="booth"
      pressed="fill"
      accessibilityRole="button"
      accessibilityLabel={[
        name,
        row.company,
        row.intention ?? tr("topic.none"),
        whenLabel(row.captured_at, lang),
        row.notes ? tr("team.notes", { n: row.notes }) : null,
      ]
        .filter(Boolean)
        .join(", ")}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: t.space[3],
        paddingHorizontal: t.rhythm.insetScreen,
        paddingVertical: t.space[2],
        backgroundColor: c.surface,
        borderBottomWidth: t.borderWidth.hairline,
        borderBottomColor: c.border,
      }}
    >
      <View style={{ flex: 1, gap: t.space[1] / 2 }}>
        <Text
          nativeID={layoutIntent("trunc")}
          numberOfLines={1}
          style={{ ...typeRole(t, "body", "semibold"), color: c.text }}
        >
          {name}
        </Text>
        {row.company ? (
          <Text
            nativeID={layoutIntent("trunc")}
            numberOfLines={1}
            style={{ ...typeRole(t, "support"), color: c.muted }}
          >
            {row.company}
          </Text>
        ) : null}
        <TopicChip topic={row.intention} />
      </View>
      <View style={{ alignItems: "flex-end", gap: t.space[1] }}>
        <Text style={{ ...typeRole(t, "caption"), color: c.muted }}>{whenLabel(row.captured_at, lang)}</Text>
        {row.notes ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[1] }}>
            <Icon name="chatbubble-outline" size={sizes(t).icon.sm} color={c.muted} alignTo="caption" />
            <Text style={{ ...typeRole(t, "caption"), color: c.muted }}>{tr("team.notes", { n: row.notes })}</Text>
          </View>
        ) : null}
      </View>
      <Icon name="chevron-forward" size={sizes(t).icon.md} color={c.muted} />
    </PressableBase>
  );
}
