// @relation(US-210a, scope=file)
// Note log (note-log.md): chat bubbles, newest at the bottom. Own entries right in `bubble-own`,
// colleagues' left in `bubble-other` with initials + name on the first bubble of a run and the time under
// the last. Written offline: a small clock until synced, then a check (never a spinner). Own entries: a
// "⋯" button (twin of long-press) opens Edit / Delete. Edited entries say "edited".
import { useEffect, useRef, useState } from "react";
import { FlatList, Text, TextInput, View } from "react-native";
import { Icon } from "./Icon";
import { typeRole, sizes, useTheme } from "../theme";
import { useI18n } from "../i18n";
import { PressableBase } from "./PressableBase";
import { MemberAvatar } from "./MemberAvatar";
import { noteRuns, type NoteBubbleModel, type NoteEntry } from "./model/notes";

export type { NoteEntry, NoteBubbleModel };

export function NoteBubble({ m, time, onMore }: { m: NoteBubbleModel; time: string; onMore?: (e: NoteEntry) => void }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const c = t.color;
  const s = sizes(t);
  const e = m.entry;
  const bg = m.own ? c.bubbleOwn : c.bubbleOther;
  const fg = m.own ? c.onBubbleOwn : c.onBubbleOther;
  const tail = t.radius.bubbleTail;
  return (
    <View
      testID={`note-${e.id}`}
      style={{
        flexDirection: "row",
        justifyContent: m.own ? "flex-end" : "flex-start",
        gap: t.space[2],
        marginTop: m.firstOfRun ? t.space[3] : t.space[1],
      }}
    >
      {!m.own ? (
        <View style={{ width: s.avatarSm }}>
          {m.firstOfRun ? (
            // the colleague's photo (cached) or initials; authorId is the user id (or the login label of a legacy entry)
            <MemberAvatar name={e.authorName} userId={e.authorId} label={e.authorId} size="sm" />
          ) : null}
        </View>
      ) : null}
      <View
        style={{ maxWidth: `${s.bubbleMax * 100}%`, gap: t.space[1], alignItems: m.own ? "flex-end" : "flex-start" }}
      >
        {!m.own && m.firstOfRun ? (
          <Text style={{ ...typeRole(t, "caption", "semibold"), color: c.muted }}>{e.authorName}</Text>
        ) : null}
        <PressableBase
          // a tappable (own) one-line bubble is at least the 48 dp touch minimum (device layout check)
          size={m.own && onMore ? "min" : "none"}
          pressed="none"
          testID={`note-${e.id}-bubble`}
          accessibilityRole={m.own && onMore ? "button" : "text"}
          accessibilityLabel={`${e.authorName}: ${e.body}${e.editedAt ? `, ${tr("ds.note.edited")}` : ""}${m.own && e.pending ? `, ${tr("ds.note.pending")}` : ""}`}
          accessibilityHint={m.own && onMore ? tr("ds.note.more") : undefined}
          accessibilityActions={m.own && onMore ? [{ name: "activate", label: tr("ds.note.more") }] : undefined}
          onAccessibilityAction={m.own && onMore ? () => onMore(e) : undefined}
          // every own bubble opens Edit / Delete with a tap (button twin of the long-press)
          onPress={m.own && onMore ? () => onMore(e) : undefined}
          onLongPress={m.own && onMore ? () => onMore(e) : undefined}
          style={{
            backgroundColor: bg,
            paddingHorizontal: t.space[3],
            paddingVertical: t.space[2],
            justifyContent: "center",
            borderRadius: t.radius.bubble,
            borderBottomRightRadius: m.own && m.lastOfRun ? tail : t.radius.bubble,
            borderBottomLeftRadius: !m.own && m.lastOfRun ? tail : t.radius.bubble,
          }}
        >
          <Text style={{ ...typeRole(t, "body"), color: fg }}>{e.body}</Text>
        </PressableBase>
        {!m.lastOfRun && (e.editedAt || (m.own && e.pending)) ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[1] }}>
            {e.editedAt ? (
              <Text style={{ ...typeRole(t, "caption"), color: c.muted }}>{tr("ds.note.edited")}</Text>
            ) : null}
            {m.own && e.pending ? (
              <Icon
                testID={`note-${e.id}-pending`}
                accessibilityLabel={tr("ds.note.pending")}
                name="time-outline"
                size={s.icon.sm}
                color={c.muted}
                alignTo="caption"
              />
            ) : null}
          </View>
        ) : null}
        {m.lastOfRun ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[1] }}>
            <Text style={{ ...typeRole(t, "caption"), color: c.muted }}>
              {time}
              {e.editedAt ? ` · ${tr("ds.note.edited")}` : ""}
            </Text>
            {m.own ? (
              <Icon
                testID={e.pending ? `note-${e.id}-pending` : `note-${e.id}-synced`}
                accessibilityLabel={e.pending ? tr("ds.note.pending") : tr("ds.note.synced")}
                name={e.pending ? "time-outline" : "checkmark"}
                size={s.icon.sm}
                color={c.muted}
              />
            ) : null}
            {m.own && onMore ? (
              <PressableBase
                testID={`note-${e.id}-more`}
                size="booth"
                accessibilityLabel={tr("ds.note.more")}
                onPress={() => onMore(e)}
                style={{ alignItems: "center", justifyContent: "center" }}
              >
                <Icon name="ellipsis-horizontal" size={s.icon.md} color={c.muted} />
              </PressableBase>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** The log: bubbles in time order, auto-scrolls to the latest entry. */
export function NoteLog({
  entries,
  meId,
  formatTime,
  onMore,
  testID = "note-log",
}: {
  entries: NoteEntry[];
  meId: string;
  formatTime: (iso: string) => string;
  onMore?: (e: NoteEntry) => void;
  testID?: string;
}) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const list = useRef<FlatList<NoteBubbleModel>>(null);
  const runs = noteRuns(entries, meId);
  useEffect(() => {
    list.current?.scrollToEnd({ animated: true });
  }, [runs.length]);
  if (!runs.length) {
    return (
      <View testID={`${testID}-empty`} style={{ padding: t.space[6], alignItems: "center" }}>
        <Text style={{ ...typeRole(t, "support"), color: t.color.muted, textAlign: "center" }}>
          {tr("ds.note.empty")}
        </Text>
      </View>
    );
  }
  return (
    <FlatList
      ref={list}
      testID={testID}
      data={runs}
      keyExtractor={(m) => m.entry.id}
      contentContainerStyle={{ padding: t.space[4] }}
      renderItem={({ item }) => <NoteBubble m={item} time={formatTime(item.entry.at)} onMore={onMore} />}
    />
  );
}

/** Composer pinned above the keyboard: text field (OS keyboard dictation) + 56 dp send button. */
export function NoteComposer({
  onSend,
  initial = "",
  testID = "note-composer",
}: {
  onSend: (body: string) => void;
  initial?: string;
  testID?: string;
}) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const c = t.color;
  const [body, setBody] = useState(initial);
  const [focus, setFocus] = useState(false);
  const empty = !body.trim();
  return (
    <View
      testID={testID}
      style={{
        flexDirection: "row",
        alignItems: "flex-end",
        gap: t.space[2],
        padding: t.space[3],
        backgroundColor: c.surface,
        borderTopWidth: t.borderWidth.hairline,
        borderTopColor: c.border,
      }}
    >
      <TextInput
        testID={`${testID}-input`}
        value={body}
        onChangeText={setBody}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
        placeholder={tr("ds.note.placeholder")}
        placeholderTextColor={c.muted}
        multiline
        maxLength={5000}
        accessibilityLabel={tr("ds.note.placeholder")}
        style={{
          flex: 1,
          minHeight: t.touch.booth,
          maxHeight: t.touch.booth * 3,
          paddingHorizontal: t.space[4],
          paddingVertical: t.space[3],
          borderRadius: t.radius.bubble,
          borderWidth: focus ? t.borderWidth.focus : t.borderWidth.control,
          borderColor: focus ? c.brand : c.borderStrong,
          backgroundColor: c.surface,
          color: c.text,
          ...typeRole(t, "body"),
        }}
      />
      <PressableBase
        testID={`${testID}-send`}
        size="booth"
        feedback="noteSent"
        disabled={empty}
        accessibilityLabel={tr("ds.note.send")}
        onPress={() => {
          if (empty) return;
          onSend(body.trim());
          setBody("");
        }}
        style={{
          width: t.touch.booth,
          height: t.touch.booth,
          borderRadius: t.touch.booth / 2,
          backgroundColor: empty ? c.surfaceSunken : c.brand,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name="arrow-up" size={sizes(t).icon.lg} color={empty ? c.muted : c.onBrand} />
      </PressableBase>
    </View>
  );
}
