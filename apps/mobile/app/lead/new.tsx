// @relation(US-213, US-206, scope=file)
// New lead without a scan: `/lead/new` = "Type in": creates an empty manual lead and opens the
// lead form with the first name focused, 4 fields + "More fields", saving as you type. `/lead/new?mode=noscan`
// = "No scan": only what the visitor agrees to: company + interest chips, optionally name / e-mail
// typed by the visitor on a screen that shows no other lead (VisitorFrame). No image is stored, and there is
// no consent or notice step. The lead is created with the first input, so backing out leaves nothing.
import { useEffect, useRef, useState } from "react";
import { BackHandler, ScrollView, Text, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { answersOf, kvSet } from "@leadfair/capture-core";
import { Screen } from "../../src/components/Screen";
import { Button } from "../../src/components/Button";
import { Chip } from "../../src/components/Chip";
import { VisitorFrame } from "../../src/components/VisitorFrame";
import { Toast, ToastHost, type ToastModel } from "../../src/components/Toast";
import { useEvent, useLead } from "../../src/hooks";
import { useCore } from "../../src/session";
import { translate, useI18n, type Lang } from "../../src/i18n";
import { typeRole, useTheme } from "../../src/theme";
import { BoothField } from "../../src/reminders/BoothField";
import { interestQuestion } from "../../src/reminders/day";
import { noScanKey } from "../../src/reminders/hooks";
import { consentStep, useConsentState } from "./consent";

const NO_QUESTIONS = { id: "noscan", title: "", questions: [], scoreRules: [] } as never;

function TypeIn() {
  const { repo, eventId, label } = useCore();
  const t = useTheme();
  const started = useRef(false);
  useEffect(() => {
    if (!eventId || started.current) return;
    started.current = true;
    void repo
      .create({ eventId, source: "manual", capturedBy: label || "booth" })
      .then((id) => router.replace(`/lead/${id}?focus=1`));
  }, [repo, eventId, label]);
  // a blank frame for the few milliseconds of the local insert (no spinner, XG-SM-4)
  return <View style={{ flex: 1, backgroundColor: t.color.bg }} />;
}

function NoScan() {
  const { repo, eventId, label } = useCore();
  const { questionnaire } = useEvent(eventId);
  const { t: tr, lang } = useI18n();
  const t = useTheme();
  const c = t.color;
  const [id, setId] = useState<string | null>(null);
  const lead = useLead(id ?? "");
  const creating = useRef<Promise<string> | null>(null);
  const [visitor, setVisitor] = useState(false);
  // once the visitor gave a name or an e-mail there is a person: the privacy notice and consent follow
  const [consentMode, setConsentMode] = useState(false);
  const consentState = useConsentState();
  const saving = useRef(false);
  const [visitorLang, setVisitorLang] = useState<Lang>(lang);
  const [draft, setDraft] = useState({ company: "", firstName: "", lastName: "", email: "" });
  const [toast, setToast] = useState<ToastModel | null>(null);
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const guard = (p: Promise<unknown>) =>
    void p.catch((e: Error) => setToast({ kind: "error", title: tr("lead.savefailed", { reason: e.message }) }));
  const ensure = () => {
    if (!eventId) return Promise.reject(new Error("no event"));
    creating.current ??= repo.create({ eventId, source: "manual", capturedBy: label || "booth" }).then((x) => {
      setId(x);
      return x;
    });
    return creating.current;
  };
  const q = questionnaire ? interestQuestion(questionnaire.questions) : null;
  const answers = lead ? answersOf(lead) : {};
  const change = (k: keyof typeof draft, v: string) => {
    setDraft((d) => ({ ...d, [k]: v }));
    if (timers.current[k]) clearTimeout(timers.current[k]);
    timers.current[k] = setTimeout(() => guard(ensure().then((x) => repo.updateContact(x, { [k]: v }))), 400);
  };
  const pick = (o: string) => {
    if (!q) return;
    const cur = answers[q.id];
    const value =
      q.type === "multi"
        ? Array.isArray(cur) && cur.includes(o)
          ? cur.filter((x) => x !== o)
          : [...(Array.isArray(cur) ? cur : []), o]
        : cur === o
          ? null
          : o;
    guard(ensure().then((x) => repo.setAnswer(x, q.id, value)));
  };
  const save = async () => {
    // one save at a time (double tap, Save + system back)
    if (saving.current) return;
    saving.current = true;
    try {
      for (const h of Object.values(timers.current)) clearTimeout(h);
      if (!id && !draft.company && !draft.firstName && !draft.lastName && !draft.email) return router.back();
      const x = await ensure();
      await repo.updateContact(x, draft);
      // marked as a no-scan conversation (local marker until the contract carries one)
      await kvSet(repo.device.db, noScanKey(x), "1");
      if (draft.firstName || draft.lastName || draft.email) {
        // a person: the privacy notice + consent step (reused, not rebuilt) completes it
        setConsentMode(true);
        return;
      }
      // @relation(US-206-AC2, scope=range_start)
      // a conversation without a person: no consent or notice step; the questionnaire does not block it
      await repo.complete(x, NO_QUESTIONS);
      // @relation(US-206-AC2, scope=range_end)
      setToast({ id: "noscan-saved", kind: "success", title: tr("lead.noscan.saved") });
      setTimeout(() => router.back(), t.timing.completeReturn);
    } catch (e) {
      setToast({ kind: "error", title: tr("lead.savefailed", { reason: (e as Error).message }) });
    } finally {
      saving.current = false;
    }
  };
  const vt = (k: Parameters<typeof translate>[1]) => translate(visitorLang, k);
  // the system back saves too (a no-scan conversation never stays half-done in "Needs you")
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (visitor || consentMode) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      void saveRef.current();
      return true;
    });
    return () => sub.remove();
  }, [visitor, consentMode]);

  if (consentMode && lead && questionnaire) {
    const step = consentStep({
      t,
      tr,
      repo,
      lead,
      questionnaire: { ...questionnaire, questions: [] },
      requiredDone: 0,
      requiredTotal: 0,
      score: null,
      state: consentState,
      setToast,
      guard,
      onIncomplete: () => {},
    });
    return (
      <Screen title={step.title} onBack={() => setConsentMode(false)} right={step.right} dock={step.dock}>
        <ScrollView
          testID="noscan-consent"
          contentContainerStyle={{ padding: t.rhythm.insetScreen, gap: t.rhythm.stackSection }}
          keyboardShouldPersistTaps="handled"
        >
          {step.body}
        </ScrollView>
        <ToastHost bottom={t.space[3]}>
          <Toast toast={toast} onDone={() => setToast(null)} />
        </ToastHost>
      </Screen>
    );
  }
  if (visitor) {
    // @relation(US-206-AC3, scope=range_start)
    // the visitor holds the phone: their own two fields only, no other lead, no staff UI (B7)
    return (
      <VisitorFrame
        lang={visitorLang}
        onLang={setVisitorLang}
        onGiveBack={() => setVisitor(false)}
        testID="noscan-visitor"
      >
        <View style={{ gap: t.space[4] }}>
          <Text accessibilityRole="header" style={{ ...typeRole(t, "title", "bold"), color: c.text }}>
            {vt("lead.noscan.visitor.title")}
          </Text>
          <Text style={{ ...typeRole(t, "body"), color: c.muted }}>{vt("lead.noscan.visitor.sub")}</Text>
          <Text testID="noscan-visitor-notice" style={{ ...typeRole(t, "body"), color: c.text }}>
            {vt("lead.noscan.visitor.notice")}
          </Text>
          <BoothField
            testID="noscan-firstName"
            label={vt("field.firstName")}
            value={draft.firstName}
            onChange={(v) => change("firstName", v)}
            autoFocus
            autoCapitalize="words"
            maxLength={500}
          />
          <BoothField
            testID="noscan-lastName"
            label={vt("field.lastName")}
            value={draft.lastName}
            onChange={(v) => change("lastName", v)}
            autoCapitalize="words"
            maxLength={500}
          />
          <BoothField
            testID="noscan-email"
            label={vt("field.email")}
            value={draft.email}
            onChange={(v) => change("email", v)}
            keyboard="email-address"
            autoCapitalize="none"
            maxLength={500}
          />
        </View>
      </VisitorFrame>
    );
    // @relation(US-206-AC3, scope=range_end)
  }
  return (
    <Screen
      title={tr("lead.noscan.title")}
      subtitle={tr("lead.noscan.sub")}
      onBack={() => void save()}
      dock={
        <Button
          testID="noscan-save"
          label={tr("lead.noscan.done")}
          icon="checkmark"
          onPress={() => void save()}
          flex={1}
        />
      }
    >
      <ScrollView
        contentContainerStyle={{ padding: t.rhythm.insetScreen, gap: t.rhythm.stackSection }}
        keyboardShouldPersistTaps="handled"
      >
        <BoothField
          testID="noscan-company"
          label={tr("field.company")}
          value={draft.company}
          onChange={(v) => change("company", v)}
          autoFocus={!draft.company}
          autoCapitalize="words"
          maxLength={500}
        />
        {q ? (
          <View style={{ gap: t.space[2] }}>
            <Text style={{ ...typeRole(t, "support", "semibold"), color: c.text }}>
              {q.label || tr("lead.noscan.interest")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: t.touch.gap }}>
              {(q.options ?? []).map((o, k) => {
                const v = answers[q.id];
                return (
                  <Chip
                    key={o}
                    testID={`noscan-interest-${k}`}
                    label={o}
                    multi={q.type === "multi"}
                    selected={Array.isArray(v) ? v.includes(o) : v === o}
                    onPress={() => pick(o)}
                  />
                );
              })}
            </View>
          </View>
        ) : null}
        <Button
          testID="noscan-visitor-open"
          variant="secondary"
          icon="phone-portrait-outline"
          label={tr("lead.noscan.visitor")}
          onPress={() => setVisitor(true)}
        />
        {draft.firstName || draft.lastName || draft.email ? (
          <Text style={{ ...typeRole(t, "support"), color: c.muted }}>
            {[draft.firstName, draft.lastName, draft.email].filter(Boolean).join(" · ")}
          </Text>
        ) : null}
      </ScrollView>
      <ToastHost bottom={t.space[3]}>
        <Toast toast={toast} onDone={() => setToast(null)} />
      </ToastHost>
    </Screen>
  );
}

export default function NewLead() {
  const { mode } = useLocalSearchParams<{ mode?: string }>();
  return mode === "noscan" ? <NoScan /> : <TypeIn />;
}
