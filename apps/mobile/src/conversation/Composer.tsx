// @relation(US-209-AC1, US-210a-AC1, scope=file)
// Note composer of the conversation screen: the DS NoteComposer look (note-log.md: multiline field with OS
// dictation, radius `bubble`, 56 dp round send button, haptic `feedback.note-sent`) plus what need and the DS component does not offer yet: the input focused on
// arrival, and an edit mode for own entries ("Editing your note" + Cancel, the send button saves).
import { useEffect, useRef, useState } from "react";
import { Text, TextInput, View, type TextInputInstance } from "react-native";
import { Icon } from "../components/Icon";
import { NOTE_MAX_CHARS } from "@leadfair/domain";
import { sizes, typeRole, useTheme } from "../theme";
import { useI18n } from "../i18n";
import { PressableBase } from "../components/PressableBase";
import { Avatar } from "./parts";
import { insertMention, mentionCandidates, mentionIdsIn, mentionQuery, type Mentionable } from "./mentions";

export function Composer({
  onSend,
  autoFocus,
  editing,
  onCancelEdit,
  footer,
  mentionables = [],
  testID = "note-composer",
}: {
  /** resolves true when the write succeeded: only then is the field cleared; with the mentioned ids */
  onSend: (body: string, mentions: string[]) => Promise<boolean>;
  // @relation(US-246, scope=range_start)
  /** The event team for "@" (me excluded) */
  mentionables?: readonly Mentionable[];
  // @relation(US-246, scope=range_end)
  autoFocus?: boolean;
  /** an own entry being edited: its text is loaded, send = save */
  editing?: { id: string; body: string } | null;
  onCancelEdit?: () => void;
  /** one quiet line under the field (who sees the notes) */
  footer?: string;
  testID?: string;
}) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const c = t.color;
  const [body, setBody] = useState("");
  const [focus, setFocus] = useState(false);
  const [picked, setPicked] = useState<Mentionable[]>([]);
  const q = mentionables.length ? mentionQuery(body) : null;
  const candidates = q === null ? [] : mentionCandidates(mentionables, q);
  const input = useRef<TextInputInstance>(null);
  // a half-typed new note survives an edit of an older one
  const draft = useRef("");
  const wasEditing = useRef(false);
  useEffect(() => {
    if (editing) {
      if (!wasEditing.current) draft.current = body;
      wasEditing.current = true;
      setBody(editing.body);
      input.current?.focus();
    } else if (wasEditing.current) {
      wasEditing.current = false;
      setBody(draft.current);
      draft.current = "";
    }
  }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!autoFocus) return;
    // after the screen transition, so the keyboard opens with the composer above it
    const h = setTimeout(() => input.current?.focus(), t.motion.duration.base);
    return () => clearTimeout(h);
  }, [autoFocus, t.motion.duration.base]);
  const empty = !body.trim();
  const send = () => {
    if (empty) return;
    const text = body.trim();
    const editingNow = !!editing;
    void onSend(text, mentionIdsIn(text, picked)).then((ok) => {
      // a failed write keeps the text; a finished edit gives the draft back (via the editing effect)
      if (ok && !editingNow) {
        setBody((cur) => (cur.trim() === text ? "" : cur));
        setPicked([]);
      }
    });
  };
  // @relation(US-246, scope=range_start)
  return (
    <View
      testID={testID}
      style={{
        backgroundColor: c.surface,
        borderTopWidth: t.borderWidth.hairline,
        borderTopColor: c.border,
        paddingHorizontal: t.space[3],
        paddingTop: t.space[2],
        paddingBottom: t.space[3],
        gap: t.space[1],
      }}
    >
      {editing ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}>
          <Icon name="create-outline" size={sizes(t).icon.sm} color={c.muted} alignTo={["caption", "semibold"]} />
          <Text style={{ ...typeRole(t, "caption", "semibold"), color: c.muted, flex: 1 }}>{tr("note.editing")}</Text>
          <PressableBase
            testID={`${testID}-cancel`}
            size="min"
            accessibilityLabel={tr("note.cancel")}
            onPress={() => onCancelEdit?.()}
            style={{ justifyContent: "center", paddingHorizontal: t.space[2] }}
          >
            <Text style={{ ...typeRole(t, "caption", "semibold"), color: c.brandText }}>{tr("note.cancel")}</Text>
          </PressableBase>
        </View>
      ) : null}
      {candidates.length ? (
        // The event team while typing "@…"; a tap writes "@Name " and remembers the colleague
        <View
          testID={`${testID}-mentions`}
          accessibilityRole="menu"
          style={{ flexDirection: "row", flexWrap: "wrap", gap: t.space[1] }}
        >
          {candidates.map((m) => (
            <PressableBase
              key={m.id}
              testID={`${testID}-mention-${m.id}`}
              size="min"
              accessibilityRole="menuitem"
              accessibilityLabel={tr("mention.pick", { name: m.name })}
              onPress={() => {
                setBody((b) => insertMention(b, m.name));
                setPicked((p) => (p.some((x) => x.id === m.id) ? p : [...p, m]));
                input.current?.focus();
              }}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: t.space[2],
                paddingLeft: t.space[1],
                paddingRight: t.space[3],
                borderRadius: t.radius.pill,
                borderWidth: t.borderWidth.hairline,
                borderColor: c.border,
                backgroundColor: c.brandSubtle,
              }}
            >
              {/* the colleague's photo, else initials */}
              <Avatar name={m.name} userId={m.id} testID={`${testID}-mention-${m.id}-avatar`} />
              <Text style={{ ...typeRole(t, "caption", "semibold"), color: c.brandText }}>@{m.name}</Text>
            </PressableBase>
          ))}
        </View>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: t.space[2] }}>
        <TextInput
          ref={input}
          testID={`${testID}-input`}
          value={body}
          onChangeText={setBody}
          onFocus={() => setFocus(true)}
          onBlur={() => setFocus(false)}
          placeholder={tr("ds.note.placeholder")}
          placeholderTextColor={c.muted}
          multiline
          maxLength={NOTE_MAX_CHARS}
          accessibilityLabel={editing ? tr("note.editing") : tr("ds.note.placeholder")}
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
          accessibilityLabel={editing ? tr("note.save") : tr("ds.note.send")}
          onPress={send}
          style={{
            width: t.touch.booth,
            height: t.touch.booth,
            borderRadius: t.touch.booth / 2,
            backgroundColor: empty ? c.surfaceSunken : c.brand,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name={editing ? "checkmark" : "arrow-up"} size={sizes(t).icon.lg} color={empty ? c.muted : c.onBrand} />
        </PressableBase>
      </View>
      {footer && !editing ? (
        <Text
          testID={`${testID}-footer`}
          style={{ ...typeRole(t, "caption"), color: c.muted, paddingHorizontal: t.space[2] }}
        >
          {footer}
        </Text>
      ) : null}
    </View>
  );
  // @relation(US-246, scope=range_end)
}
