// @relation(REQ-F-006, US-116, US-114, US-118, US-117-AC3, scope=file)
// Setup wizard: event -> questionnaire (rules, topic) ->
// badges (what a badge scan gives us) -> CRM (skippable) -> mapping (dry-run with fixes)
// -> staff -> test lead (CRM link). The server step list (GET /api/events/:id/setup) carries six
// steps; the badge step reads GET /api/events/:id/badge-setup. Above the steps: the checklist items that
// block the fair (consent text missing <= 72 h).
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, api } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Link, navigate, useLocation } from "../router.tsx";
import { useApp } from "../state.tsx";
import {
  Button,
  Card,
  Check,
  ErrorNotice,
  Icon,
  Loading,
  Notice,
  PageHeader,
  Pill,
  Select,
  TextArea,
  TextInput,
  syncWord,
  useAnnounce,
  useLoad,
} from "../ui.tsx";
// the rule model is shared with the phone and the server (ADR-001): pure TS, types only
import {
  conditionKind,
  conditionValue,
  conditionValues,
  intentionCandidates,
  makeCondition,
  ruleProblems,
  ruleSources,
  setIntention,
  type RuleProblem,
} from "@leadfair/questionnaire-engine/rules";
import "./setup.css";
import { RatingSettings } from "./rating-settings.tsx";

type ServerKey = "event" | "questionnaire" | "crm" | "mapping" | "staff" | "test_lead";
interface Step {
  key: ServerKey;
  done: boolean;
  skipped?: boolean;
  summary: any;
}
interface Setup {
  eventId: string;
  steps: Step[];
  done: number;
  total: number;
  completedAt: string | null;
}
type StepKey = ServerKey | "badges";
const STEPS: StepKey[] = ["event", "questionnaire", "badges", "crm", "mapping", "staff", "test_lead"];
const MINUTES: Record<StepKey, number> = {
  event: 3,
  questionnaire: 10,
  badges: 3,
  crm: 4,
  mapping: 6,
  staff: 2,
  test_lead: 1,
};
const TITLE: Record<StepKey, Key> = {
  event: "wiz.s1",
  questionnaire: "wiz.s2",
  badges: "wiz.sBadges",
  crm: "wiz.s3",
  mapping: "wiz.s4",
  staff: "wiz.s5",
  test_lead: "wiz.s6",
};

export interface BadgeSetupData {
  eventId: string;
  source: {
    kind: "vcard" | "pretix" | "id_only" | "none";
    cameraDefault: "badge" | "card";
    sample: Record<string, string> | null;
    decidedBy: string;
    updatedAt: string;
  } | null;
  cameraDefault: "badge" | "card";
  provider: {
    provider: string;
    baseUrl?: string;
    organizer?: string;
    event?: string;
    lookup?: string;
    tokenStored?: boolean;
  } | null;
  lookups: Record<string, number>;
}

export function Wizard() {
  const { t, lang } = useI18n();
  const { eventId, events } = useApp();
  const { query } = useLocation();
  const [newEvent, setNewEvent] = useState(events.length === 0);
  const activeId = newEvent ? null : eventId;
  const setup = useLoad<Setup | null>(
    () => (activeId ? api<Setup>("GET", `/api/events/${activeId}/setup`) : Promise.resolve(null)),
    [activeId],
  );
  const event = useLoad<any>(
    () => (activeId ? api("GET", `/api/events/${activeId}`) : Promise.resolve(null)),
    [activeId, setup.data?.done],
  );
  const badges = useLoad<BadgeSetupData | null>(
    () => (activeId ? api("GET", `/api/events/${activeId}/badge-setup`) : Promise.resolve(null)),
    [activeId],
  );
  const stepOf = (k: StepKey): { done: boolean; skipped?: boolean; summary: any } | undefined =>
    k === "badges"
      ? badges.data
        ? { done: Boolean(badges.data.source), summary: badges.data.source }
        : undefined
      : setup.data?.steps.find((s) => s.key === k);
  const firstOpen = setup.data ? STEPS.findIndex((k) => !stepOf(k)?.done) : 0;
  const qStep = Number(query.get("step"));
  const current =
    newEvent || !setup.data
      ? 0
      : qStep >= 1 && qStep <= STEPS.length
        ? qStep - 1
        : firstOpen === -1
          ? STEPS.length - 1
          : firstOpen;
  const go = (i: number) => navigate(`/setup?step=${i + 1}`);
  const done = STEPS.filter((k) => stepOf(k)?.done).length;
  const left = STEPS.reduce((m, k) => m + (stepOf(k)?.done ? 0 : MINUTES[k]), 0);
  const reload = () => {
    setup.reload();
    badges.reload();
  };
  const next = () => {
    reload();
    go(Math.min(STEPS.length - 1, current + 1));
  };
  const allDone = Boolean(setup.data) && done === STEPS.length;

  return (
    <>
      <PageHeader
        title={t("wiz.title")}
        sub={allDone ? t("wiz.done", { n: STEPS.length }) : t("wiz.eta", { m: left })}
        actions={
          <Button variant="ghost" onClick={() => navigate("/leads")}>
            {t("wiz.later")}
          </Button>
        }
      />
      {events.length > 0 && (
        <div className="row wizard-pick">
          <EventPicker onNew={() => setNewEvent(true)} onPick={() => setNewEvent(false)} isNew={newEvent} />
        </div>
      )}
      {activeId && <SetupChecklist eventId={activeId} />}
      <div className="wizard">
        <nav aria-label={t("wiz.steps")} className="steps">
          <ol>
            {STEPS.map((k, i) => {
              const s = stepOf(k);
              const state = s?.skipped ? "skipped" : s?.done ? "done" : "open";
              return (
                <li key={k}>
                  <button
                    className={`step ${i === current ? "current" : ""} step-${state}`}
                    aria-current={i === current ? "step" : undefined}
                    onClick={() => go(i)}
                    disabled={!activeId && i > 0}
                  >
                    <span className="step-num" aria-hidden="true">
                      {state === "done" || state === "skipped" ? <Icon name="check" size="sm" /> : i + 1}
                    </span>
                    <span className="step-text">
                      <strong>{t(TITLE[k])}</strong>
                      <span className="step-sum">
                        {summary(t, k, s, lang)}{" "}
                        <span className="sr-only">
                          (
                          {t(
                            state === "done"
                              ? "wiz.stateDone"
                              : state === "skipped"
                                ? "wiz.stateSkipped"
                                : "wiz.stateOpen",
                          )}
                          )
                        </span>
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
        <div className="wizard-body">
          {setup.loading && !setup.data && activeId ? <Loading /> : null}
          <ErrorNotice error={setup.error || event.error} onRetry={reload} />
          <p className="eyebrow">{t("wiz.stepOf", { n: current + 1, total: STEPS.length })}</p>
          {STEPS[current] === "event" && (
            <StepEvent
              event={newEvent ? null : event.data}
              setup={setup.data}
              onDone={(created) => (created ? setNewEvent(false) : null, next())}
            />
          )}
          {STEPS[current] === "questionnaire" && event.data && <StepQuestionnaire event={event.data} onDone={next} />}
          {STEPS[current] === "badges" && activeId && (
            <BadgeSetup
              eventId={activeId}
              data={badges.data}
              onChange={badges.reload}
              footer={
                <Button
                  variant="primary"
                  icon="arrow"
                  onClick={next}
                  disabled={!badges.data?.source}
                  reason={!badges.data?.source ? t("bs.chooseFirst") : null}
                >
                  {t("app.next")}
                </Button>
              }
            />
          )}
          {STEPS[current] === "crm" && setup.data && (
            <StepCrm setup={setup.data} eventId={activeId!} onDone={next} onChange={reload} />
          )}
          {STEPS[current] === "mapping" && setup.data && event.data && (
            <StepMapping setup={setup.data} event={event.data} onDone={next} />
          )}
          {STEPS[current] === "staff" && setup.data && (
            <StepStaff eventId={activeId!} setup={setup.data} onDone={next} />
          )}
          {STEPS[current] === "test_lead" && setup.data && event.data && (
            <StepTest
              eventId={activeId!}
              eventName={event.data.name}
              setup={setup.data}
              allDone={allDone}
              onChange={reload}
            />
          )}
        </div>
      </div>
    </>
  );
}

function summary(
  t: ReturnType<typeof useI18n>["t"],
  k: StepKey,
  s: { done: boolean; skipped?: boolean; summary: any } | undefined,
  lang: ReturnType<typeof useI18n>["lang"] = "en",
): string {
  switch (k) {
    case "event":
      return s?.summary?.name ?? t("wiz.s1.sum");
    case "questionnaire":
      return s ? t("wiz.s2.sum", { n: s.summary.questions, r: s.summary.required }) : t("wiz.s2.sum", { n: 0, r: 0 });
    case "badges":
      return s?.summary ? t(`bs.kind.${s.summary.kind}` as Key) : t("wiz.sBadges.sum");
    case "crm":
      return s?.skipped ? t("wiz.s3.skipped") : s?.summary ? `${s.summary.kind} · ${s.summary.name}` : t("wiz.s3.sum");
    case "mapping":
      return s?.skipped ? t("wiz.s3.skipped") : s?.summary ? `v${s.summary.version}` : t("wiz.s4.sum");
    case "staff":
      return t("wiz.s5.sum", { n: s?.summary?.members ?? 0 });
    case "test_lead":
      return s?.summary
        ? s.done && s.summary.sync !== "synced"
          ? t("wiz.s6.stored")
          : syncWord(s.summary.sync, lang)
        : t("wiz.s6.sum");
  }
}

// @relation(US-117-AC3, scope=range_start)
// ---------------------------------------------------------------- checklist
interface ChecklistItem {
  key: "consent_text" | "badges";
  state: "done" | "todo" | "blocking";
  missing?: { language: string; purposes: string[] }[];
  hoursToStart?: number | null;
  daysToStart?: number | null;
  notice?: { sentAt: string; recipients: number } | null;
}
// @relation(US-117-AC3, scope=range_end)

export function SetupChecklist({ eventId }: { eventId: string }) {
  const { t, dateTime } = useI18n();
  const c = useLoad<{ items: ChecklistItem[]; blocking: number } | null>(
    () =>
      api<{ items: ChecklistItem[]; blocking: number }>("GET", `/api/events/${eventId}/setup/checklist`).catch(
        () => null,
      ),
    [eventId],
  );
  const ct = c.data?.items.find((i) => i.key === "consent_text");
  if (!ct || ct.state === "done") return null;
  const langs = (ct.missing ?? []).map((m) => t(`lang.${m.language}` as Key)).join(", ");
  const days = Math.max(0, ct.daysToStart ?? 0);
  return (
    <div className="setup-checklist" data-testid="setup-checklist">
      <Notice tone={ct.state === "blocking" ? "danger" : "warning"}>
        <p>
          <strong>{ct.state === "blocking" ? t("chk.blocking") : t("chk.todo")}</strong>{" "}
          {t("chk.consentMissing", { langs })}{" "}
          {ct.state === "blocking" && (ct.daysToStart ?? 0) >= 0 ? t("chk.startsIn", { n: days }) : null}
        </p>
        <p>{t("chk.consentWhy", { langs })}</p>
        <p className="row tight">
          <Link to="/privacy" className="btn btn-secondary compact">
            {t("chk.publish")}
          </Link>
          {ct.notice && (
            <span className="hint">
              {t("chk.mailed", { n: ct.notice.recipients, when: dateTime(ct.notice.sentAt) })}
            </span>
          )}
        </p>
      </Notice>
    </div>
  );
}

function EventPicker({ onNew, onPick, isNew }: { onNew: () => void; onPick: () => void; isNew: boolean }) {
  const { t } = useI18n();
  const { events, eventId, setEventId } = useApp();
  return (
    <Select
      label={t("wiz.pickEvent")}
      value={isNew ? "" : (eventId ?? "")}
      onChange={(e) => {
        if (!e.target.value) return onNew();
        setEventId(e.target.value);
        onPick();
      }}
      options={[...events.map((e) => ({ value: e.id, label: e.name })), { value: "", label: `+ ${t("wiz.newEvent")}` }]}
    />
  );
}

const slugify = (s: string) =>
  `${
    s
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/[\s_]+/g, "-")
      .replace(/-+/g, "-")
      .slice(0, 48) || "event"
  }-${Math.random().toString(36).slice(2, 6)}`.replace(/^-/, "e");

/** XG-CL-6: the date as the UI language writes it, under the browser's date field */
export const dayHint = (date: (iso: string) => string, v: string) => (v ? date(`${v}T12:00:00`) : null);

function StepEvent({
  event,
  setup,
  onDone,
}: {
  event: any | null;
  setup: Setup | null;
  onDone: (created: boolean) => void;
}) {
  const { t, date } = useI18n();
  const { refreshEvents, setEventId, events, can } = useApp();
  const sum = setup?.steps[0]?.summary;
  const [f, setF] = useState({ name: "", startsOn: "", endsOn: "", venue: "", booth: "", de: false, en: true });
  const [cloneFrom, setCloneFrom] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    if (event)
      setF({
        name: event.name ?? "",
        startsOn: event.startsOn ?? "",
        endsOn: event.endsOn ?? "",
        venue: sum?.venue ?? "",
        booth: sum?.booth ?? "",
        de: (sum?.languages ?? []).includes("de"),
        en: (sum?.languages ?? ["en"]).includes("en"),
      });
    else setF({ name: "", startsOn: "", endsOn: "", venue: "", booth: "", de: false, en: true });
  }, [event?.id]);
  const datesBad = f.startsOn && f.endsOn && f.startsOn > f.endsOn;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!f.name.trim() || !f.startsOn || !f.endsOn) return setMsg(t("ev.required"));
    if (datesBad) return setMsg(t("ev.datesInvalid"));
    setMsg(null);
    setBusy(true);
    setErr(null);
    try {
      let id = event?.id as string | undefined;
      const languages = [f.en ? "en" : null, f.de ? "de" : null].filter(Boolean);
      if (!id && cloneFrom) {
        const ev = await api<{ id: string }>("POST", `/api/events/${cloneFrom}/clone`, {
          slug: slugify(f.name),
          name: f.name.trim(),
          startsOn: f.startsOn,
          endsOn: f.endsOn,
        });
        id = ev.id;
      } else if (!id) {
        const ev = await api<{ id: string }>("POST", "/api/events", {
          slug: slugify(f.name),
          name: f.name.trim(),
          startsOn: f.startsOn,
          endsOn: f.endsOn,
          questionnaire: { id: "q1", title: f.name.trim(), questions: [], scoreRules: [] },
        });
        id = ev.id;
      }
      await api("PATCH", `/api/events/${id}`, {
        name: f.name.trim(),
        startsOn: f.startsOn,
        endsOn: f.endsOn,
        venue: f.venue.trim() || null,
        booth: f.booth.trim() || null,
        languages: languages.length ? languages : ["en"],
      });
      await refreshEvents();
      setEventId(id!);
      onDone(!event);
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={t("wiz.s1")}>
      <form className="stack" onSubmit={submit} noValidate>
        <TextInput
          label={t("ev.name")}
          placeholder={t("ev.namePh")}
          required
          value={f.name}
          onChange={(e) => setF({ ...f, name: e.target.value })}
        />
        <div className="grid2">
          <TextInput
            label={t("ev.starts")}
            type="date"
            required
            value={f.startsOn}
            hint={dayHint(date, f.startsOn)}
            onChange={(e) => setF({ ...f, startsOn: e.target.value })}
          />
          <TextInput
            label={t("ev.ends")}
            type="date"
            required
            value={f.endsOn}
            hint={dayHint(date, f.endsOn)}
            error={datesBad ? t("ev.datesInvalid") : null}
            onChange={(e) => setF({ ...f, endsOn: e.target.value })}
          />
        </div>
        <div className="grid2">
          <TextInput label={t("ev.venue")} value={f.venue} onChange={(e) => setF({ ...f, venue: e.target.value })} />
          <TextInput label={t("ev.booth")} value={f.booth} onChange={(e) => setF({ ...f, booth: e.target.value })} />
        </div>
        <fieldset className="fieldset">
          <legend>{t("ev.languages")}</legend>
          <div className="row">
            <Check label="English" checked={f.en} onChange={(e) => setF({ ...f, en: e.target.checked })} />
            <Check label="Deutsch" checked={f.de} onChange={(e) => setF({ ...f, de: e.target.checked })} />
          </div>
        </fieldset>
        {!event && events.length > 0 && can("event.create") && (
          <Select
            label={t("ev.clone")}
            hint={cloneFrom ? t("ev.cloneBtn") : null}
            value={cloneFrom}
            onChange={(e) => setCloneFrom(e.target.value)}
            options={[{ value: "", label: t("app.none") }, ...events.map((e) => ({ value: e.id, label: e.name }))]}
          />
        )}
        {msg && <Notice tone="warning">{msg}</Notice>}
        <ErrorNotice error={err} />
        <div className="footer-bar">
          <Button variant="primary" type="submit" busy={busy} icon="arrow">
            {event ? t("ev.save") : t("ev.create")}
          </Button>
        </div>
      </form>
    </Card>
  );
}

// @relation(US-112, scope=range_start)
// ---------------------------------------------------------------- questionnaire
type QType = "text" | "single" | "multi" | "boolean" | "number";
// @relation(US-112, scope=range_end)
interface Cond {
  question: string;
  equals?: string | boolean;
  includes?: string;
}
interface QDraft {
  id: string;
  label: string;
  type: QType;
  options: string;
  required: boolean;
  important: boolean;
  intention: boolean;
  showIf: Cond[];
}
const newId = () => `q_${Math.random().toString(36).slice(2, 8)}`;
const optionsOf = (q: QDraft) =>
  q.options
    .split("\n")
    .map((o) => o.trim())
    .filter(Boolean);
/** the draft as the engine sees it (rules, topic) */
const asQuestion = (q: QDraft) => ({
  id: q.id,
  label: q.label,
  type: q.type,
  options: optionsOf(q),
  ...(q.intention ? { intention: true } : {}),
  ...(q.showIf.length ? { showIf: q.showIf } : {}),
});

function template(lang: "en" | "de"): {
  questions: QDraft[];
  scoreRules: { question: string; equals?: string | boolean; includes?: string; points: number }[];
} {
  const de = lang === "de";
  const q = (
    id: string,
    label: string,
    type: QType,
    options: string[] = [],
    required = false,
    important = false,
    extra: Partial<QDraft> = {},
  ): QDraft => ({
    id,
    label,
    type,
    options: options.join("\n"),
    required,
    important,
    intention: false,
    showIf: [],
    ...extra,
  });
  const timelineFast = de ? "< 3 Monate" : "< 3 months";
  const decides = de ? "Entscheidet" : "Decides";
  const offer = de ? "Angebot senden" : "Send offer";
  return {
    questions: [
      // the topic is what the conversation was about: one choice, flagged
      q(
        "interest",
        de ? "Wofür interessiert sich der Besucher vor allem?" : "What is the visitor mainly interested in?",
        "single",
        de
          ? ["Produkt A", "Produkt B", "Service", "Etwas anderes"]
          : ["Product A", "Product B", "Service", "Something else"],
        true,
        false,
        { intention: true },
      ),
      q(
        "timeline",
        de ? "Wann ist ein Kauf geplant?" : "When do they plan to buy?",
        "single",
        [
          timelineFast,
          de ? "3–12 Monate" : "3–12 months",
          de ? "> 12 Monate" : "> 12 months",
          de ? "Kein Plan" : "No plan",
        ],
        false,
        true,
      ),
      q("budget", de ? "Budget vorhanden?" : "Budget available?", "boolean"),
      q("role", de ? "Rolle bei der Entscheidung" : "Role in the decision", "single", [
        decides,
        de ? "Beeinflusst" : "Influences",
        de ? "Nutzt" : "Uses",
      ]),
      q(
        "followup",
        de ? "Nächster Schritt" : "Next step",
        "single",
        [
          offer,
          de ? "Rückruf" : "Call back",
          de ? "Broschüre senden" : "Send brochure",
          de ? "Kein Follow-up" : "No follow-up",
        ],
        true,
      ),
    ],
    scoreRules: [
      { question: "timeline", equals: timelineFast, points: 30 },
      { question: "budget", equals: true, points: 30 },
      { question: "role", equals: decides, points: 20 },
      { question: "followup", equals: offer, points: 20 },
    ],
  };
}

function StepQuestionnaire({ event, onDone }: { event: any; onDone: () => void }) {
  const { t } = useI18n();
  // @relation(US-219-AC6, scope=range_start)
  return (
    <>
      <Card title={t("q.title")}>
        <QuestionnaireEditor event={event} onSaved={onDone} saveLabel={t("q.save")} />
      </Card>
      {/* the rating belongs to what staff fill in at the end of a conversation */}
      <RatingSettings eventId={event.id} />
    </>
  );
  // @relation(US-219-AC6, scope=range_end)
}

/** The builder: questions, choices, required / important, "show if" rules as sentences, the topic flag. */
export function QuestionnaireEditor({
  event,
  onSaved,
  saveLabel,
}: {
  event: any;
  onSaved: () => void;
  saveLabel: string;
}) {
  const { t, lang } = useI18n();
  const toDraft = (q: any): QDraft => ({
    id: q.id,
    label: q.label,
    type: q.type,
    options: (q.options ?? []).join("\n"),
    required: Boolean(q.required),
    important: Boolean(q.important),
    intention: Boolean(q.intention),
    showIf: q.showIf ?? [],
  });
  const [qs, setQs] = useState<QDraft[]>(() => (event.questionnaire?.questions ?? []).map(toDraft));
  const [rules, setRules] = useState<any[]>(event.questionnaire?.scoreRules ?? []);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [live, say] = useAnnounce();
  const engineQs = useMemo(() => qs.map(asQuestion), [qs]);
  const problems = useMemo(() => ruleProblems({ questions: engineQs as any }), [engineQs]);
  // the "fix first" message goes once the rules are fixed
  useEffect(() => {
    if (!problems.length) setMsg((m) => (m && /^rule:/.test(m) ? null : m));
  }, [problems.length]);
  const set = (i: number, patch: Partial<QDraft>) => setQs(qs.map((q, j) => (j === i ? { ...q, ...patch } : q)));
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= qs.length) return;
    const c = [...qs];
    [c[i], c[j]] = [c[j]!, c[i]!];
    setQs(c);
  };
  // removing a question that others depend on asks first: remove them too, or keep them always shown
  const [pendingRemove, setPendingRemove] = useState<number | null>(null);
  const dependentsOf = (id: string) => qs.filter((q) => q.showIf.some((c) => c.question === id));
  const remove = (i: number, how?: "cascade" | "keep") => {
    const gone = qs[i]!.id;
    const deps = dependentsOf(gone);
    if (deps.length && !how) return setPendingRemove(i);
    setPendingRemove(null);
    const drop = new Set([gone, ...(how === "cascade" ? deps.map((d) => d.id) : [])]);
    setQs(
      qs.filter((q) => !drop.has(q.id)).map((q) => ({ ...q, showIf: q.showIf.filter((c) => !drop.has(c.question)) })),
    );
    if (deps.length)
      say(
        how === "cascade"
          ? t("rule.removedWithDependents", { n: deps.length })
          : t("rule.droppedWithQuestion", { n: deps.length }),
      );
  };
  const setTopic = (id: string, on: boolean) => {
    const next = setIntention(engineQs as any, on ? id : null) as { id: string; intention?: boolean }[];
    setQs(qs.map((q) => ({ ...q, intention: Boolean(next.find((x) => x.id === q.id)?.intention) })));
  };
  const save = async () => {
    for (const [i, q] of qs.entries()) {
      if (!q.label.trim()) return setMsg(t("q.needsLabel", { n: i + 1 }));
      if ((q.type === "single" || q.type === "multi") && !optionsOf(q).length)
        return setMsg(t("q.needsOptions", { n: i + 1 }));
    }
    if (problems.length) return setMsg(`rule:${t("rule.fixFirst", { n: problems.length })}`);
    setMsg(null);
    setBusy(true);
    setErr(null);
    const questions = qs.map((q) => {
      const options = optionsOf(q);
      return {
        id: q.id,
        label: q.label.trim(),
        type: q.type,
        ...(q.type === "single" || q.type === "multi" ? { options } : {}),
        ...(q.required ? { required: true } : {}),
        ...(q.important ? { important: true } : {}),
        ...(q.intention && q.type === "single" ? { intention: true } : {}),
        ...(q.showIf.length ? { showIf: q.showIf } : {}),
      };
    });
    const ids = new Set(questions.map((q) => q.id));
    try {
      await api("PUT", `/api/events/${event.id}/questionnaire`, {
        questionnaire: {
          id: event.questionnaire?.id ?? "q1",
          title: event.questionnaire?.title ?? event.name,
          questions,
          scoreRules: rules.filter((r) => ids.has(r.question)),
        },
      });
      say(t("app.saved"));
      onSaved();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  const topicCandidates = intentionCandidates(qs);
  return (
    <div className="stack">
      {live}
      <p className="muted">{t("q.sub")}</p>
      <div className="row">
        <Button
          icon="list"
          onClick={() => {
            const tpl = template(lang);
            setQs(tpl.questions);
            setRules(tpl.scoreRules);
          }}
        >
          {t("q.template")}
        </Button>
      </div>
      {qs.length === 0 && <p className="muted">{t("q.empty")}</p>}
      {qs.length > 0 && topicCandidates.length > 0 && !qs.some((q) => q.intention) && (
        <p className="hint">{t("q.topicHint")}</p>
      )}
      {pendingRemove !== null && qs[pendingRemove] && (
        <Notice tone="warning">
          <p data-testid="remove-confirm">
            {t("rule.removeAsk", {
              q: qs[pendingRemove]!.label.trim() || t("rule.unnamed", { n: pendingRemove + 1 }),
              n: dependentsOf(qs[pendingRemove]!.id).length,
              list: dependentsOf(qs[pendingRemove]!.id)
                .map((d) => `"${d.label.trim() || "?"}"`)
                .join(", "),
            })}
          </p>
          <div className="row">
            <Button variant="danger" onClick={() => remove(pendingRemove, "cascade")}>
              {t("rule.removeCascade")}
            </Button>
            <Button onClick={() => remove(pendingRemove, "keep")}>{t("rule.removeKeep")}</Button>
            <Button variant="ghost" onClick={() => setPendingRemove(null)}>
              {t("app.cancel")}
            </Button>
          </div>
        </Notice>
      )}
      <ol className="q-list">
        {qs.map((q, i) => {
          const sources = ruleSources(qs, q.id);
          const mine = problems.filter((p) => p.question === q.id);
          return (
            <li key={q.id} className="q-item" data-testid={`question-${i + 1}`}>
              <div className="q-head">
                <strong>
                  {t("q.label")} {i + 1}
                </strong>
                <span className="row tight">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`${t("q.up")} (${i + 1})`}
                    onClick={() => move(i, -1)}
                    disabled={i === 0}
                  >
                    <Icon name="up" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`${t("q.down")} (${i + 1})`}
                    onClick={() => move(i, 1)}
                    disabled={i === qs.length - 1}
                  >
                    <Icon name="down" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`${t("q.remove")} (${i + 1})`}
                    onClick={() => remove(i)}
                  >
                    <Icon name="x" />
                  </button>
                </span>
              </div>
              <div className="grid2">
                <TextInput label={t("q.label")} value={q.label} onChange={(e) => set(i, { label: e.target.value })} />
                <Select
                  label={t("q.type")}
                  value={q.type}
                  onChange={(e) =>
                    set(i, {
                      type: e.target.value as QType,
                      ...(e.target.value !== "single" ? { intention: false } : {}),
                    })
                  }
                  options={(["text", "single", "multi", "boolean", "number"] as const).map((v) => ({
                    value: v,
                    label: t(`q.type.${v}`),
                  }))}
                />
              </div>
              {(q.type === "single" || q.type === "multi") && (
                <TextArea
                  label={t("q.options")}
                  rows={Math.max(3, q.options.split("\n").length + 1)}
                  value={q.options}
                  onChange={(e) => set(i, { options: e.target.value })}
                />
              )}
              <div className="row">
                <Check
                  label={t("q.required")}
                  checked={q.required}
                  onChange={(e) => set(i, { required: e.target.checked })}
                />
                <Check
                  label={t("q.important")}
                  checked={q.important}
                  onChange={(e) => set(i, { important: e.target.checked })}
                />
                {q.type === "single" && (
                  <Check
                    label={t("q.topic")}
                    checked={q.intention}
                    onChange={(e) => setTopic(q.id, e.target.checked)}
                    data-testid={`topic-${i + 1}`}
                  />
                )}
              </div>
              <RuleEditor
                q={q}
                qs={qs}
                sources={sources}
                problems={mine}
                onChange={(showIf) => set(i, { showIf })}
                index={i}
              />
            </li>
          );
        })}
      </ol>
      <div className="row">
        <Button
          icon="plus"
          onClick={() =>
            setQs([
              ...qs,
              {
                id: newId(),
                label: "",
                type: "single",
                options: "",
                required: false,
                important: false,
                intention: false,
                showIf: [],
              },
            ])
          }
        >
          {t("q.add")}
        </Button>
      </div>
      {msg && <Notice tone="warning">{msg.replace(/^rule:/, "")}</Notice>}
      <ErrorNotice error={err} />
      <div className="footer-bar">
        <Button variant="primary" icon="arrow" busy={busy} onClick={save}>
          {saveLabel}
        </Button>
      </div>
    </div>
  );
}

/** "Show <this question> if <question above> is <value>": dropdowns only, never free text. */
function RuleEditor({
  q,
  qs,
  sources,
  problems,
  onChange,
  index,
}: {
  q: QDraft;
  qs: QDraft[];
  sources: QDraft[];
  problems: RuleProblem[];
  onChange: (c: Cond[]) => void;
  index: number;
}) {
  const { t } = useI18n();
  const label = (id: string) =>
    qs.find((x) => x.id === id)?.label.trim() || t("rule.unnamed", { n: qs.findIndex((x) => x.id === id) + 1 });
  const valueLabel = (v: string) =>
    v === "*" ? t("rule.answered") : v === "true" ? t("app.yes") : v === "false" ? t("app.no") : v;
  const valuesOf = (src: QDraft | undefined) => (src ? conditionValues(asQuestion(src)) : []);
  const addFor = (src: QDraft) => makeCondition(asQuestion(src), valuesOf(src)[0] ?? "*") as Cond;
  if (!sources.length && !q.showIf.length) return null;
  return (
    <div className="rules" data-testid={`rules-${index + 1}`}>
      {q.showIf.map((c, k) => {
        const src = qs.find((x) => x.id === c.question);
        const problem = problems.find((p) => p.index === k);
        const kind = src ? conditionKind(asQuestion(src)) : "answered";
        const value = conditionValue(c as any);
        return (
          <div key={k} className="rule">
            <p className="rule-sentence">
              <Icon name="eye" size="sm" />{" "}
              {t(
                kind === "answered"
                  ? "rule.sentenceAnswered"
                  : kind === "includes"
                    ? "rule.sentenceIncludes"
                    : "rule.sentence",
                { q2: q.label.trim() || t("rule.thisQuestion"), q1: label(c.question), value: valueLabel(value) },
              )}
            </p>
            <div className="rule-row">
              <Select
                label={t("rule.if")}
                value={c.question}
                onChange={(e) => {
                  const s = qs.find((x) => x.id === e.target.value)!;
                  onChange(q.showIf.map((x, j) => (j === k ? addFor(s) : x)));
                }}
                options={[
                  ...(src && !sources.some((s) => s.id === src.id) ? [{ value: src.id, label: label(src.id) }] : []),
                  ...sources.map((s) => ({ value: s.id, label: label(s.id) })),
                ]}
              />
              {kind !== "answered" && src && (
                <Select
                  label={kind === "includes" ? t("rule.includes") : t("rule.is")}
                  value={value}
                  onChange={(e) =>
                    onChange(
                      q.showIf.map((x, j) => (j === k ? (makeCondition(asQuestion(src), e.target.value) as Cond) : x)),
                    )
                  }
                  options={[
                    ...(!valuesOf(src).includes(value) ? [{ value, label: valueLabel(value) }] : []),
                    ...valuesOf(src).map((v) => ({ value: v, label: valueLabel(v) })),
                  ]}
                />
              )}
              <Button
                variant="ghost"
                onClick={() => onChange(q.showIf.filter((_, j) => j !== k))}
                aria-label={`${t("rule.remove")} (${index + 1})`}
              >
                {t("rule.remove")}
              </Button>
            </div>
            {problem && (
              <p className="error-text">
                <Icon name="warn" size="sm" /> {t(`rule.problem.${problem.code}` as Key, { q1: label(problem.on) })}
              </p>
            )}
          </div>
        );
      })}
      {sources.length > 0 && (
        <Button
          variant="ghost"
          icon="plus"
          onClick={() => onChange([...q.showIf, addFor(sources[sources.length - 1]!)])}
          data-testid={`add-rule-${index + 1}`}
        >
          {q.showIf.length ? t("rule.addAnd") : t("rule.add")}
        </Button>
      )}
    </div>
  );
}

// @relation(US-116, scope=range_start)
// ---------------------------------------------------------------- badges
type SampleResult = {
  result: "vcard" | "lookup" | "lookup_not_found" | "lookup_failed" | "id_only" | "url" | "empty";
  fields?: Record<string, string>;
  id?: string;
  provider?: string;
  retryable?: boolean;
  suggestion: { kind: "vcard" | "pretix" | "id_only" | "none"; cameraDefault: "badge" | "card" };
};
// @relation(US-116, scope=range_end)

/** Badge source: test a sample, choose what the phones do, tell the DPO whose data it is. Also on Event settings. */
export function BadgeSetup({
  eventId,
  data,
  onChange,
  footer,
}: {
  eventId: string;
  data: BadgeSetupData | null;
  onChange: () => void;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  const { can } = useApp();
  const [payload, setPayload] = useState("");
  const [res, setRes] = useState<SampleResult | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);
  const [live, say] = useAnnounce();
  const fileRef = useRef<HTMLInputElement>(null);
  const run = async (text = payload) => {
    if (!text.trim()) return setNote(t("bs.pasteFirst"));
    setBusy("test");
    setErr(null);
    setNote(null);
    try {
      setRes(await api<SampleResult>("POST", `/api/events/${eventId}/badge-setup/test`, { payload: text }));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const photo = async (file: File) => {
    // the browser reads the code (BarcodeDetector where available); the photo never leaves the browser
    const Detector = (
      globalThis as {
        BarcodeDetector?: new (o: { formats: string[] }) => { detect(b: ImageBitmap): Promise<{ rawValue: string }[]> };
      }
    ).BarcodeDetector;
    if (!Detector) return setNote(t("bs.noDetector"));
    try {
      const codes = await new Detector({ formats: ["qr_code", "aztec", "pdf417", "data_matrix", "code_128"] }).detect(
        await createImageBitmap(file),
      );
      if (!codes[0]) return setNote(t("bs.noCode"));
      setPayload(codes[0].rawValue);
      await run(codes[0].rawValue);
    } catch {
      setNote(t("bs.noCode"));
    }
  };
  const choose = async (kind: string, cameraDefault?: "badge" | "card") => {
    setBusy("choose");
    setErr(null);
    try {
      const r = await api<{ cameraDefault: string }>("PUT", `/api/events/${eventId}/badge-setup`, {
        kind,
        ...(cameraDefault ? { cameraDefault } : {}),
        ...(res?.fields && Object.keys(res.fields).length ? { sample: res.fields } : {}),
      });
      say(t("bs.saved", { mode: t(r.cameraDefault === "card" ? "bs.mode.card" : "bs.mode.badge") }));
      onChange();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const chosen = data?.source;
  const fields = res?.fields ?? {};
  const name = [fields.firstName, fields.lastName].filter(Boolean).join(" ");
  return (
    <Card title={t("bs.title")}>
      {live}
      <p className="muted">{t("bs.sub")}</p>
      {chosen && (
        <Notice tone="success">
          <span data-testid="badge-chosen">
            {t(`bs.chosen.${chosen.kind}` as Key)}{" "}
            {t("bs.cameraIs", { mode: t(chosen.cameraDefault === "card" ? "bs.mode.card" : "bs.mode.badge") })}
          </span>
        </Notice>
      )}
      <div className="stack">
        <TextArea
          label={t("bs.paste")}
          hint={t("bs.pasteHint")}
          rows={3}
          value={payload}
          onChange={(e) => setPayload(e.target.value)}
        />
        <div className="row">
          <Button onClick={() => run()} busy={busy === "test"} icon="eye">
            {t("bs.test")}
          </Button>
          <Button variant="ghost" onClick={() => fileRef.current?.click()}>
            {t("bs.photo")}
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => e.target.files?.[0] && photo(e.target.files[0])}
          />
        </div>
        {note && <Notice tone="info">{note}</Notice>}
        {res && (
          <div className="badge-result" role="status" data-testid="badge-result">
            <p className="badge-sentence">
              <strong>{t(`bs.result.${res.result}` as Key, { provider: res.provider ?? "pretix" })}</strong>
            </p>
            {(res.result === "vcard" || res.result === "lookup") && (
              <div className="badge-card" aria-label={t("bs.sampleCard")}>
                <strong>{name || "–"}</strong>
                {fields.jobTitle && <span>{fields.jobTitle}</span>}
                {fields.company && <span>{fields.company}</span>}
                {fields.email && <span className="muted">{fields.email}</span>}
              </div>
            )}
            {res.result === "id_only" && <p>{t("bs.idOnlyNext")}</p>}
            {res.result === "lookup_failed" && (
              <p className="hint">{t(res.retryable ? "bs.lookupRetry" : "bs.lookupConfig")}</p>
            )}
            {chosen?.kind !== res.suggestion.kind && (
              <div className="row">
                <Button
                  variant="primary"
                  busy={busy === "choose"}
                  onClick={() => choose(res.suggestion.kind)}
                  data-testid="badge-use"
                >
                  {t("bs.use", { mode: t(res.suggestion.cameraDefault === "card" ? "bs.mode.card" : "bs.mode.badge") })}
                </Button>
              </div>
            )}
          </div>
        )}
        {!res && !chosen && (
          <p className="row tight">
            <Button variant="ghost" onClick={() => choose("none")} busy={busy === "choose"}>
              {t("bs.noBadges")}
            </Button>
          </p>
        )}
        {chosen && (
          <Select
            label={t("bs.camera")}
            hint={t("bs.cameraNote")}
            value={chosen.cameraDefault}
            onChange={(e) => choose(chosen.kind, e.target.value as "badge" | "card")}
            options={[
              { value: "badge", label: t("bs.mode.badge") },
              { value: "card", label: t("bs.mode.card") },
            ]}
          />
        )}
        {chosen?.kind === "id_only" && (
          <p>
            <Link to="/import" className="btn btn-secondary compact">
              {t("bs.toImport")}
            </Link>
          </p>
        )}
        <DpoSentences kind={chosen?.kind ?? res?.suggestion.kind ?? null} />
        {can("integration.manage") && <PretixForm eventId={eventId} data={data} onSaved={onChange} />}
      </div>
      <ErrorNotice error={err} />
      {footer && <div className="footer-bar">{footer}</div>}
    </Card>
  );
}

// @relation(US-116-AC4, scope=range_start)
/** Per source, whose data it is (for the DPO). Card capture is always our own. */
function DpoSentences({ kind }: { kind: string | null }) {
  const { t } = useI18n();
  const rows = [kind && kind !== "none" ? kind : null, "card"].filter(Boolean) as string[];
  return (
    <div className="dpo" data-testid="dpo-sentences">
      <h3 className="h3">{t("bs.dpoTitle")}</h3>
      <p className="hint">{t("bs.dpoPending")}</p>
      <ul className="plain">
        {rows.map((k) => (
          <li key={k}>
            <strong>{t(`bs.dpoSource.${k}` as Key)}:</strong> {t(`bs.dpo.${k}` as Key)}
          </li>
        ))}
      </ul>
    </div>
  );
}
// @relation(US-116-AC4, scope=range_end)

function PretixForm({ eventId, data, onSaved }: { eventId: string; data: BadgeSetupData | null; onSaved: () => void }) {
  const { t } = useI18n();
  const pr = data?.provider?.provider === "pretix" ? data.provider : null;
  const [open, setOpen] = useState(Boolean(pr));
  const [f, setF] = useState({
    baseUrl: pr?.baseUrl ?? "https://pretix.eu",
    organizer: pr?.organizer ?? "",
    event: pr?.event ?? "",
    token: "",
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ requeued: number }>("PUT", `/api/events/${eventId}/badge-setup/pretix`, {
        baseUrl: f.baseUrl.trim(),
        organizer: f.organizer.trim(),
        event: f.event.trim(),
        lookup: "pseudonymization_id",
        ...(f.token.trim() ? { token: f.token.trim() } : {}),
      });
      setF({ ...f, token: "" });
      say(t("bs.pretixSaved", { n: r.requeued }));
      onSaved();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  if (!open)
    return (
      <p>
        <Button variant="ghost" onClick={() => setOpen(true)}>
          {t("bs.pretixOpen")}
        </Button>
      </p>
    );
  return (
    <form className="stack pretix" onSubmit={save}>
      {live}
      <h3 className="h3">{t("bs.pretixTitle")}</h3>
      <p className="hint">{t("bs.pretixSub")}</p>
      <div className="grid3">
        <TextInput
          label={t("bs.pretixUrl")}
          value={f.baseUrl}
          onChange={(e) => setF({ ...f, baseUrl: e.target.value })}
        />
        <TextInput
          label={t("bs.pretixOrganizer")}
          value={f.organizer}
          onChange={(e) => setF({ ...f, organizer: e.target.value })}
        />
        <TextInput
          label={t("bs.pretixEvent")}
          value={f.event}
          onChange={(e) => setF({ ...f, event: e.target.value })}
        />
      </div>
      <TextInput
        label={t("bs.pretixToken")}
        type="password"
        autoComplete="off"
        hint={pr?.tokenStored ? t("bs.pretixTokenStored") : null}
        value={f.token}
        onChange={(e) => setF({ ...f, token: e.target.value })}
      />
      <ErrorNotice error={err} />
      <div className="row">
        <Button type="submit" busy={busy}>
          {t("bs.pretixSave")}
        </Button>
      </div>
    </form>
  );
}

// @relation(US-113, scope=range_start)
// ---------------------------------------------------------------- CRM
interface CrmConnector {
  kind: string;
  displayName: string;
  oauth: boolean;
}
// @relation(US-113, scope=range_end)

function StepCrm({
  setup,
  eventId,
  onDone,
  onChange,
}: {
  setup: Setup;
  eventId: string;
  onDone: () => void;
  onChange: () => void;
}) {
  const { t } = useI18n();
  const { can } = useApp();
  const s = setup.steps[2]!;
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState<string | null>(null);
  // the CRMs this server ships (GET /api/crm/connectors); one without an OAuth app here says so on click
  const listable = can("integration.read");
  const connectors = useLoad<CrmConnector[]>(
    () => (listable ? api("GET", "/api/crm/connectors") : Promise.resolve([])),
    [listable],
  );
  const connect = async ({ kind, displayName: crm, oauth }: CrmConnector) => {
    setErr(null);
    if (!oauth) return setMsg(t("crm.notConfigured", { crm }));
    setBusy(kind);
    setMsg(null);
    try {
      const r = await api<{ authorizeUrl: string }>("POST", "/api/integrations", { kind, auth: "oauth" });
      sessionStorage.setItem("lc.console.oauthEvent", eventId);
      setMsg(t("crm.redirecting", { crm }));
      location.assign(r.authorizeUrl);
    } catch (x) {
      if (x instanceof ApiError && (x.status === 400 || x.status === 503 || x.status === 409))
        setMsg(t("crm.notConfigured", { crm }));
      else setErr(x);
      setBusy(null);
    }
  };
  const skip = async (skipped: boolean) => {
    setBusy("skip");
    setErr(null);
    try {
      await api("POST", `/api/events/${eventId}/setup/skip-crm`, { skipped });
      if (skipped) onDone();
      else onChange();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const allowed = can("integration.manage");
  return (
    <Card title={t("crm.title")}>
      <p className="muted">{t("crm.sub")}</p>
      {s.summary && !s.skipped ? (
        <Notice tone="success">{t("crm.connected", { name: `${s.summary.kind} · ${s.summary.name}` })}</Notice>
      ) : (
        <div className="tiles">
          {connectors.loading && <Loading />}
          {(connectors.data ?? []).map((c) => (
            <button
              key={c.kind}
              className="tile"
              onClick={() => connect(c)}
              aria-disabled={!allowed || undefined}
              aria-busy={busy === c.kind || undefined}
              disabled={!allowed}
            >
              <span className={`tile-mark tile-${c.kind}`} aria-hidden="true">
                {c.displayName.slice(0, 1).toUpperCase()}
              </span>
              <span>{t("crm.connect", { crm: c.displayName })}</span>
            </button>
          ))}
        </div>
      )}
      {!allowed && <p className="hint">{t("app.notAllowed")}</p>}
      {s.skipped && <Notice tone="info">{t("crm.skippedNote")}</Notice>}
      {msg && <Notice tone="info">{msg}</Notice>}
      <ErrorNotice error={err ?? connectors.error} />
      <div className="footer-bar">
        {s.skipped ? (
          <>
            <Button variant="ghost" onClick={() => skip(false)} busy={busy === "skip"}>
              {t("crm.unskip")}
            </Button>
            <Button variant="primary" icon="arrow" onClick={onDone}>
              {t("app.next")}
            </Button>
          </>
        ) : s.summary ? (
          <Button variant="primary" icon="arrow" onClick={onDone}>
            {t("app.next")}
          </Button>
        ) : (
          <Button variant="secondary" onClick={() => skip(true)} busy={busy === "skip"}>
            {t("crm.skip")}
          </Button>
        )}
      </div>
    </Card>
  );
}

// @relation(US-114, scope=range_start)
// ---------------------------------------------------------------- mapping
interface Issue {
  severity: "error" | "warning";
  object: string;
  field: string;
  code: string;
  message: string;
  fix: {
    en: string;
    de: string;
    oneClick?: { from: string; to: string };
    translate?: { bad: string[]; allowed: string[]; truncated: boolean; suggested: Record<string, string> };
  };
}
// @relation(US-114, scope=range_end)

/** every bad value needs a CRM value; nothing is guessed across vocabularies */
function TranslateTable({
  issue,
  crm,
  busy,
  onApply,
}: {
  issue: Issue;
  crm: string;
  busy: boolean;
  onApply: (values: Record<string, string>) => void;
}) {
  const { t } = useI18n();
  const tr = issue.fix.translate!;
  const [values, setValues] = useState<Record<string, string>>(() => ({ ...tr.suggested }));
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="stack" data-testid={`translate-${issue.field}`}>
      <strong>{t("map.translateTitle", { crm })}</strong>
      {tr.bad.map((b) => (
        <Select
          key={b}
          label={t("map.translateFor", { value: b })}
          value={values[b] ?? ""}
          onChange={(e) => setValues({ ...values, [b]: e.target.value })}
          options={[{ value: "", label: t("map.translatePick") }, ...tr.allowed.map((a) => ({ value: a, label: a }))]}
        />
      ))}
      {msg && <p className="error-text">{msg}</p>}
      <div className="row">
        <Button
          variant="secondary"
          busy={busy}
          onClick={() =>
            tr.bad.every((b) => values[b]) ? (setMsg(null), onApply(values)) : setMsg(t("map.translateMissing"))
          }
        >
          {t("map.translateApply")}
        </Button>
      </div>
    </div>
  );
}

function StepMapping({ setup, event, onDone }: { setup: Setup; event: any; onDone: () => void }) {
  const { t, lang } = useI18n();
  const crm = setup.steps[2]!;
  const map = setup.steps[3]!;
  const integrationId: string | null = crm.summary?.integrationId ?? null;
  const tpls = useLoad<{ mode: string }[]>(
    () =>
      integrationId
        ? api<{ mode: string }[]>("GET", `/api/integrations/${integrationId}/templates`)
        : Promise.resolve([]),
    [integrationId],
  );
  const [mode, setMode] = useState("");
  const [draft, setDraft] = useState<{ version: number; canActivate: boolean; issues: Issue[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  useEffect(() => {
    if (tpls.data?.[0] && !mode) setMode(tpls.data[0].mode);
  }, [tpls.data]);
  if (map.skipped || !integrationId) return <CsvColumns event={event} onDone={onDone} />;
  const apply = async () => {
    setBusy("apply");
    setErr(null);
    try {
      const d = await api<{ version: number }>("POST", `/api/integrations/${integrationId}/mappings`, {
        template: mode,
      });
      setDraft(await api("POST", `/api/integrations/${integrationId}/mappings/${d.version}/check`));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const fix = async (i: Issue, values?: Record<string, string>) => {
    setBusy(`fix:${i.field}`);
    setErr(null);
    try {
      const r = await api<{ version: number; canActivate: boolean; issues: Issue[] }>(
        "POST",
        `/api/integrations/${integrationId}/mappings/${draft!.version}/fix`,
        { object: i.object, field: i.field, ...(values ? { values } : {}) },
      );
      setDraft(r);
      say(t("map.fixed", { field: i.field }));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const activate = async () => {
    setBusy("activate");
    setErr(null);
    try {
      await api("POST", `/api/integrations/${integrationId}/mappings/${draft!.version}/activate`);
      onDone();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const errors = draft?.issues.filter((i) => i.severity === "error") ?? [];
  return (
    <Card title={t("map.title")}>
      {live}
      <p className="muted">{t("map.sub")}</p>
      {map.done && <Notice tone="success">{t("map.active", { v: map.summary?.version ?? "" })}</Notice>}
      {tpls.loading ? (
        <Loading />
      ) : (
        <Select
          label={t("map.template")}
          value={mode}
          onChange={(e) => setMode(e.target.value)}
          options={(tpls.data ?? []).map((x) => ({ value: x.mode, label: x.mode }))}
        />
      )}
      <div className="row">
        <Button onClick={apply} busy={busy === "apply"}>
          {t("map.apply")}
        </Button>
      </div>
      {draft && (
        <>
          <Pill tone={errors.length ? "danger" : "success"} icon={errors.length ? "warn" : "check"}>
            {errors.length ? t("map.issues", { n: errors.length }) : t("map.ok")}
          </Pill>
          {draft.issues.length > 0 && (
            <table className="table map-issues">
              <thead>
                <tr>
                  <th scope="col">{t("map.field")}</th>
                  <th scope="col">{t("map.fix")}</th>
                </tr>
              </thead>
              <tbody>
                {draft.issues.map((i, k) => (
                  <tr key={k} className={i.severity === "error" ? "row-danger" : ""}>
                    <td>
                      <strong>{i.field === "*" ? i.object : i.field}</strong>
                      <span className="hint">{t(i.severity === "error" ? "map.blocks" : "map.warns")}</span>
                    </td>
                    <td>
                      <p>{lang === "de" ? i.fix.de : i.fix.en}</p>
                      {i.fix.oneClick ? (
                        <Button variant="secondary" busy={busy === `fix:${i.field}`} onClick={() => fix(i)}>
                          {t("map.useValue", { value: i.fix.oneClick.to })}
                        </Button>
                      ) : i.fix.translate ? (
                        <TranslateTable
                          issue={i}
                          crm={crm.summary?.kind === "salesforce" ? "Salesforce" : "HubSpot"}
                          busy={busy === `fix:${i.field}`}
                          onApply={(values) => fix(i, values)}
                        />
                      ) : null}
                      <details className="details">
                        <summary>{t("map.details")}</summary>
                        <code>{i.message}</code>
                      </details>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
      <ErrorNotice error={err} />
      <div className="footer-bar">
        {map.done && !draft ? (
          <Button variant="primary" icon="arrow" onClick={onDone}>
            {t("app.next")}
          </Button>
        ) : (
          <Button
            variant="primary"
            icon="arrow"
            onClick={activate}
            disabled={!draft || errors.length > 0}
            reason={!draft ? t("map.apply") : errors.length ? t("map.issues", { n: errors.length }) : null}
            busy={busy === "activate"}
          >
            {t("map.activate")}
          </Button>
        )}
      </div>
    </Card>
  );
}

/** The CSV path (no CRM yet): what the export will contain, checked against the questionnaire. */
function CsvColumns({ event, onDone }: { event: any; onDone: () => void }) {
  const { t } = useI18n();
  const questions: { id: string; label: string }[] = event.questionnaire?.questions ?? [];
  const fixed: Key[] = [
    "field.firstName",
    "field.lastName",
    "field.company",
    "field.email",
    "field.phone",
    "map.col.rating",
    "map.col.type",
    "map.col.topic",
    "map.col.owner",
    "map.col.consent",
  ];
  return (
    <Card title={t("map.title")}>
      <Notice tone="info">{t("map.skipped")}</Notice>
      <h3 className="h3">{t("map.csvTitle")}</h3>
      <p className="muted">{t("map.csvSub", { n: fixed.length + questions.length })}</p>
      <ul className="csv-cols" data-testid="csv-columns">
        {fixed.map((k) => (
          <li key={k}>{t(k)}</li>
        ))}
        {questions.map((q) => (
          <li key={q.id}>{q.label}</li>
        ))}
      </ul>
      {questions.length === 0 && <p className="hint">{t("map.csvNoQuestions")}</p>}
      <div className="footer-bar">
        <Button variant="primary" icon="arrow" onClick={onDone}>
          {t("app.next")}
        </Button>
      </div>
    </Card>
  );
}

function StepStaff({ eventId, setup, onDone }: { eventId: string; setup: Setup; onDone: () => void }) {
  const { t } = useI18n();
  const { can } = useApp();
  const [emails, setEmails] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const members = useLoad<any[]>(
    () => (can("member.read") ? api<any[]>("GET", "/api/members") : Promise.resolve([])),
    [setup.steps[4]?.summary?.members],
  );
  const [live, say] = useAnnounce();
  const team = useMemo(
    () =>
      (members.data ?? []).filter(
        (m) => m.role !== "owner" && (m.eventScopes === null || m.eventScopes.includes(eventId)),
      ),
    [members.data, eventId],
  );
  const invite = async (e: FormEvent) => {
    e.preventDefault();
    const list = emails
      .split(/[\s,;]+/)
      .map((x) => x.trim())
      .filter((x) => x.includes("@"));
    if (!list.length) return;
    setBusy(true);
    setErr(null);
    try {
      // one personal invite link per address, by e-mail (membership created by the invite)
      for (let i = 0; i < list.length; i += 50)
        await api("POST", "/api/auth/invites", {
          invitees: list.slice(i, i + 50).map((email) => ({ email })),
          role: "booth_staff",
          eventId,
        });
      setEmails("");
      say(t("staff.invited", { n: list.length }));
      onDone();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={t("staff.title")}>
      {live}
      <p className="muted">{t("staff.sub")}</p>
      <form onSubmit={invite} className="stack">
        <TextArea label={t("staff.emails")} rows={3} value={emails} onChange={(e) => setEmails(e.target.value)} />
        <ErrorNotice error={err} />
        {team.length > 0 && (
          <div>
            <h3 className="h3">{t("staff.list")}</h3>
            <ul className="plain">
              {team.map((m) => (
                <li key={m.userId}>
                  {m.email} · {t(`role.${m.role}` as Key)}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="footer-bar">
          {setup.steps[4]?.done && (
            <Button variant="ghost" onClick={onDone}>
              {t("app.next")}
            </Button>
          )}
          <Button
            variant="primary"
            type="submit"
            icon="arrow"
            busy={busy}
            disabled={!can("member.manage")}
            reason={!can("member.manage") ? t("app.notAllowed") : null}
          >
            {t("staff.invite")}
          </Button>
        </div>
      </form>
    </Card>
  );
}

// @relation(US-118, scope=range_start)
// ---------------------------------------------------------------- test lead
interface TestLead {
  state: "none" | "in_crm" | "rejected" | "review" | "waiting" | "stored_for_csv";
  crm?: string;
  crmName?: string;
  recordUrl?: string | null;
  reason?: string | null;
}
// @relation(US-118, scope=range_end)
const crmLabel = (k?: string) => (k === "salesforce" ? "Salesforce" : k === "hubspot" ? "HubSpot" : "CRM");

function StepTest({
  eventId,
  eventName,
  setup,
  allDone,
  onChange,
}: {
  eventId: string;
  eventName: string;
  setup: Setup;
  allDone: boolean;
  onChange: () => void;
}) {
  const { t } = useI18n();
  const s = setup.steps[5]!;
  const tl = useLoad<TestLead>(
    () => api<TestLead>("GET", `/api/events/${eventId}/setup/test-lead`),
    [eventId, s.summary?.sync, s.done],
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const state = tl.data?.state ?? "none";
  useEffect(() => {
    if (state === "waiting") {
      const id = setTimeout(() => {
        tl.reload();
        onChange();
      }, 1500);
      return () => clearTimeout(id);
    }
  }, [state, tl.data]);
  const send = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api("POST", `/api/events/${eventId}/setup/test-lead`);
      onChange();
      tl.reload();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  const crm = crmLabel(tl.data?.crm);
  return (
    <Card title={t("test.title")}>
      <p className="muted">{t("test.sub")}</p>
      {state === "in_crm" && (
        <Notice tone="success">
          {t("test.inCrm", { crm })}{" "}
          {tl.data?.recordUrl && (
            <a href={tl.data.recordUrl} target="_blank" rel="noopener noreferrer" data-testid="crm-record-link">
              {t("test.open", { crm })}
            </a>
          )}
        </Notice>
      )}
      {state === "rejected" && (
        <Notice tone="danger">{t("test.failed", { crm, detail: tl.data?.reason ?? "" })}</Notice>
      )}
      {state === "review" && <Notice tone="info">{t("test.review", { crm })}</Notice>}
      {state === "waiting" && <Notice tone="info">{t("test.waiting", { crm })}</Notice>}
      {state === "stored_for_csv" && <Notice tone="success">{t("test.stored")}</Notice>}
      {allDone && (
        <div className="ready" role="status">
          <Icon name="check" size="xl" />
          <p>{t("test.ready", { event: eventName })}</p>
        </div>
      )}
      <ErrorNotice error={err || tl.error} />
      <div className="footer-bar">
        {allDone ? (
          <Button variant="primary" icon="arrow" onClick={() => navigate("/leads")}>
            {t("test.toLeads")}
          </Button>
        ) : (
          <Button variant="primary" busy={busy} onClick={send}>
            {busy ? t("test.sending") : state === "none" ? t("test.send") : t("test.sendAgain")}
          </Button>
        )}
      </div>
    </Card>
  );
}
