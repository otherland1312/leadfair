// @relation(US-230, US-233, US-117, scope=file)
// Consent step (flow b, step 3; D18/D22 (3)). The default is staff-recorded:
// staff reads the DPO-published question in the visitor's language from a quote card and records the
// spoken answer with one tap (method `spoken`); the double opt-in e-mail starts server-side.
// "Show the visitor" opens the optional visitor screen (app/visitor/consent.tsx); "Privacy notice QR"
// opens the Art. 14 notice with a QR. Nothing internal (score, rating, type) is on this step any more:
// staff may turn the phone at any moment.
// The lead form renders this step through `useConsentState` + `consentStep`; the default
// export opens the same step on its own (`/lead/consent?id=<lead id>`).
import { useRef, useState, type ReactNode } from "react";
import { Alert, Text, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { Icon } from "../../src/components/Icon";
import type { Questionnaire } from "@leadfair/domain";
import { consentOf, type LeadRow, type LeadRepo } from "@leadfair/capture-core";
import { Screen } from "../../src/components/Screen";
import { Button } from "../../src/components/Button";
import { PressableBase } from "../../src/components/PressableBase";
import { Toast, type ToastModel } from "../../src/components/Toast";
import { useEvent, useLead } from "../../src/hooks";
import { useCore } from "../../src/session";
import { useI18n, type MessageKey } from "../../src/i18n";
import { haptic } from "../../src/haptics";
import { sizes, typeRole, useTheme, type Theme } from "../../src/theme";
import { NoticeSheet } from "../../src/consent/NoticeSheet";
import { wasShownNoAnswer } from "../../src/consent/session";
import { useConsentTexts, useOnline } from "../../src/consent/hooks";
import {
  answerMethod,
  answerOf,
  marketingPatch,
  setVisitorLanguage,
  shownWithoutAnswer,
  staffTap,
  type ConsentRecord,
} from "../../src/consent/record";
import {
  pinned,
  shownQuestion,
  shownText,
  visitorLangOf,
  VISITOR_LANGS,
  type ShownText,
  type VisitorLang,
} from "../../src/consent/texts";

const LANG_WORD: Record<VisitorLang, string> = { de: "Deutsch", en: "English" };

/** State the consent step keeps across renders. Call it unconditionally (the lead form renders the step conditionally). */
export function useConsentState() {
  const { lang } = useI18n();
  const [visitorLang, setVisitorLang] = useState<VisitorLang>(lang);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const { rows: texts, loaded } = useConsentTexts();
  const online = useOnline();
  // m5: the question + text staff started reading, per language; replaced only when staff take the update
  const pins = useRef<Partial<Record<VisitorLang, { q: ShownText; c: ShownText }>>>({});
  const [, bump] = useState(0);
  const repin = (l: VisitorLang, q: ShownText, c: ShownText) => {
    pins.current[l] = { q, c };
    bump((n) => n + 1);
  };
  return { visitorLang, setVisitorLang, noticeOpen, setNoticeOpen, texts, loaded, online, pins, repin };
}

export interface ConsentStepInput {
  t: Theme;
  tr: (k: MessageKey, p?: Record<string, string | number>) => string;
  repo: LeadRepo;
  lead: LeadRow;
  questionnaire: Questionnaire;
  // @relation(US-223, scope=range_start)
  /** kept for the lead form's call; the consent step no longer shows the score */
  requiredDone?: number;
  // @relation(US-223, scope=range_end)
  requiredTotal?: number;
  score?: number | string | null;
  state: ReturnType<typeof useConsentState>;
  setToast: (t: ToastModel) => void;
  /** local writes are never fire-and-forget (B1C-m7) */
  guard: (p: Promise<unknown>) => void;
  /** completion found missing required answers: show them */
  onIncomplete: () => void;
  /** m8: open the contact step at the e-mail field (the lead form passes it; else the form opens on its own) */
  onAddEmail?: () => void;
}

/** Header title, header right, dock (complete) and body of the consent step. */
export function consentStep(p: ConsentStepInput): {
  title: string;
  right: ReactNode;
  dock: ReactNode;
  body: ReactNode;
} {
  const { t, tr, repo, lead, questionnaire, state } = p;
  const c = t.color;
  const consent = consentOf(lead) as ConsentRecord | null;
  // the conversation's stored visitor language wins over this step's local pick (the visitor screen may have changed it)
  const vl = visitorLangOf(lead.visitor_language, state.visitorLang);
  const latestQ = shownQuestion(state.texts, vl);
  const latestC = shownText(state.texts, "marketing_email", vl);
  // m3: nothing is pinned (or asked) before the local texts are read
  const pin = state.loaded ? (state.pins.current[vl] ??= { q: latestQ, c: latestC }) : undefined;
  const pq = pinned(pin?.q, latestQ);
  const pc = pinned(pin?.c, latestC);
  if (pin && (pq.shown !== pin.q || pc.shown !== pin.c)) state.pins.current[vl] = { q: pq.shown, c: pc.shown };
  const question = pq.shown;
  const agreed = pc.shown;
  const updated = pq.updated || pc.updated;
  const notice = shownText(state.texts, "capture_notice", vl);
  const answer = answerOf(consent);
  const method = answerMethod(consent);
  const ready = state.loaded;

  const pickLang = (l: VisitorLang) => {
    if (l === vl) return;
    haptic("select");
    state.setVisitorLang(l);
    p.guard(setVisitorLanguage(repo, lead.id, l));
  };
  const write = (yes: boolean) => {
    // @relation(US-117, scope=range_start)
    // the stored versions + language are those of the question and text on screen at this tap
    p.guard(repo.patchConsent(lead.id, marketingPatch(yes, "spoken", agreed, new Date(), consent, question)));
    // @relation(US-117, scope=range_end)
    if (lead.visitor_language !== vl) p.guard(setVisitorLanguage(repo, lead.id, vl));
  };
  const record = (yes: boolean) => {
    const action = staffTap(consent, yes, question);
    if (action === "skip") return;
    if (action === "write") return write(yes);
    // m6: never silently overwrite the visitor's own answer
    Alert.alert(
      tr("consent.override.title"),
      tr("consent.override.body", { answer: tr(yes ? "consent.yes" : "consent.no") }),
      [
        { text: tr("consent.override.keep"), style: "cancel" },
        { text: tr("consent.override.change"), onPress: () => write(yes) },
      ],
    );
  };
  const withdraw = () => {
    haptic("select");
    write(false);
    p.setToast({ id: `withdrawn-${lead.id}`, kind: "info", title: tr("consent.withdrawn") });
  };
  const complete = async () => {
    const v = await repo.complete(lead.id, questionnaire);
    if (!v.canComplete) {
      haptic("warning");
      p.onIncomplete();
      return;
    }
    haptic("success");
    const sub =
      answer === "yes" ? (lead.email ? tr("consent.yes.note") : tr("consent.yes.noemail")) : tr("consent.noconsent");
    p.setToast({
      id: `complete-${lead.id}`,
      kind: "success",
      title: tr(state.online ? "consent.done.online" : "consent.done.offline"),
      sub,
    });
    // 1.2 s as in v0.1: its own feel token, not half the toast duration
    setTimeout(() => router.back(), t.timing.completeReturn);
  };

  const answerButton = (yes: boolean) => {
    const on = answer === (yes ? "yes" : "no");
    const label = tr(yes ? "consent.yes" : "consent.no");
    // m2: the chosen answer is brand-subtle with a check; only "Complete lead" is a filled brand surface
    return (
      <PressableBase
        testID={yes ? "consent-yes" : "consent-no"}
        size="booth"
        feedback="select"
        disabled={!ready}
        accessibilityRole="radio"
        accessibilityState={{ selected: on, checked: on, disabled: !ready }}
        accessibilityLabel={label}
        onPress={() => record(yes)}
        style={{
          flex: 1,
          flexDirection: "row",
          gap: t.space[2],
          alignItems: "center",
          justifyContent: "center",
          borderRadius: t.radius.md,
          borderWidth: on ? t.borderWidth.focus : t.borderWidth.control,
          borderColor: on ? c.brand : c.borderStrong,
          backgroundColor: on ? c.brandSubtle : c.surface,
        }}
      >
        {on ? (
          <Icon name="checkmark-circle" size={sizes(t).icon.md} color={c.brandText} alignTo={["body", "semibold"]} />
        ) : null}
        <Text style={{ ...typeRole(t, "body", "semibold"), color: on ? c.brandText : c.text }}>{label}</Text>
      </PressableBase>
    );
  };

  const note =
    answer === null
      ? shownWithoutAnswer(consent) || wasShownNoAnswer(lead.id)
        ? tr("consent.noanswer")
        : null
      : method === "visitor_screen"
        ? tr("consent.byvisitor")
        : answer === "yes"
          ? lead.email
            ? tr("consent.yes.note")
            : tr("consent.yes.noemail")
          : tr("consent.no.note");

  return {
    title: tr("consent.title"),
    right: null,
    dock: (
      <Button
        testID="lead-complete"
        label={tr("consent.complete")}
        icon="checkmark"
        onPress={() => void complete()}
        flex={1}
      />
    ),
    body: (
      <>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: t.space[2] }}>
          <Text style={{ ...typeRole(t, "support", "semibold"), color: c.muted, flexShrink: 1 }}>
            {tr("consent.ask")}
          </Text>
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={tr("consent.speaks")}
            style={{ flexDirection: "row", gap: t.space[1] }}
          >
            {VISITOR_LANGS.map((l) => {
              const on = l === vl;
              return (
                <PressableBase
                  key={l}
                  testID={`consent-lang-${l}`}
                  size="booth"
                  accessibilityRole="radio"
                  accessibilityState={{ selected: on, checked: on }}
                  accessibilityLabel={`${tr("consent.speaks")}: ${LANG_WORD[l]}`}
                  onPress={() => pickLang(l)}
                  style={{
                    justifyContent: "center",
                    paddingHorizontal: t.space[3],
                    borderRadius: t.radius.sm,
                    backgroundColor: on ? c.text : c.surfaceSunken,
                  }}
                >
                  <Text style={{ ...typeRole(t, "support", on ? "bold" : "regular"), color: on ? c.bg : c.text }}>
                    {LANG_WORD[l]}
                  </Text>
                </PressableBase>
              );
            })}
          </View>
        </View>
        <View
          testID="consent-quote"
          style={{
            gap: t.space[2],
            padding: t.space[4],
            borderRadius: t.radius.md,
            borderLeftWidth: t.borderWidth.focus,
            borderLeftColor: c.brand,
            backgroundColor: c.surfaceSunken,
          }}
        >
          <Text testID="consent-question" style={{ ...typeRole(t, "body", "semibold"), color: c.text }}>
            {ready ? question.body : ""}
          </Text>
          <Text style={{ ...typeRole(t, "label", "semibold"), color: c.muted }}>{tr("consent.agrees")}</Text>
          <Text testID="consent-wording" style={{ ...typeRole(t, "support"), color: c.text }}>
            {ready ? agreed.body : ""}
          </Text>
          {agreed.published ? (
            <Text testID="consent-version" style={{ ...typeRole(t, "caption"), color: c.muted }}>
              {tr("consent.version", { version: agreed.version })}
              {question.published ? "" : ` · ${tr("consent.question.std")}`}
            </Text>
          ) : (
            // m5: a booth-critical warning on its own subtle surface with an icon
            <View
              testID="consent-version"
              style={{
                flexDirection: "row",
                gap: t.space[2],
                alignItems: "center",
                padding: t.space[2],
                borderRadius: t.radius.sm,
                backgroundColor: c.warningSubtle,
              }}
            >
              <Icon name="warning" size={sizes(t).icon.sm} color={c.text} alignTo={["caption", "semibold"]} />
              <Text style={{ ...typeRole(t, "caption", "semibold"), color: c.text, flexShrink: 1 }}>
                {tr("consent.draft")}
              </Text>
            </View>
          )}
        </View>
        {updated ? (
          <View
            testID="consent-updated"
            style={{
              gap: t.space[2],
              padding: t.space[3],
              borderRadius: t.radius.md,
              backgroundColor: c.warningSubtle,
            }}
          >
            <Text style={{ ...typeRole(t, "support", "semibold"), color: c.text }}>{tr("consent.updated")}</Text>
            <Button
              testID="consent-repin"
              variant="secondary"
              size="min"
              label={tr("consent.updated.show")}
              onPress={() => state.repin(vl, latestQ, latestC)}
            />
          </View>
        ) : null}
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel={tr("consent.answer")}
          style={{ flexDirection: "row", gap: t.touch.gap }}
        >
          {answerButton(true)}
          {answerButton(false)}
        </View>
        {note ? (
          <Text
            testID="consent-note"
            accessibilityLiveRegion="polite"
            style={{ ...typeRole(t, "support"), color: c.text }}
          >
            {note}
          </Text>
        ) : null}
        {answer === "yes" && !lead.email ? (
          <Button
            testID="consent-add-email"
            variant="ghost"
            size="min"
            icon="mail-outline"
            label={tr("consent.addemail")}
            onPress={() => (p.onAddEmail ? p.onAddEmail() : router.push(`/lead/${lead.id}?step=0`))}
          />
        ) : null}
        {consent?.signature ? (
          <Text testID="consent-signed" style={{ ...typeRole(t, "support"), color: c.muted }}>
            {tr("consent.signed")}
          </Text>
        ) : null}
        <Button
          testID="consent-show"
          variant="secondary"
          icon="phone-portrait-outline"
          label={tr("consent.show")}
          disabled={!ready}
          onPress={() => router.push({ pathname: "/visitor/consent", params: { id: lead.id, lang: vl } })}
        />
        <Button
          testID="consent-notice"
          variant="ghost"
          size="min"
          icon="qr-code-outline"
          label={tr("consent.notice")}
          onPress={() => state.setNoticeOpen(true)}
        />
        {/* m7: after Complete a withdrawal is one tap here and says so */}
        {lead.completed_at && answer === "yes" ? (
          <Button
            testID="consent-withdraw"
            variant="danger-secondary"
            icon="close-circle-outline"
            label={tr("consent.withdraw")}
            onPress={withdraw}
          />
        ) : null}
        <NoticeSheet
          open={state.noticeOpen}
          onClose={() => state.setNoticeOpen(false)}
          notice={notice}
          staffHint={tr("consent.notice.nolink")}
        />
      </>
    ),
  };
}

/** `/lead/consent?id=…`: the consent step on its own screen (same UI as step 3 of the lead form). */
export default function ConsentScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { repo, eventId } = useCore();
  const lead = useLead(id);
  const { questionnaire } = useEvent(lead?.event_id ?? eventId);
  const { t: tr } = useI18n();
  const t = useTheme();
  const state = useConsentState();
  const [toast, setToast] = useState<ToastModel | null>(null);
  if (!lead || !questionnaire)
    return (
      <Screen title={tr("consent.title")} onBack={() => router.back()}>
        {null}
      </Screen>
    );
  const step = consentStep({
    t,
    tr,
    repo,
    lead,
    questionnaire,
    state,
    setToast,
    guard: (pr) =>
      void pr.catch((e: Error) => setToast({ kind: "error", title: tr("lead.savefailed", { reason: e.message }) })),
    onIncomplete: () => router.replace(`/lead/${lead.id}?step=1&errors=1`),
  });
  return (
    <Screen title={step.title} onBack={() => router.back()} right={step.right} dock={step.dock}>
      <View style={{ flex: 1 }}>
        <View style={{ padding: t.space[4], gap: t.space[5] }}>{step.body}</View>
        <Toast toast={toast} onDone={() => setToast(null)} />
      </View>
    </Screen>
  );
}
