// @relation(US-210a, US-208, US-209, US-216, scope=file)
// Conversation + chat note log (D21). Reached from the capture
// toast's "Add to Jonas's conversation", the return-visit picker's "Continue", the Team tab
//  and the lead. Header: person, company, topic chip, owner and time; never score, rating, type,
// consent or card image (team view columns only, D22). Bubbles newest at the bottom; the composer is pinned
// above the keyboard and focused when `focus=1`. Own entries: tap (or "⋯") -> Edit / Delete; edited entries
// say "edited". A legacy note (older app versions) is private to its author until shared.
// Params: id (a UUID, else nothing is shown), focus=1, kept=1 (the fresh capture stayed its own conversation).
// No header text is ever taken from a link: a colleague's conversation that has not synced yet
// is shown from what the hint / picker remembered in memory (fallback.ts); an unknown id gets no composer.
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useLocalSearchParams } from "expo-router";
import { Icon } from "../../src/components/Icon";
import { Screen } from "../../src/components/Screen";
import { NoteLog, type NoteEntry } from "../../src/components/NoteBubble";
import { BottomSheet, ConfirmSheet } from "../../src/components/BottomSheet";
import { Button } from "../../src/components/Button";
import { PressableBase } from "../../src/components/PressableBase";
import { useSession } from "../../src/session";
import { useI18n } from "../../src/i18n";
import { haptic } from "../../src/haptics";
import { sizes, typeRole, useTheme } from "../../src/theme";
import { Composer } from "../../src/conversation/Composer";
import { TopicChip } from "../../src/conversation/parts";
import { useConversationHeader, useNoteLog, useNoteRepo } from "../../src/conversation/hooks";
import { personLabel, privateLegacy, whenLabel, type LogEntry } from "../../src/conversation/model";
import { shareNote } from "../../src/conversation/service";
import { useKeyboardInset } from "../../src/conversation/useKeyboardInset";
import { isConversationId, knownConversation } from "../../src/conversation/fallback";
import { HandOverSheet, handoverTargets, useHandoverState, useTeamMembers } from "../../src/conversation/HandOver";
import { HelpSheet } from "../../src/conversation/Help";
import { ContactSheet } from "../../src/conversation/Contact";
import { markHandoverOpened, markMentionsOpened, useMentionedMe } from "../../src/conversation/HandoverHost";
import { useMe } from "../../src/conversation/hooks";
import { useQuery } from "@powersync/react-native";
import { AccountLine } from "../../src/accounts/AccountLine";

export default function Conversation() {
  const p = useLocalSearchParams<{ id: string; focus?: string; kept?: string }>();
  const id = isConversationId(p.id) ? p.id : "00000000-0000-0000-0000-000000000000";
  const s = useSession();
  const t = useTheme();
  const c = t.color;
  const { t: tr, lang } = useI18n();
  const [fallback] = useState(() => (isConversationId(p.id) ? knownConversation(p.id) : undefined));
  const head = useConversationHeader(id, fallback);
  const [sharedNow, setSharedNow] = useState(false);
  useEffect(() => {
    if (!sharedNow) return;
    const h = setTimeout(() => setSharedNow(false), 4000);
    return () => clearTimeout(h);
  }, [sharedNow]);
  const { entries, shared } = useNoteLog(id);
  const notes = useNoteRepo();
  const [menu, setMenu] = useState<LogEntry | null>(null);
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<LogEntry | null>(null);
  const [failed, setFailed] = useState(false);
  const legacy = privateLegacy(entries, shared);
  const kb = useKeyboardInset();
  // @relation(US-241, scope=range_start)
  // D30: hand to a colleague; the last hand-over to me ("X handed you this conversation")
  const me = useMe();
  // @relation(US-241, scope=range_end)
  const team =
    useQuery<{
      owner_user_id: string | null;
      handed_by_user_id: string | null;
      handed_by_label: string | null;
      handed_at: string | null;
    }>("SELECT owner_user_id, handed_by_user_id, handed_by_label, handed_at FROM team_conversations WHERE id = ?", [id])
      .data[0] ?? null;
  const handedToMe =
    !!team?.handed_at && !!me.userId && team.owner_user_id === me.userId && team.handed_by_user_id !== me.userId;
  const canHand = head.live && head.known && (head.own || (!!me.userId && team?.owner_user_id === me.userId));
  const [handOpen, setHandOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const teamMembers = useTeamMembers(head.eventId);
  const mentionables = useMemo(
    () => handoverTargets(teamMembers.members, me).map((m) => ({ id: m.userId, name: m.name })),
    [teamMembers.members, me],
  );
  const [handed, setHanded] = useState<string | null>(null);
  const hs = useHandoverState(id);
  useEffect(() => {
    if (handedToMe && s.local && team) void markHandoverOpened(s.local, me.userId, { id, handed_at: team.handed_at });
  }, [handedToMe, s.local, team, me.userId, id]);
  // @relation(US-246, scope=range_start)
  // Opening the conversation clears its "Mentioned you" entries
  const mentionedHere = useMentionedMe().filter((m) => m.lead_id === id);
  // @relation(US-246, scope=range_end)
  useEffect(() => {
    if (mentionedHere.length && s.local) void markMentionsOpened(s.local, me.userId, mentionedHere);
  }, [mentionedHere.length, s.local, me.userId]); // eslint-disable-line react-hooks/exhaustive-deps

  const guard = (job: Promise<unknown>): Promise<boolean> =>
    job.then(
      () => {
        setFailed(false);
        return true;
      },
      () => {
        haptic("error");
        setFailed(true);
        return false;
      },
    );
  const send = async (body: string, mentions: string[] = []): Promise<boolean> => {
    if (!notes) return false;
    if (editing) {
      // an edit keeps earlier mentions unless the author picked new ones (no second notification: same entry)
      const ok = await guard(notes.edit(editing.id, body, mentions.length ? mentions : undefined));
      if (ok) setEditing(null);
      return ok;
    }
    return guard(notes.add(id, body, mentions));
  };
  const onMore = (e: NoteEntry) => {
    const le = entries.find((x) => x.id === e.id);
    if (le?.own) setMenu(le);
  };

  const meta = [head.ownerLabel, head.capturedAt ? whenLabel(head.capturedAt, lang) : null].filter(Boolean).join(" · ");
  // @relation(US-210, US-229-AC4, scope=range_start)
  return (
    <Screen
      title={head.personName ?? tr("conversation.visitor")}
      subtitle={head.company ?? undefined}
      onBack={() => (router.canGoBack() ? router.back() : router.replace("/"))}
      right={
        // an entry to the team view I own, until the tab bar lists it
        <PressableBase
          testID="conversation-team"
          size="min"
          accessibilityRole="link"
          accessibilityLabel={tr("conversation.team")}
          onPress={() => router.push("/conversation/team")}
          style={{ flexDirection: "row", alignItems: "center", gap: t.space[1], paddingHorizontal: t.space[2] }}
        >
          <Icon name="people-outline" size={sizes(t).icon.md} color={c.brandText} alignTo={["support", "semibold"]} />
          <Text style={{ ...typeRole(t, "support", "semibold"), color: c.brandText }}>{tr("conversation.team")}</Text>
        </PressableBase>
      }
    >
      <View style={{ flex: 1, paddingBottom: kb }}>
        <View
          testID="conversation-header"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: t.space[2],
            paddingHorizontal: t.rhythm.insetScreen,
            paddingBottom: t.space[2],
            borderBottomWidth: t.borderWidth.hairline,
            borderBottomColor: c.border,
          }}
        >
          <TopicChip topic={head.topic} testID="conversation-topic" />
          <Text numberOfLines={1} style={{ ...typeRole(t, "support"), color: c.muted, flex: 1 }}>
            {meta}
          </Text>
          {head.own ? (
            <PressableBase
              testID="conversation-open-lead"
              size="min"
              accessibilityRole="link"
              accessibilityLabel={tr("conversation.open")}
              onPress={() => router.push(`/lead/${id}`)}
              style={{ justifyContent: "center" }}
            >
              <Text style={{ ...typeRole(t, "support", "semibold"), color: c.brandText }}>
                {tr("conversation.open")}
              </Text>
            </PressableBase>
          ) : null}
        </View>
        {/* D36: "Customer · owner: …" and "Account owner: … · notified" */}
        <AccountLine leadId={id} />

        {head.live && head.known ? (
          // D30: hand over, ask the team for help, call / message a colleague (from this conversation)
          <View
            testID="conversation-actions"
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: t.space[2],
              paddingHorizontal: t.rhythm.insetScreen,
              paddingVertical: t.space[1],
            }}
          >
            {canHand ? (
              <Button
                testID="conversation-handover"
                variant="ghost"
                size="min"
                icon="arrow-redo-outline"
                label={tr("handover.action")}
                onPress={() => setHandOpen(true)}
              />
            ) : null}
            {head.eventId ? (
              <Button
                testID="conversation-help"
                variant="ghost"
                size="min"
                icon="hand-left-outline"
                label={tr("help.action")}
                onPress={() => setHelpOpen(true)}
              />
            ) : null}
            {head.eventId ? (
              <Button
                testID="conversation-contact"
                variant="ghost"
                size="min"
                icon="call-outline"
                label={tr("contact.action")}
                onPress={() => setContactOpen(true)}
              />
            ) : null}
          </View>
        ) : null}
        {handedToMe ? (
          <View
            testID="conversation-handed"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: t.space[2],
              paddingHorizontal: t.rhythm.insetScreen,
              paddingVertical: t.space[1],
              backgroundColor: c.brandSubtle,
            }}
          >
            <Icon name="arrow-redo-outline" size={sizes(t).icon.sm} color={c.brandText} alignTo="caption" />
            <Text style={{ ...typeRole(t, "caption", "semibold"), color: c.text, flex: 1 }}>
              {tr("handover.handed", { name: personLabel(team?.handed_by_label) ?? tr("handover.notify.someone") })}
            </Text>
          </View>
        ) : null}
        {hs.pending || handed || hs.refused ? (
          <Text
            testID={
              hs.pending
                ? "conversation-handover-pending"
                : hs.refused && !handed
                  ? "conversation-handover-refused"
                  : "conversation-handover-done"
            }
            accessibilityLiveRegion="polite"
            style={{
              ...typeRole(t, "caption", "semibold"),
              color: hs.refused && !hs.pending && !handed ? c.danger : c.text,
              paddingHorizontal: t.rhythm.insetScreen,
              paddingVertical: t.space[1],
            }}
          >
            {hs.pending
              ? tr("handover.pending", { name: hs.pending.to_label ?? "" })
              : (handed ?? tr("handover.refused", { reason: hs.refused?.reason ?? "" }))}
          </Text>
        ) : null}
        {p.kept === "1" ? (
          <View
            testID="conversation-kept"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: t.space[2],
              paddingHorizontal: t.rhythm.insetScreen,
              paddingVertical: t.space[1],
              backgroundColor: c.surfaceSunken,
            }}
          >
            <Icon name="information-circle-outline" size={sizes(t).icon.sm} color={c.muted} alignTo="caption" />
            <Text style={{ ...typeRole(t, "caption"), color: c.text, flex: 1 }}>{tr("conversation.kept")}</Text>
          </View>
        ) : null}
        {!head.live ? (
          <View testID="conversation-gone" style={{ padding: t.space[6], alignItems: "center" }}>
            <Text style={{ ...typeRole(t, "support"), color: c.muted, textAlign: "center" }}>
              {head.known ? tr("conversation.gone") : tr("conversation.unknown")}
            </Text>
          </View>
        ) : (
          <>
            <View style={{ flex: 1 }}>
              <NoteLog entries={entries} meId="me" formatTime={(iso) => whenLabel(iso, lang)} onMore={onMore} />
            </View>
            {legacy ? (
              <View
                testID="note-private"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: t.space[2],
                  paddingHorizontal: t.rhythm.insetScreen,
                  paddingVertical: t.space[1],
                  backgroundColor: c.surfaceSunken,
                }}
              >
                <Icon name="lock-closed-outline" size={sizes(t).icon.sm} color={c.muted} />
                {/* names WHICH note is private (the DS bubble cannot be marked) */}
                <Text numberOfLines={2} style={{ ...typeRole(t, "caption"), color: c.text, flex: 1 }}>
                  {tr("note.private", {
                    excerpt: legacy.body.length > 40 ? `${legacy.body.slice(0, 40)}…` : legacy.body,
                  })}
                </Text>
                <PressableBase
                  testID="note-share"
                  size="min"
                  accessibilityLabel={tr("note.share")}
                  onPress={() =>
                    s.device && void guard(shareNote(s.device, legacy.id)).then((ok) => ok && setSharedNow(true))
                  }
                  style={{ justifyContent: "center" }}
                >
                  <Text style={{ ...typeRole(t, "caption", "semibold"), color: c.brandText }}>{tr("note.share")}</Text>
                </PressableBase>
              </View>
            ) : null}
            {sharedNow ? (
              <Text
                testID="note-shared"
                accessibilityLiveRegion="polite"
                style={{
                  ...typeRole(t, "caption", "semibold"),
                  color: c.text,
                  paddingHorizontal: t.rhythm.insetScreen,
                }}
              >
                {tr("note.shared")}
              </Text>
            ) : null}
            {failed ? (
              <Text
                testID="note-failed"
                accessibilityLiveRegion="polite"
                style={{
                  ...typeRole(t, "caption", "semibold"),
                  color: c.danger,
                  paddingHorizontal: t.rhythm.insetScreen,
                }}
              >
                {tr("note.failed")}
              </Text>
            ) : null}
            {/* edge-to-edge Android does not resize for the keyboard: the view pads itself (useKeyboardInset); without the keyboard the composer keeps the gesture bar free */}
            <SafeAreaView edges={kb ? [] : ["bottom"]} style={{ backgroundColor: c.surface }}>
              <Composer
                onSend={send}
                mentionables={mentionables}
                autoFocus={p.focus === "1"}
                editing={editing}
                onCancelEdit={() => setEditing(null)}
                footer={legacy ? tr("note.team.new") : tr("note.team")}
              />
            </SafeAreaView>
          </>
        )}
      </View>

      <HelpSheet open={helpOpen} onClose={() => setHelpOpen(false)} eventId={head.eventId} leadId={id} />
      <ContactSheet open={contactOpen} onClose={() => setContactOpen(false)} eventId={head.eventId} leadId={id} />
      <HandOverSheet
        open={handOpen}
        onClose={() => setHandOpen(false)}
        leadId={id}
        eventId={head.eventId}
        onDone={(name, offline) => setHanded(tr(offline ? "handover.done.offline" : "handover.done", { name }))}
      />
      <BottomSheet open={!!menu} onClose={() => setMenu(null)} title={tr("note.actions")} testID="note-menu">
        <Text numberOfLines={3} style={{ ...typeRole(t, "body"), color: c.text }}>
          {menu?.body ?? ""}
        </Text>
        <View style={{ flexDirection: "row", gap: t.space[3] }}>
          <Button
            testID="note-menu-delete"
            label={tr("note.delete")}
            variant="danger-secondary"
            flex={1}
            onPress={() => {
              setConfirmDelete(menu);
              setMenu(null);
            }}
          />
          <Button
            testID="note-menu-edit"
            label={tr("note.edit")}
            variant="secondary"
            icon="create-outline"
            flex={1}
            onPress={() => {
              if (menu) setEditing({ id: menu.id, body: menu.body });
              setMenu(null);
            }}
          />
        </View>
      </BottomSheet>
      <ConfirmSheet
        open={!!confirmDelete}
        title={tr("note.delete.title")}
        body={tr("note.delete.body")}
        confirmLabel={tr("note.delete.confirm")}
        cancelLabel={tr("note.cancel")}
        destructive
        testID="note-delete"
        onCancel={() => setConfirmDelete(null)}
        onConfirm={() => {
          const target = confirmDelete;
          setConfirmDelete(null);
          if (target && notes) {
            haptic("delete");
            if (editing?.id === target.id) setEditing(null);
            void guard(notes.remove(target.id));
          }
        }}
      />
    </Screen>
  );
  // @relation(US-210, US-229-AC4, scope=range_end)
}
