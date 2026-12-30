// @relation(US-248, US-248-AC5, US-248-AC6, scope=file)
// call, WhatsApp or Teams a colleague (from the Team tab strip or a conversation), and note the call.
// D36: Teams buttons use the member's Teams address from GET /api/sync/team-members: Teams call + Teams chat.
//   ContactButtons  the buttons for one colleague (contact.ts rules: workspace choice, own profile data, installed apps)
//   ContactSheet    from a conversation: pick a colleague, then a button; the contact is remembered for the call note
//   CallNoteHost    mounted at the root: back in the app after a contact from a conversation -> "Note about the call
//                   with X?" (type or dictate with the keyboard's microphone; Skip in one tap) -> a note entry
//                   "Call with X · start · approx. duration" + text; then promises in it are PROPOSED as tasks (online,
//                   EU AI route) and only created when the user taps "Add task".
// Never records or reads a call; no call-log permission.
import { useEffect, useMemo, useRef, useState } from "react";
import { AppState, Linking, Platform, Text, View } from "react-native";
import { NoteRepo } from "@leadfair/capture-core";
import { BottomSheet } from "../components/BottomSheet";
import { Button } from "../components/Button";
import { TextField } from "../components/TextField";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import { haptic } from "../haptics";
import { typeRole, useTheme } from "../theme";
import { MemberStrip } from "./MemberStrip";
import { useMe } from "./hooks";
import { handoverTargets, useTeamMembers } from "./HandOver";
import { isOnline } from "./service";
import {
  callNoteBody,
  contactLinks,
  noteTitleKey,
  shouldAskNote,
  teamsOpensInBrowser,
  type ContactKind,
  type PendingContact,
} from "./contact";
import type { TeamMember } from "./model";

let pending: PendingContact | null = null;

/** whether Teams / WhatsApp are installed (Android 11+: package visibility <queries>, iOS: LSApplicationQueriesSchemes) */
function useInstalled() {
  const [v, setV] = useState({ teams: false, whatsapp: false });
  useEffect(() => {
    let live = true;
    void Promise.all([
      Linking.canOpenURL("msteams://").catch(() => false),
      Linking.canOpenURL("whatsapp://send").catch(() => false),
    ]).then(([teams, whatsapp]) => live && setV({ teams, whatsapp }));
    return () => {
      live = false;
    };
  }, []);
  return v;
}

export function ContactButtons(p: {
  member: TeamMember & { name: string; teamsAddress?: string | null };
  buttons: readonly ContactKind[];
  leadId?: string | null;
  testID?: string;
  onOpened?: () => void;
}) {
  const { t: tr } = useI18n();
  const t = useTheme();
  const installed = useInstalled();
  const links = contactLinks(p.member, { buttons: p.buttons, installed });
  // A2U-17: "Teams call" starts an audio call: phone icon, not a camera
  const icon: Record<ContactKind, "call-outline" | "logo-whatsapp" | "chatbubbles-outline"> = {
    phone: "call-outline",
    whatsapp: "logo-whatsapp",
    teams: "call-outline",
    teams_chat: "chatbubbles-outline",
  };
  // @relation(US-248-AC6, scope=range_start)
  // D36: "Teams call" and "Teams chat" side by side (both open the Teams app, otherwise the browser)
  const label = (k: ContactKind) =>
    k === "teams" ? tr("teams.call") : k === "teams_chat" ? tr("teams.chat") : tr(`contact.${k}` as "contact.phone");
  // @relation(US-248-AC6, scope=range_end)
  if (!links.length)
    return (
      <View style={{ gap: t.space[1] }}>
        <Text testID={`${p.testID ?? "contact"}-none`} style={{ ...typeRole(t, "caption"), color: t.color.muted }}>
          {tr("contact.none", { name: p.member.name })}
        </Text>
        {/* A2U-20: who can fix it */}
        <Text testID={`${p.testID ?? "contact"}-none-hint`} style={{ ...typeRole(t, "caption"), color: t.color.muted }}>
          {tr("teams.noneHint", { name: p.member.name })}
        </Text>
      </View>
    );
  return (
    <View style={{ gap: t.space[1] }}>
      <View testID={p.testID ?? "contact"} style={{ flexDirection: "row", flexWrap: "wrap", gap: t.space[2] }}>
        {links.map((l) => (
          <Button
            key={l.kind}
            testID={`${p.testID ?? "contact"}-${l.kind}`}
            variant="secondary"
            size="min"
            icon={icon[l.kind]}
            label={label(l.kind)}
            onPress={() => {
              if (p.leadId) pending = { leadId: p.leadId, name: p.member.name, kind: l.kind, startedAt: Date.now() };
              p.onOpened?.();
              void Linking.openURL(l.url).catch(() => {
                pending = null;
              });
            }}
          />
        ))}
      </View>
      {teamsOpensInBrowser(links, installed) ? (
        <Text testID={`${p.testID ?? "contact"}-browser`} style={{ ...typeRole(t, "caption"), color: t.color.muted }}>
          {tr("teams.browser")}
        </Text>
      ) : null}
    </View>
  );
}

export function ContactSheet(p: { open: boolean; onClose: () => void; eventId: string | null; leadId: string }) {
  const { t: tr } = useI18n();
  const me = useMe();
  const team = useTeamMembers(p.eventId);
  const targets = useMemo(() => handoverTargets(team.members, me), [team.members, me]);
  const [pick, setPick] = useState<string | null>(null);
  useEffect(() => {
    if (!p.open) setPick(null);
  }, [p.open]);
  const m = team.members.find((x) => x.userId === pick);
  const name = targets.find((x) => x.key === pick)?.name ?? "";
  return (
    <BottomSheet open={p.open} onClose={p.onClose} title={tr("contact.title")} testID="contact-sheet">
      <MemberStrip
        testID="contact-strip"
        prefix="contact-member"
        inset={0}
        entries={targets}
        selected={pick}
        onPress={(e) => setPick(e.key)}
        actionLabel={(n) => tr("contact.member", { name: n })}
      />
      {m ? (
        <ContactButtons
          testID="contact-sheet-buttons"
          member={{ ...m, name }}
          buttons={team.contactButtons ?? ["phone", "teams"]}
          leadId={p.leadId}
          onOpened={p.onClose}
        />
      ) : null}
    </BottomSheet>
  );
}

interface Proposal {
  text: string;
  dueOn: string | null;
}

export function CallNoteHost() {
  const s = useSession();
  const t = useTheme();
  const c = t.color;
  const { t: tr, lang } = useI18n();
  const [ask, setAsk] = useState<{ p: PendingContact; backAt: number } | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [proposals, setProposals] = useState<{
    leadId: string;
    noteId: string;
    items: Proposal[];
    added: Set<number>;
  } | null>(null);
  const last = useRef(AppState.currentState);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      const back = last.current !== "active" && next === "active";
      last.current = next;
      if (back && shouldAskNote(pending, Date.now())) setAsk({ p: pending!, backAt: Date.now() });
      if (back) pending = null;
    });
    return () => sub.remove();
  }, []);
  const close = () => {
    setAsk(null);
    setText("");
  };
  const save = async () => {
    if (!ask || !s.device || !text.trim()) return;
    setBusy(true);
    try {
      const body = callNoteBody(ask.p, ask.backAt, text, {
        head: (k, v) =>
          k === "teams_chat"
            ? tr("teams.chatHead", { name: v.name, time: v.time, min: v.min })
            : tr(`call.head.${k}` as "call.head.phone", { name: v.name, time: v.time, min: v.min }),
        time: (ms) => new Date(ms).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" }),
      });
      const noteId = await new NoteRepo(s.device, { authorLabel: s.label || undefined }).add(ask.p.leadId, body);
      haptic("noteSent");
      const leadId = ask.p.leadId;
      close();
      // @relation(US-248-AC3, scope=range_start)
      // Promises in the note are proposed (online only); nothing is created without a tap
      if (s.api && isOnline()) {
        const r = await s.api
          .post<{ proposals: Proposal[] }>("/api/notes/promises", { leadId, text: body, lang })
          .catch(() => null);
        if (r?.proposals.length) setProposals({ leadId, noteId, items: r.proposals, added: new Set() });
      }
      // @relation(US-248-AC3, scope=range_end)
    } finally {
      setBusy(false);
    }
  };
  const add = async (i: number) => {
    if (!proposals || !s.api) return;
    const it = proposals.items[i]!;
    await s.api
      .post(`/api/leads/${proposals.leadId}/tasks`, { text: it.text, dueOn: it.dueOn, noteId: proposals.noteId })
      .then(
        () => setProposals((cur) => (cur ? { ...cur, added: new Set([...cur.added, i]) } : cur)),
        () => haptic("error"),
      );
  };
  return (
    <>
      <BottomSheet
        open={!!ask}
        onClose={close}
        title={ask ? tr(noteTitleKey(ask.p.kind), { name: ask.p.name }) : ""}
        testID="call-note"
      >
        <TextField
          testID="call-note-text"
          label={tr("call.label")}
          placeholder={tr("call.placeholder")}
          value={text}
          onChange={setText}
          multiline
          maxLength={4000}
          autoCapitalize="sentences"
        />
        <Text style={{ ...typeRole(t, "caption"), color: c.muted }}>
          {tr(Platform.OS === "ios" ? "call.dictate.ios" : "call.dictate")}
        </Text>
        <View style={{ flexDirection: "row", gap: t.space[3] }}>
          <Button testID="call-note-skip" label={tr("call.skip")} variant="secondary" flex={1} onPress={close} />
          <Button
            testID="call-note-save"
            label={tr("call.save")}
            disabled={!text.trim()}
            loading={busy}
            flex={1}
            onPress={() => void save()}
          />
        </View>
      </BottomSheet>
      <BottomSheet open={!!proposals} onClose={() => setProposals(null)} title={tr("call.tasks")} testID="call-tasks">
        <Text style={{ ...typeRole(t, "support"), color: c.muted }}>{tr("call.tasks.sub")}</Text>
        {proposals?.items.map((it, i) => (
          <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}>
            <Text style={{ ...typeRole(t, "body"), color: c.text, flex: 1 }}>
              {[it.text, it.dueOn].filter(Boolean).join(" · ")}
            </Text>
            {proposals.added.has(i) ? (
              <Text testID={`call-task-added-${i}`} style={{ ...typeRole(t, "caption", "semibold"), color: c.text }}>
                {tr("call.task.added")}
              </Text>
            ) : (
              <Button
                testID={`call-task-add-${i}`}
                variant="secondary"
                size="min"
                label={tr("call.task.add")}
                onPress={() => void add(i)}
              />
            )}
          </View>
        ))}
        <Button
          testID="call-tasks-done"
          label={tr("call.tasks.done")}
          variant="ghost"
          onPress={() => setProposals(null)}
        />
      </BottomSheet>
    </>
  );
}
