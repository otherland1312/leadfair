// @relation(US-210, US-229, US-248, scope=file)
// The conversation's customer line (D36; a label, not a dialog: XG-CL-1; it never delays capture,
// XG-SP-2):
//   - ONE line that names the account and says who knows and how: "Customer Müller Hydraulik GmbH · Jonas
//     Weber knows (push)" / "· Petra Schulz was e-mailed" / "· not reachable" / "· is coming";
//   - a name-only match is a question, "Possible customer: Weber Pumpen AG?" with one tap "Yes, customer"
//     (POST /api/accounts/lead/:id/confirm; before the conversation synced the tap is kept and sent after sync);
//   - the account owner opening the alert sees "Your customer … · Nadine is talking to them" with one tap
//     "Call Nadine" (phone, else Teams:) and "I'm coming" (tells Nadine, adds a note). `act=call` / `act=coming`
//     from the push actions do it on arrival;
//   - an anchored match sets the contact type "customer" on the phone when nobody chose one;
//   - the line refreshes while the alert is on its way and when the phone is back online / in front.
// Online: the server's view of the synced conversation (or the company's match within the 3 s budget before it
// synced); offline or without an answer: the top-account cache (domain = customer, name only = possible).
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Text, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useQuery } from "@powersync/react-native";
import { kvGet, kvSet } from "@leadfair/capture-core";
import { useCore, useSession } from "../session";
import { useI18n } from "../i18n";
import { typeRole, useTheme } from "../theme";
import { Icon } from "../components/Icon";
import { Button } from "../components/Button";
import { PressableBase } from "../components/PressableBase";
import { accountLine, firstWord, searchCache, shouldSetCustomerType, type Label } from "./model";
import { onCacheChange, readCache } from "./useAccountCache";
import { setOpenConversation } from "../conversation/HandoverHost";
import { useTeamCache, colleagueFullName } from "../push/names";
import { isOnline } from "../conversation/service";

interface ServerView {
  status: "matched" | "possible" | "none" | "off";
  reason?: string | null;
  accountName: string | null;
  ownerName: string | null;
  keyAccount: boolean;
  alert?: "pending" | "notified" | "emailed" | "not_reachable" | "teams_paused" | "coming" | null;
  viewerIsOwner?: boolean;
  capturer?: { userId: string; name: string | null; phone?: string | null; teams?: string | null } | null;
  signalId?: string | null;
}

const MATCH_BUDGET_MS = 3_000;
const within = <T,>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);
const confirmKey = (leadId: string) => `accounts.confirm:${leadId}`;

export function AccountLine({ leadId, inset = true }: { leadId: string; inset?: boolean }) {
  const s = useSession();
  const core = useCore();
  const { t: tr } = useI18n();
  const t = useTheme();
  const c = t.color;
  const params = useLocalSearchParams<{ act?: string }>();
  const team = useTeamCache();
  // my own capture (leads) or a colleague's conversation of the team view (company only)
  const row = useQuery<{
    mine: number;
    event_id: string;
    company: string | null;
    email: string | null;
    website: string | null;
    contact_type: string | null;
    synced: string | null;
  }>(
    "SELECT 1 AS mine, event_id, company, email, website, contact_type, updated_at AS synced FROM leads WHERE id = ? UNION ALL SELECT 0, event_id, company, NULL, NULL, NULL, NULL FROM team_conversations WHERE id = ? LIMIT 1",
    [leadId, leadId],
  ).data[0];
  const [label, setLabel] = useState<Label | null>(null);
  const [view, setView] = useState<ServerView | null>(null);
  const [rev, setRev] = useState(0);
  const [coming, setComing] = useState<"idle" | "busy" | "done">("idle");
  const acted = useRef(false);
  useEffect(() => onCacheChange(() => setRev((x) => x + 1)), []);
  useEffect(() => {
    setOpenConversation(leadId);
    return () => setOpenConversation(null);
  }, [leadId]);
  // back in front or back online -> ask again
  useEffect(() => {
    const sub = AppState.addEventListener("change", (st) => st === "active" && setRev((x) => x + 1));
    let was = isOnline();
    const h = setInterval(() => {
      const now = isOnline();
      if (now && !was) setRev((x) => x + 1);
      was = now;
    }, 3_000);
    return () => (sub.remove(), clearInterval(h));
  }, []);

  useEffect(() => {
    if (!row || !s.local) return;
    let live = true;
    const keys = { company: row.company, email: row.email, website: row.website };
    let timer: ReturnType<typeof setTimeout> | null = null;
    void (async () => {
      const cached = searchCache(await readCache(s.local!, row.event_id), keys);
      if (live && cached) setLabel(cached);
      if (!s.api) return;
      // typing on the lead form saves as you type: ask the server only once the company / e-mail settled
      await new Promise<void>((r) => (timer = setTimeout(r, 700)));
      if (!live) return;
      const api = s.api;
      // the synced conversation's view (label + alert line); before the first sync: the company's match
      let v = await within(api.get<ServerView>(`/api/accounts/lead/${leadId}`), MATCH_BUDGET_MS);
      if (v && v.status === "none" && v.reason === "not_checked" && (keys.company || keys.email)) {
        const q = new URLSearchParams({
          event: row.event_id,
          ...(keys.company ? { company: keys.company } : {}),
          ...(keys.email ? { email: keys.email } : {}),
          ...(keys.website ? { website: keys.website } : {}),
        });
        v = await within(api.get<ServerView>(`/api/accounts/match?${q}`), MATCH_BUDGET_MS);
      }
      // a "Yes, customer" tapped before the conversation synced is sent now
      if (v?.status === "possible" && (await kvGet(s.local!, confirmKey(leadId)).catch(() => null))) {
        const r = await within(
          api.post<{ status: string }>(`/api/accounts/lead/${leadId}/confirm`, {}),
          MATCH_BUDGET_MS,
        );
        if (r?.status === "matched") {
          await kvSet(s.local!, confirmKey(leadId), null).catch(() => {});
          v = await within(api.get<ServerView>(`/api/accounts/lead/${leadId}`), MATCH_BUDGET_MS);
        }
      }
      if (!live || !v) return;
      setView(v);
      if ((v.status === "matched" || v.status === "possible") && v.accountName)
        setLabel({
          accountName: v.accountName,
          ownerName: v.ownerName,
          from: "server",
          possible: v.status === "possible",
        });
      else if (v.status === "none") setLabel(null);
    })();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [row?.event_id, row?.company, row?.email, row?.website, row?.synced, leadId, s.api, s.local, rev]);

  // the line follows the delivery (pending -> notified / e-mailed) and the sync of a fresh capture, for two minutes
  useEffect(() => {
    const waiting = view?.alert === "pending" || (view?.status === "none" && view.reason === "not_checked") || !view;
    if (!waiting || !s.api) return;
    const h = setInterval(() => setRev((x) => x + 1), 5_000);
    const stop = setTimeout(() => clearInterval(h), 120_000);
    return () => (clearInterval(h), clearTimeout(stop));
  }, [view?.alert, view?.status, view?.reason, s.api, !view]);

  // an anchored match makes my own capture a customer one on the phone too (the server stamps the same)
  useEffect(() => {
    if (!row?.mine || !core.repo || !shouldSetCustomerType(label, row.contact_type)) return;
    void core.repo.setContactType(leadId, "customer").catch(() => {});
  }, [label?.possible, label?.accountName, row?.mine, row?.contact_type, leadId]);

  const capturer =
    view?.viewerIsOwner && view.capturer ? (team.find((m) => m.userId === view.capturer!.userId) ?? null) : null;
  const capturerName = view?.capturer
    ? (colleagueFullName(team, view.capturer.userId, null) ?? view.capturer.name)
    : null;
  // the server names the capturer's own number / Teams address; the cached team list is the offline fallback
  const phone = view?.capturer?.phone ?? capturer?.phone ?? null;
  const teams = view?.capturer?.teams ?? capturer?.label ?? null;
  const callUrl =
    phone && /^\+[1-9][0-9]{6,14}$/.test(phone)
      ? `tel:${phone}`
      : teams && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(teams)
        ? `https://teams.microsoft.com/l/call/0/0?users=${encodeURIComponent(teams)}`
        : null;
  const sayComing = useCallback(async () => {
    if (!s.api || !view?.signalId) return;
    setComing("busy");
    const r = await within(s.api.post(`/api/signals/${view.signalId}/coming`, {}), 5_000);
    setComing(r ? "done" : "idle");
    if (r) setRev((x) => x + 1);
  }, [s.api, view?.signalId]);
  // the push actions ("Call" / "I'm coming") land here
  useEffect(() => {
    if (acted.current || !view?.viewerIsOwner) return;
    if (params.act === "call" && callUrl) {
      acted.current = true;
      void Linking.openURL(callUrl).catch(() => {});
    }
    if (params.act === "coming") {
      acted.current = true;
      setComing("done");
    }
  }, [params.act, view?.viewerIsOwner, callUrl]);

  if (!label) return null;
  const confirm = async () => {
    if (!s.local) return;
    setLabel({ ...label, possible: false });
    await kvSet(s.local, confirmKey(leadId), "1").catch(() => {});
    setRev((x) => x + 1);
  };
  const text = accountLine(
    {
      accountName: label.accountName,
      ownerName: label.ownerName,
      possible: label.possible,
      alert: view?.alert ?? null,
      viewerIsOwner: !!view?.viewerIsOwner,
      capturer: capturerName,
    },
    (k, p) => tr(k as never, p),
  );
  return (
    <View
      testID="account-line"
      style={{ paddingHorizontal: inset ? t.rhythm.insetScreen : 0, paddingVertical: t.space[1], gap: t.space[2] }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}>
        <Icon
          name="briefcase-outline"
          size={t.space[4]}
          color={label.possible ? c.muted : c.brandText}
          alignTo="caption"
        />
        <Text
          testID={label.possible ? "account-possible" : "account-label"}
          accessibilityLiveRegion="polite"
          numberOfLines={2}
          style={{
            ...typeRole(t, "caption", label.possible ? "regular" : "semibold"),
            color: label.possible ? c.muted : c.text,
            flex: 1,
          }}
        >
          {text}
        </Text>
        {label.possible ? (
          <PressableBase
            testID="account-confirm"
            size="booth"
            accessibilityLabel={tr("keyacc.confirm.a11y", { account: label.accountName })}
            onPress={() => void confirm()}
            style={{ justifyContent: "center" }}
          >
            <Text
              style={{ ...typeRole(t, "caption", "semibold"), color: c.brandText, textDecorationLine: "underline" }}
            >
              {tr("keyacc.confirm")}
            </Text>
          </PressableBase>
        ) : null}
      </View>
      {view?.viewerIsOwner && view.capturer ? (
        <View testID="account-owner-card" style={{ gap: t.space[1] }}>
          <View style={{ flexDirection: "row", gap: t.space[2] }}>
            {callUrl ? (
              <Button
                testID="account-call"
                icon="call-outline"
                size="min"
                flex={1}
                label={tr("keyacc.owner.call", { name: capturerName ?? tr("keyacc.colleague") })}
                onPress={() => void Linking.openURL(callUrl).catch(() => {})}
              />
            ) : null}
            <Button
              testID="account-coming"
              variant={callUrl ? "secondary" : "primary"}
              icon="walk-outline"
              size="min"
              flex={1}
              label={tr("keyacc.owner.coming")}
              disabled={coming !== "idle" || view.alert === "coming"}
              onPress={() => void sayComing()}
            />
          </View>
          {coming === "done" || view.alert === "coming" ? (
            <Text testID="account-coming-done" style={{ ...typeRole(t, "caption"), color: c.muted }}>
              {tr("keyacc.owner.coming.done", { name: firstWord(capturerName) ?? tr("keyacc.colleague") })}
            </Text>
          ) : !callUrl ? (
            <Text testID="account-nocontact" style={{ ...typeRole(t, "caption"), color: c.muted }}>
              {tr("keyacc.owner.nocontact", { name: capturerName ?? tr("keyacc.colleague") })}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
