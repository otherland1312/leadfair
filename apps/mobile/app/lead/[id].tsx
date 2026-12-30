// @relation(US-219-AC1, US-218-AC1, US-223, US-213, US-222, REQ-F-036, REQ-F-012, REQ-F-011, US-205, scope=file)
// Lead form (flow b): Contact -> Questions -> Consent with a progress bar; every change is written to
// the local store at once (draft is automatic, survives an app kill). The A/B/C rating with neutral captions and,
// next to it, the contact-type chip are the first item of the last staff step, right before Complete (D24, D27;
// never on the consent step the visitor may see), with a one-line hint on first
// use; a type other than "prospect" is named in the subtitle (shown on the lead). Nothing sits above the form, so
// the card thumbnail is the first thing of the contact step (no icon top right pushing it down). Non-sales types (competitor, applicant, press, other) collapse the questionnaire to
// notes + "Done". Contact step: the card thumbnail, the first four fields with the rest under "More
// fields" (first name focused for a typed lead), "Please check" on unsure fields with the card shown while
// one has focus, server suggestions and on-device reads offered, never applied over the user's own
// typing. Questions: required answers block completion, important ones only warn
// , conditional questions appear in place, the intention question is marked. Delete sits
// in the "⋯" at the bottom-right of every step incl. consent, with a confirmation that states the case.
// Step 3 lives in ./consent.tsx and is rendered here through `useConsentState` + `consentStep`.
import { useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, Text, View, type ScrollViewInstance } from "react-native";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { Icon } from "../../src/components/Icon";
import { useQuery } from "@powersync/react-native";
import type { AnswerValue, ContactFields, Question } from "@leadfair/domain";
import { intentionOf } from "@leadfair/domain";
import { visibleQuestions, validate } from "@leadfair/questionnaire-engine";
import { answersOf, contactOf, displayScore, type SuggestableField } from "@leadfair/capture-core";
import { CONTACT_TYPE, type ContactType } from "@leadfair/design-tokens/vocab";
import { Screen } from "../../src/components/Screen";
import { Button } from "../../src/components/Button";
import { Chip } from "../../src/components/Chip";
import { PressableBase } from "../../src/components/PressableBase";
import { TextField } from "../../src/components/TextField";
import { RatingSegment } from "../../src/components/RatingSegment";
import { TypeChip } from "../../src/components/TypeChip";
import { BottomSheet, ConfirmSheet } from "../../src/components/BottomSheet";
import { Toast, ToastHost, type ToastModel } from "../../src/components/Toast";
import { useEvent, useLead, useSyncSets } from "../../src/hooks";
import { useCore } from "../../src/session";
import { useI18n, type MessageKey } from "../../src/i18n";
import { haptic } from "../../src/haptics";
import { sizes, typeRole, useTheme } from "../../src/theme";
import { useCaptureFlow } from "../../modules/capture-ui/useCaptureFlow";
import { deleteCase, fieldHints, hasIdentity, isSales, rowTitle, type CheckField } from "../../src/reminders/day";
import { fieldsToSave, mergeDraft } from "../../src/reminders/form";
import { announceDeleted, pendingDeletes, useOnline } from "../../src/reminders/hooks";
import { BoothField } from "../../src/reminders/BoothField";
import { MAIN_FIELDS, MORE_FIELDS, questionKeyboard, type FieldDef } from "../../src/reminders/form";
import { CardThumb } from "../../src/reminders/CardThumb";
import { consentStep, useConsentState } from "./consent";
import { KnownPersonCheck } from "../../src/conversation/KnownPersonCheck";
import { AccountLine } from "../../src/accounts/AccountLine";
import { seenBefore, takeFirstLaunch } from "../../src/session/first-launch";

interface MetaRow {
  id: string;
  image_uri: string | null;
  provisional: string | null;
  suggestions: string | null;
  checks?: string | null;
}

export default function LeadForm() {
  // `step`/`errors`: the stack, the list and the standalone consent route open a conversation at its first missing step
  const {
    id,
    step: stepParam,
    errors,
    focus,
  } = useLocalSearchParams<{ id: string; step?: string; errors?: string; focus?: string }>();
  const { repo, eventId } = useCore();
  const lead = useLead(id);
  const { questionnaire, rating: ratingScale } = useEvent(lead?.event_id ?? eventId);
  const sets = useSyncSets();
  const flow = useCaptureFlow();
  const meta = useQuery<MetaRow>("SELECT * FROM capture_meta WHERE id = ?", [id]).data[0] ?? null;
  const online = useOnline();
  const { t: tr, lang } = useI18n();
  const t = useTheme();
  const c = t.color;
  const s = sizes(t);
  const [step, setStep] = useState(stepParam === "2" ? 2 : stepParam === "1" ? 1 : 0);
  const [showErrors, setShowErrors] = useState(errors === "1");
  const [toast, setToastRaw] = useState<ToastModel | null>(null);
  const [ratingHint, setRatingHint] = useState(() => !seenBefore("rating-hint"));
  const consentState = useConsentState();
  const [draft, setDraft] = useState<ContactFields>({});
  const [notes, setNotes] = useState("");
  const noteCount =
    useQuery<{ n: number }>("SELECT count(*) AS n FROM note_entries WHERE lead_id = ?", [String(id ?? "")]).data[0]
      ?.n ?? 0;
  const [moreFields, setMoreFields] = useState(false);
  const [focused, setFocused] = useState<CheckField | null>(null);
  const [menu, setMenu] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const scroll = useRef<ScrollViewInstance>(null);
  const timers = useRef<Partial<Record<keyof ContactFields | "notes", ReturnType<typeof setTimeout>>>>({});
  // the completion toast must say the truth about the network (never "Syncs when online" while online)
  const setToast = (m: ToastModel | null) =>
    setToastRaw(
      m && m.kind === "success" ? { ...m, title: tr(online ? "lead.saved.online" : "lead.saved.offline") } : m,
    );
  /** local writes are never fire-and-forget: a failure (e.g. disk full) is shown (B1C-m7) */
  const guard = (p: Promise<unknown>) =>
    void p.catch((e: Error) => setToast({ kind: "error", title: tr("lead.savefailed", { reason: e.message }) }));
  const loaded = useRef(false);
  // C-B2: fields the user changed; every other field follows the live row (server read, colleague, console)
  const dirty = useRef(new Set<string>());
  const leadRef = useRef(lead);
  leadRef.current = lead;

  useEffect(() => {
    if (!lead) return;
    const live = contactOf(lead) as Record<string, string>;
    if (!loaded.current) {
      loaded.current = true;
      setDraft(live);
      setNotes(lead.notes ?? "");
      if (MORE_FIELDS.some((f) => live[f.key])) setMoreFields(true);
    } else setDraft((d) => mergeDraft(d as Record<string, string>, live, dirty.current));
  }, [lead]);
  // the system back / any pop runs the same leave path (pending writes, blank typed lead discarded)
  const navigation = useNavigation();
  const onLeave = useRef<() => void>(() => {});
  useEffect(
    () =>
      (navigation as unknown as { addListener(e: "beforeRemove", cb: () => void): () => void }).addListener(
        "beforeRemove",
        () => onLeave.current(),
      ),
    [navigation],
  );

  const answers = useMemo(() => (lead ? answersOf(lead) : {}), [lead]);
  const visible = useMemo(
    () => (questionnaire ? visibleQuestions(questionnaire, answers) : []),
    [questionnaire, answers],
  );
  const validation = useMemo(
    () =>
      questionnaire
        ? validate(questionnaire, answers)
        : { missingRequired: [], missingImportant: [], canComplete: true },
    [questionnaire, answers],
  );
  const hints = useMemo(
    () =>
      fieldHints({
        current: draft as Partial<Record<CheckField, string>>,
        suggestions: meta?.suggestions,
        provisional: meta?.provisional,
        checks: meta?.checks,
      }),
    [draft, meta],
  );
  useEffect(() => {
    if (MORE_FIELDS.some((f) => hints[f.key])) setMoreFields(true);
  }, [hints]);
  // a non-sales conversation has no consent step
  useEffect(() => {
    if (lead && !isSales(lead) && step > 1) setStep(1);
  }, [lead, step]);
  if (!lead || !questionnaire)
    return (
      <Screen title={tr("lead.new")} onBack={() => router.back()}>
        {null}
      </Screen>
    );

  const sales = isSales(lead);
  const total = sales ? 3 : 2;
  // the header names the visitor as the list does: typed/server name, else the on-device read with "?"
  const title = rowTitle(
    lead,
    meta,
    { online },
    {
      checking: tr("lead.new"),
      offline: tr("lead.new"),
      newLead: tr("lead.new"),
      badge: (n) => tr("list.row.badge", { n }),
    },
  );
  const name = title.provisional ? `${title.text}?` : title.text;
  const requiredTotal = visible.filter((q) => q.required).length;
  const score = displayScore(questionnaire, lead, sets.pending.has(lead.id));
  const intention = intentionOf(questionnaire, answers);

  // only a field the user changed is written, against the live row (C-B2: a tap-and-blur writes nothing)
  const saveField = (k: keyof ContactFields, value = draft[k]) => {
    const row = leadRef.current;
    if (!row) return;
    const patch = fieldsToSave(
      { [k]: value ?? "" },
      contactOf(row) as Record<string, string>,
      new Set([...dirty.current].filter((x) => x === k)),
    );
    if (Object.keys(patch).length) guard(repo.updateContact(row.id, patch));
  };
  // save while typing (debounced), so an app kill mid-typing loses nothing (B1C-m7)
  const changeField = (k: keyof ContactFields, v: string) => {
    dirty.current.add(k);
    setDraft((d) => ({ ...d, [k]: v }));
    if (timers.current[k]) clearTimeout(timers.current[k]);
    timers.current[k] = setTimeout(() => saveField(k, v), 600);
  };
  const takeValue = (k: CheckField, v: string, fromServer: boolean) => {
    if (!fromServer) dirty.current.add(k);
    setDraft((d) => ({ ...d, [k]: v }));
    guard(fromServer && flow ? flow.accept(lead.id, k as SuggestableField) : repo.updateContact(lead.id, { [k]: v }));
  };
  /** one tap takes every phone read for the empty fields */
  const provisionalAll = Object.fromEntries(
    Object.entries(hints)
      .filter(([, h]) => h?.provisional && !h.suggestion)
      .map(([k, h]) => [k, h!.provisional!]),
  );
  const takeAll = () => {
    for (const k of Object.keys(provisionalAll)) dirty.current.add(k);
    setDraft((d) => ({ ...d, ...provisionalAll }));
    guard(repo.updateContact(lead.id, provisionalAll as ContactFields));
  };
  const keepMine = (k: CheckField) => flow && guard(flow.dismiss(lead.id, k as SuggestableField));
  // the selection haptic comes from the Chip (PressableBase feedback="select"); no second buzz here
  const answer = (q: Question, v: AnswerValue | null) => guard(repo.setAnswer(lead.id, q.id, v));
  const flush = () => {
    for (const [k, h] of Object.entries(timers.current)) {
      if (!h) continue;
      clearTimeout(h);
      if (k === "notes") guard(repo.setNotes(lead.id, notes));
      else saveField(k as keyof ContactFields);
    }
    timers.current = {};
  };
  /** leaving by any path: pending writes go out; a typed lead left blank is not kept (nothing to sync) */
  onLeave.current = () => {
    flush();
    const row = leadRef.current;
    if (!row || row.deleted_at || row.completed_at) return;
    const blank =
      row.source === "manual" &&
      !hasIdentity({
        ...row,
        first_name: draft.firstName ?? null,
        last_name: draft.lastName ?? null,
        company: draft.company ?? null,
        email: draft.email ?? null,
      }) &&
      !Object.keys(answers).length &&
      !row.rating;
    if (blank) guard(repo.discard(row.id));
  };
  const leave = () => router.back();
  const finishNonSales = async () => {
    flush();
    // @relation(US-218-AC2, scope=range_start)
    // no questions for this contact type: complete without the questionnaire, no consent step
    await repo.complete(lead.id, { ...questionnaire, questions: [] });
    // @relation(US-218-AC2, scope=range_end)
    haptic("success");
    setToast({ kind: "success", title: "" });
    setTimeout(() => router.back(), t.timing.completeReturn);
  };
  const next = () => {
    flush();
    if (step === 0) return setStep(1);
    if (step === 1 && !sales) return guard(finishNonSales());
    if (step === 1) {
      if (!validation.canComplete) {
        haptic("warning");
        setShowErrors(true);
        scroll.current?.scrollTo({ y: 0, animated: true });
        return;
      }
      setStep(2);
    }
  };
  const doDelete = async () => {
    setConfirm(false);
    const kase = deleteCase(lead);
    haptic("warning");
    void kase; // the case is said in the confirmation; Undo stays 5 s in every case
    pendingDeletes(repo, t.motion.duration.undoWindow).delete(lead.id);
    announceDeleted(lead.id, true);
    router.back();
  };

  const consentUi =
    step === 2 && sales
      ? consentStep({
          t,
          tr,
          repo,
          lead,
          questionnaire,
          requiredDone: requiredTotal - validation.missingRequired.length,
          requiredTotal,
          score,
          state: consentState,
          setToast,
          guard,
          onIncomplete: () => {
            setShowErrors(true);
            setStep(1);
          },
        })
      : null;
  // the name is the title; the subtitle says where you are
  const type = ((lead.contact_type as ContactType | null) ?? "prospect") as ContactType;
  // @relation(US-218-AC1, scope=range_start)
  // D27: the type is shown on the lead (a non-default type named in the subtitle; never on consent)
  const typeWord = type !== "prospect" && step < 2 ? CONTACT_TYPE[type].word[lang] : null;
  // @relation(US-218-AC1, scope=range_end)
  const subtitle = [
    tr("lead.steps.only", { n: step + 1, total }),
    typeWord,
    sales && step < 2 ? (intention ? tr("lead.intention", { topic: intention }) : null) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  // @relation(US-219-AC1, US-218-AC1, scope=range_start)
  // D24: the rating is the first item before Complete (questions step, or notes + Done for non-sales),
  // the event's levels (D29: Hot / Warm / Cold by default; A / B / C with short neutral captions); a one-line hint on
  // first use says what it is for. D27: the contact type is set right next to it (same step, same moment:
  // the end of the conversation). D29: the event switched the rating off -> no rating control, the type stays.
  const rate = (r: string) => {
    if (ratingHint) {
      takeFirstLaunch("rating-hint");
      setRatingHint(false);
    }
    guard(repo.setRating(lead.id, r));
  };
  // @relation(US-219-AC1, US-218-AC1, scope=range_end)
  const typeChip = (
    <TypeChip
      testID="lead-type"
      value={type}
      onChange={(v) => guard(repo.setContactType(lead.id, v === "prospect" ? null : v))}
    />
  );
  const ratingBlock = !ratingScale.enabled ? (
    <View testID="lead-type-block" style={{ gap: t.space[2] }}>
      <Text accessibilityRole="header" style={{ ...typeRole(t, "label", "semibold"), color: c.muted }}>
        {tr("lead.type.title")}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center" }}>{typeChip}</View>
    </View>
  ) : (
    <View testID="lead-rating-block" style={{ gap: t.space[2] }}>
      <Text accessibilityRole="header" style={{ ...typeRole(t, "label", "semibold"), color: c.muted }}>
        {tr("lead.rating.title")}
      </Text>
      {ratingHint ? (
        <Text testID="lead-rating-hint" style={{ ...typeRole(t, "support"), color: c.text }}>
          {tr("lead.rating.hint")}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: t.touch.gap }}>
        <View style={{ flex: 1 }}>
          <RatingSegment
            testID="lead-rating"
            captions
            scale={ratingScale}
            value={lead.rating ?? null}
            onChange={rate}
          />
        </View>
        {typeChip}
      </View>
    </View>
  );

  const field = (f: FieldDef, autoFocus = false) => {
    const h = hints[f.key];
    // @relation(US-222, scope=range_start)
    // the card beside a field the app is unsure about or has a read for: compare in one glance
    const showCard =
      focused === f.key && (h?.check || h?.provisional || h?.suggestion) && (meta?.image_uri || lead.card_image);
    // @relation(US-222, scope=range_end)
    return (
      <View key={f.key} style={{ gap: t.space[2] }}>
        {showCard ? (
          <CardThumb
            testID={`check-card-${f.key}`}
            imageRef={meta?.image_uri}
            fallback={lead.card_image}
            scale={3}
            placeholder={null}
          />
        ) : null}
        <BoothField
          testID={`field-${f.key}`}
          label={tr(`field.${f.key}` as MessageKey)}
          value={draft[f.key] ?? ""}
          onChange={(v) => changeField(f.key, v)}
          onFocus={() => setFocused(f.key)}
          onBlur={() => {
            setFocused((x) => (x === f.key ? null : x));
            saveField(f.key);
          }}
          check={h?.check ? tr("lead.check.field") : undefined}
          autoFocus={autoFocus}
          maxLength={500}
          keyboard={f.keyboard}
          autoCapitalize={f.caps}
        />
        {h?.suggestion || h?.provisional ? (
          <View
            testID={`hint-${f.key}`}
            style={{ flexDirection: "row", alignItems: "center", gap: t.space[2], flexWrap: "wrap" }}
          >
            <Text style={{ ...typeRole(t, "support"), color: c.text, flex: 1 }}>
              {h.suggestion
                ? tr("lead.suggest", { value: h.suggestion })
                : tr("lead.suggest.device", { value: h.provisional! })}
            </Text>
            <Button
              testID={`hint-use-${f.key}`}
              variant="secondary"
              size="min"
              label={tr("lead.suggest.use")}
              onPress={() => takeValue(f.key, (h.suggestion ?? h.provisional)!, !!h.suggestion)}
            />
            {h.suggestion ? (
              <Button
                testID={`hint-keep-${f.key}`}
                variant="ghost"
                size="min"
                label={tr("lead.suggest.keep")}
                onPress={() => keepMine(f.key)}
              />
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  const questionBlock = (q: Question, i: number) => {
    const missing = showErrors && validation.missingRequired.includes(q.id);
    const v = answers[q.id];
    const opts = q.type === "boolean" ? [tr("lead.yes"), tr("lead.no")] : (q.options ?? []);
    const choice = q.type === "single" || q.type === "multi" || q.type === "boolean";
    const label = `${i + 1} ${q.label}`;
    return (
      <View key={q.id} testID={`q-${q.id}`} style={{ gap: t.space[2] }}>
        {/* a text/number question has its label on the field only (no repeated label) */}
        {choice ? (
          <Text
            style={{ ...typeRole(t, "body", "semibold"), color: c.text }}
            accessibilityLabel={`${label}${q.required ? `, ${tr("field.required")}` : ""}`}
          >
            {label}
            {q.required ? <Text style={{ color: c.danger }}> *</Text> : null}
          </Text>
        ) : null}
        {q.intention ? (
          <Text testID={`q-${q.id}-intention`} style={{ ...typeRole(t, "caption"), color: c.muted }}>
            {tr("lead.intention.flag")}
          </Text>
        ) : null}
        {q.type === "multi" ? (
          <Text style={{ ...typeRole(t, "caption"), color: c.muted }}>{tr("lead.pickany")}</Text>
        ) : null}
        {choice ? (
          <View
            style={{ flexDirection: "row", flexWrap: "wrap", gap: t.touch.gap }}
            accessibilityRole={q.type === "multi" ? undefined : "radiogroup"}
          >
            {opts.map((o, k) => {
              const value: AnswerValue = q.type === "boolean" ? k === 0 : o;
              const selected = q.type === "multi" ? Array.isArray(v) && v.includes(o) : v === value;
              return (
                <Chip
                  key={o}
                  testID={`q-${q.id}-${k}`}
                  label={o}
                  multi={q.type === "multi"}
                  selected={selected}
                  error={missing}
                  onPress={() => {
                    if (q.type === "multi") {
                      const cur = Array.isArray(v) ? v : [];
                      answer(q, selected ? cur.filter((x) => x !== o) : [...cur, o]);
                    } else answer(q, selected && !q.required ? null : value);
                  }}
                />
              );
            })}
          </View>
        ) : (
          <TextField
            testID={`q-${q.id}-input`}
            label={label}
            required={q.required}
            requiredHint={tr("field.required")}
            value={v === undefined ? "" : String(v)}
            keyboard={questionKeyboard(q.type)}
            onChange={(x) =>
              guard(
                repo.setAnswer(
                  lead.id,
                  q.id,
                  q.type === "number" ? (x.trim() === "" || Number.isNaN(Number(x)) ? null : Number(x)) : x,
                ),
              )
            }
            error={missing ? tr("lead.required") : undefined}
            maxLength={500}
          />
        )}
        {missing && choice ? (
          <View style={{ flexDirection: "row", gap: t.space[1], alignItems: "center" }}>
            <Icon name="warning" size={s.icon.sm} color={c.danger} alignTo={["caption", "semibold"]} />
            <Text style={{ ...typeRole(t, "caption", "semibold"), color: c.danger }}>{tr("lead.required")}</Text>
          </View>
        ) : null}
        {validation.missingImportant.includes(q.id) ? (
          <Text style={{ ...typeRole(t, "caption"), color: c.warning }}>
            {tr("lead.important", { question: q.label })}
          </Text>
        ) : null}
      </View>
    );
  };

  // @relation(US-210a, scope=range_start)
  // D21: the note log replaces the free-text note; one row opens
  // the conversation's chat log with the input focused (lead.notes is legacy, contract §1)
  const notesField = (
    <Button
      testID="lead-notes-row"
      variant="secondary"
      icon="chatbubble-ellipses-outline"
      label={noteCount ? tr("lead.notes.row", { n: noteCount }) : tr("lead.notes.add")}
      onPress={() => router.push(`/conversation/${lead.id}?focus=1`)}
    />
  );
  // @relation(US-210a, scope=range_end)
  const moreButton = (
    <PressableBase
      testID="lead-more"
      size="booth"
      accessibilityLabel={tr("lead.more")}
      onPress={() => setMenu(true)}
      style={{
        alignItems: "center",
        justifyContent: "center",
        borderRadius: t.radius.md,
        borderWidth: t.borderWidth.control,
        borderColor: c.borderStrong,
      }}
    >
      <Icon name="ellipsis-horizontal" size={s.icon.lg} color={c.text} />
    </PressableBase>
  );

  // @relation(US-209-AC3, scope=range_start)
  return (
    <Screen
      title={consentUi ? consentUi.title : name}
      subtitle={subtitle}
      progress={(step + 1) / total}
      onBack={() => (step > 0 ? setStep(step - 1) : leave())}
      right={consentUi ? consentUi.right : undefined}
      dock={
        consentUi ? (
          <>
            {consentUi.dock}
            {moreButton}
          </>
        ) : (
          <>
            <Button testID="lead-draft" variant="secondary" label={tr("lead.draft")} onPress={leave} flex={1} />
            <Button
              testID={step === 1 && !sales ? "lead-done" : "lead-next"}
              label={step === 0 ? tr("lead.next.questions") : sales ? tr("lead.next") : tr("lead.done")}
              icon={step === 1 && !sales ? "checkmark" : "chevron-forward"}
              onPress={next}
              flex={2}
            />
            {moreButton}
          </>
        )
      }
    >
      <ScrollView
        ref={scroll}
        contentContainerStyle={{
          padding: t.rhythm.insetScreen,
          gap: t.rhythm.stackSection,
          paddingBottom: t.touch.hero * 2,
        }}
        keyboardShouldPersistTaps="handled"
      >
        {/* D36: the customer line on the lead screen too ("Customer Müller Hydraulik GmbH · J. Weber") */}
        <AccountLine leadId={lead.id} inset={false} />
        {step === 0 ? (
          <>
            {(meta?.image_uri || lead.card_image) && !(focused && hints[focused]) ? (
              <CardThumb
                testID="lead-card"
                imageRef={meta?.image_uri}
                fallback={lead.card_image}
                scale={2}
                placeholder={null}
              />
            ) : null}
            {lead.source === "card" && !lead.last_name && !lead.email ? (
              <Text style={{ ...typeRole(t, "support"), color: c.muted }}>
                {online ? tr("list.row.checking") : tr("scan.captured.noname")}
              </Text>
            ) : null}
            {lead.source === "badge" && !lead.last_name ? (
              <Text style={{ ...typeRole(t, "support"), color: c.muted }}>{tr("scan.badge.queued")}</Text>
            ) : null}
            {Object.keys(provisionalAll).length > 1 ? (
              <Button
                testID="hint-use-all"
                variant="secondary"
                size="min"
                icon="checkmark-done-outline"
                label={tr("lead.suggest.all", { n: Object.keys(provisionalAll).length })}
                onPress={takeAll}
              />
            ) : null}
            {lead.completed_at && sales ? (
              <Button
                testID="lead-consent-row"
                variant="ghost"
                size="min"
                icon="shield-checkmark-outline"
                label={tr("lead.consent.row")}
                onPress={() => router.push(`/lead/consent?id=${lead.id}`)}
              />
            ) : null}
            {MAIN_FIELDS.map((f, i) => field(f, i === 0 && focus === "1"))}
            {/* a typed e-mail of someone I already talked to opens the return-visit picker */}
            {lead.source === "manual" && !lead.completed_at ? (
              <KnownPersonCheck leadId={lead.id} email={draft.email ?? lead.email} />
            ) : null}
            <PressableBase
              testID="lead-more-fields"
              size="min"
              accessibilityState={{ expanded: moreFields }}
              accessibilityLabel={tr("lead.more.fields")}
              onPress={() => setMoreFields(!moreFields)}
              style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}
            >
              <Icon
                name={moreFields ? "chevron-up" : "chevron-down"}
                size={s.icon.md}
                color={c.brandText}
                alignTo={["body", "semibold"]}
              />
              <Text style={{ ...typeRole(t, "body", "semibold"), color: c.brandText }}>{tr("lead.more.fields")}</Text>
            </PressableBase>
            {moreFields ? MORE_FIELDS.map((f) => field(f)) : null}
          </>
        ) : null}

        {step === 1 ? ratingBlock : null}
        {step === 1 && sales ? (
          <>
            {visible.map(questionBlock)}
            {notesField}
          </>
        ) : null}
        {step === 1 && !sales ? (
          <>
            <Text testID="lead-nonsales" style={{ ...typeRole(t, "support"), color: c.muted }}>
              {tr("lead.nonsales")}
            </Text>
            {notesField}
          </>
        ) : null}

        {consentUi ? consentUi.body : null}
      </ScrollView>
      {/* above the dock, never under it */}
      <ToastHost bottom={t.space[3]}>
        <Toast toast={toast} onDone={() => setToastRaw(null)} />
      </ToastHost>
      <BottomSheet open={menu} onClose={() => setMenu(false)} title={tr("lead.more.title")} testID="lead-menu">
        <Button
          testID="lead-delete"
          variant="danger-secondary"
          icon="trash-outline"
          label={tr("lead.delete")}
          onPress={() => {
            setMenu(false);
            setConfirm(true);
          }}
        />
      </BottomSheet>
      <ConfirmSheet
        testID="delete-confirm"
        open={confirm}
        destructive
        title={tr("lead.delete.title")}
        body={tr(`lead.delete.${deleteCase(lead)}` as MessageKey)}
        cancelLabel={tr("lead.delete.cancel")}
        confirmLabel={tr("lead.delete")}
        onCancel={() => setConfirm(false)}
        onConfirm={() => guard(doDelete())}
      />
    </Screen>
  );
  // @relation(US-209-AC3, scope=range_end)
}
