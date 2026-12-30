// @relation(US-116, US-316, REQ-F-050, scope=file)
// Event settings: details (PATCH /api/events/:id), the setup checklist, the questionnaire (rules, topic),
// badge source, the organiser import and the follow-up template (SPEC-23 MVP,
// ): variants by language and answer condition, conditional attachments. The template starts
// from the server's default (sender = company, never the event name).
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useI18n } from "../i18n/index.tsx";
import { Link } from "../router.tsx";
import { useApp } from "../state.tsx";
import {
  Button,
  Card,
  Empty,
  ErrorNotice,
  Icon,
  Loading,
  PageHeader,
  Select,
  TextArea,
  TextInput,
  useAnnounce,
  useLoad,
} from "../ui.tsx";
import { BadgeSetup, QuestionnaireEditor, SetupChecklist, dayHint, type BadgeSetupData } from "./wizard.tsx";
import { RatingSettings } from "./rating-settings.tsx";

interface Cond {
  question: string;
  equals?: string | boolean;
  includes?: string;
}
interface Variant {
  key: string;
  language: "en" | "de";
  when?: Cond[];
  subject: string;
  body: string;
}
interface Tpl {
  defaultLanguage: "en" | "de";
  fromName: string;
  replyTo?: string;
  variants: Variant[];
  attachments: { assetId: string; when?: Cond[]; languages?: ("en" | "de")[] }[];
}

export function EventSettings() {
  const { t } = useI18n();
  const { eventId, events } = useApp();
  if (!eventId) return <Empty>{t("es.noEvent")}</Empty>;
  const ev = events.find((e) => e.id === eventId);
  return (
    <>
      <PageHeader title={t("es.title")} sub={ev?.name} />
      <SetupChecklist eventId={eventId} />
      <div className="stack">
        <Details eventId={eventId} />
        <Questionnaire eventId={eventId} />
        <RatingSettings eventId={eventId} />
        <Badges eventId={eventId} />
        <Materials eventId={eventId} />
        <FollowUp eventId={eventId} />
      </div>
    </>
  );
}

// The event's material list. Names a follow-up mail without double opt-in may name when the visitor asked
// for them (by name only, never with amounts, % or offer words). One name per line; the server checks each name
// (PATCH /api/events/:id { materials }, 422 material_names lists the refused ones with the reason).
type MaterialProblem = { index: number; name: string; problem: string };
function Materials({ eventId }: { eventId: string }) {
  const { t } = useI18n();
  const { can } = useApp();
  const ev = useLoad<any>(() => api("GET", `/api/events/${eventId}`), [eventId]);
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [problems, setProblems] = useState<MaterialProblem[]>([]);
  const [live, say] = useAnnounce();
  useEffect(() => {
    if (ev.data) setText(((ev.data.materials ?? []) as string[]).join("\n"));
  }, [ev.data]);
  if (!can("event.update", eventId)) return null;
  if (text === null)
    return (
      <Card title={t("es.materials")}>
        {ev.error ? <ErrorNotice error={ev.error} onRetry={ev.reload} /> : <Loading />}
      </Card>
    );
  const names = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const save = async () => {
    setBusy(true);
    setErr(null);
    setProblems([]);
    try {
      await api("PATCH", `/api/events/${eventId}`, { materials: names });
      say(t("app.saved"));
      ev.reload();
    } catch (e) {
      const list =
        (e as { code?: string; extra?: { problems?: MaterialProblem[] } }).code === "material_names"
          ? ((e as { extra: { problems?: MaterialProblem[] } }).extra.problems ?? [])
          : [];
      if (list.length) setProblems(list);
      else setErr(e);
    } finally {
      setBusy(false);
    }
  };
  const why = problems
    .map((p) =>
      t("es.materials.problem", {
        name: p.name || "—",
        reason: t(`es.materials.reason.${p.problem}` as "es.materials.reason.commercial"),
      }),
    )
    .join(" ");
  return (
    <Card title={t("es.materials")}>
      {live}
      <div className="stack" data-testid="materials-settings">
        <p className="muted">{t("es.materials.sub")}</p>
        <TextArea
          data-testid="materials"
          label={t("es.materials.label")}
          hint={t("es.materials.hint")}
          error={why || null}
          rows={5}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        {err ? <ErrorNotice error={err} /> : null}
        <div className="row">
          <Button
            variant="primary"
            busy={busy}
            data-testid="materials-save"
            disabled={names.length > 30}
            onClick={save}
          >
            {t("es.materials.save")}
          </Button>
        </div>
      </div>
    </Card>
  );
}

function Questionnaire({ eventId }: { eventId: string }) {
  const { t } = useI18n();
  const { can } = useApp();
  const ev = useLoad<any>(() => api("GET", `/api/events/${eventId}`), [eventId]);
  if (!can("event.update", eventId)) return null;
  return (
    <Card title={t("es.questionnaire")}>
      {ev.data ? (
        <QuestionnaireEditor
          key={ev.data.questionnaireVersionId}
          event={ev.data}
          onSaved={ev.reload}
          saveLabel={t("q.save")}
        />
      ) : ev.error ? (
        <ErrorNotice error={ev.error} onRetry={ev.reload} />
      ) : (
        <Loading />
      )}
    </Card>
  );
}

function Badges({ eventId }: { eventId: string }) {
  const { t } = useI18n();
  const { can } = useApp();
  const b = useLoad<BadgeSetupData>(() => api("GET", `/api/events/${eventId}/badge-setup`), [eventId]);
  if (!can("event.update", eventId)) return null;
  return (
    <>
      {b.error ? (
        <ErrorNotice error={b.error} onRetry={b.reload} />
      ) : (
        <BadgeSetup eventId={eventId} data={b.data} onChange={b.reload} />
      )}
      {can("lead.update", eventId) && (
        <Card title={t("es.import")}>
          <p className="muted">{t("es.importSub")}</p>
          <p>
            <Link to="/import" className="btn btn-secondary">
              {t("es.importGo")}
            </Link>
          </p>
        </Card>
      )}
    </>
  );
}

function Details({ eventId }: { eventId: string }) {
  const { t, date } = useI18n();
  const { refreshEvents, can } = useApp();
  const ev = useLoad<any>(() => api("GET", `/api/events/${eventId}`), [eventId]);
  const [f, setF] = useState({ name: "", startsOn: "", endsOn: "" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  useEffect(() => {
    if (ev.data) setF({ name: ev.data.name, startsOn: ev.data.startsOn ?? "", endsOn: ev.data.endsOn ?? "" });
  }, [ev.data]);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api("PATCH", `/api/events/${eventId}`, {
        name: f.name.trim(),
        startsOn: f.startsOn || null,
        endsOn: f.endsOn || null,
      });
      await refreshEvents();
      say(t("app.saved"));
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={t("es.details")}>
      {live}
      {ev.loading && !ev.data ? (
        <Loading />
      ) : (
        <div className="stack">
          <TextInput label={t("ev.name")} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <div className="grid2">
            <TextInput
              label={t("ev.starts")}
              type="date"
              value={f.startsOn}
              hint={dayHint(date, f.startsOn)}
              onChange={(e) => setF({ ...f, startsOn: e.target.value })}
            />
            <TextInput
              label={t("ev.ends")}
              type="date"
              value={f.endsOn}
              hint={dayHint(date, f.endsOn)}
              error={f.startsOn && f.endsOn && f.startsOn > f.endsOn ? t("ev.datesInvalid") : null}
              onChange={(e) => setF({ ...f, endsOn: e.target.value })}
            />
          </div>
          <ErrorNotice error={err} />
          <div className="footer-bar">
            <Button
              variant="primary"
              busy={busy}
              onClick={save}
              disabled={!can("event.update", eventId)}
              reason={!can("event.update", eventId) ? t("app.notAllowed") : null}
            >
              {t("ev.save")}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

function FollowUp({ eventId }: { eventId: string }) {
  const { t } = useI18n();
  const { can } = useApp();
  const allowed = can("followup.manage", eventId);
  const d = useLoad<any>(
    () => (allowed ? api("GET", `/api/events/${eventId}/follow-up-template`) : Promise.resolve(null)),
    [eventId, allowed],
  );
  const assets = useLoad<any[]>(() => (allowed ? api("GET", "/api/email-assets") : Promise.resolve([])), [allowed]);
  const [tpl, setTpl] = useState<Tpl | null>(null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  useEffect(() => {
    if (d.data) {
      // an event without a saved template starts from the server default (sender = company)
      setTpl(d.data.template ?? d.data.defaultTemplate);
      setVersion(d.data.version);
    }
  }, [d.data]);
  if (!allowed) return null;
  if (!tpl)
    return (
      <Card title={t("es.followUp")}>{d.error ? <ErrorNotice error={d.error} onRetry={d.reload} /> : <Loading />}</Card>
    );
  const questions: { id: string; label: string; options: string[] }[] = d.data?.questions ?? [];
  const setV = (i: number, p: Partial<Variant>) =>
    setTpl({ ...tpl, variants: tpl.variants.map((v, j) => (j === i ? { ...v, ...p } : v)) });
  const condOf = (when?: Cond[]) => when?.[0];
  const setCond = (i: number, question: string, value: string) => {
    const q = questions.find((x) => x.id === question);
    const type = (q as { type?: string } | undefined)?.type;
    setV(i, {
      when:
        question && value
          ? [
              type === "multi"
                ? { question, includes: value }
                : type === "boolean"
                  ? { question, equals: value === "true" }
                  : { question, equals: value },
            ]
          : undefined,
    });
  };
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const body = {
        ...tpl,
        replyTo: tpl.replyTo?.trim() || undefined,
        variants: tpl.variants.map((v) => ({ ...v, when: v.when?.length ? v.when : undefined })),
      };
      const r = await api<{ version: number }>("PUT", `/api/events/${eventId}/follow-up-template`, {
        template: body,
        version,
      });
      setVersion(r.version);
      say(t("app.saved"));
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  const upload = async (file: File) => {
    setErr(null);
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      const a = await api<{ id: string }>("POST", "/api/email-assets", {
        filename: file.name.replace(/[^A-Za-z0-9 ._()-]/g, "_").slice(0, 120),
        contentType: file.type,
        dataBase64: btoa(bin),
      });
      setTpl({ ...tpl, attachments: [...tpl.attachments, { assetId: a.id }] });
      assets.reload();
    } catch (e) {
      setErr(e);
    }
  };
  const qOptions = [{ value: "", label: t("es.always") }, ...questions.map((q) => ({ value: q.id, label: q.label }))];
  return (
    <Card title={t("es.followUp")}>
      {live}
      <div className="grid3">
        <TextInput
          label={t("es.fromName")}
          value={tpl.fromName}
          onChange={(e) => setTpl({ ...tpl, fromName: e.target.value })}
        />
        <TextInput
          label={t("es.replyTo")}
          type="email"
          value={tpl.replyTo ?? ""}
          onChange={(e) => setTpl({ ...tpl, replyTo: e.target.value })}
        />
        <Select
          label={t("es.defaultLang")}
          value={tpl.defaultLanguage}
          onChange={(e) => setTpl({ ...tpl, defaultLanguage: e.target.value as "en" | "de" })}
          options={[
            { value: "en", label: "English" },
            { value: "de", label: "Deutsch" },
          ]}
        />
      </div>
      <p className="hint">
        {t("es.placeholders", { list: (d.data?.placeholders ?? []).map((p: string) => `{{${p}}}`).join(" ") })}
      </p>
      <h3 className="h3">{t("es.variants")}</h3>
      <ol className="q-list">
        {tpl.variants.map((v, i) => {
          const c = condOf(v.when);
          const q = questions.find((x) => x.id === c?.question);
          return (
            <li key={i} className="q-item">
              <div className="q-head">
                <strong>{t("es.variant", { key: v.key })}</strong>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`${t("es.removeVariant")} ${v.key}`}
                  onClick={() => setTpl({ ...tpl, variants: tpl.variants.filter((_, j) => j !== i) })}
                  disabled={tpl.variants.length <= 1}
                >
                  <Icon name="x" />
                </button>
              </div>
              <div className="grid3">
                <TextInput
                  label={t("es.key")}
                  value={v.key}
                  pattern="[a-z0-9_-]{1,40}"
                  onChange={(e) => setV(i, { key: e.target.value })}
                />
                <Select
                  label={t("es.lang")}
                  value={v.language}
                  onChange={(e) => setV(i, { language: e.target.value as "en" | "de" })}
                  options={[
                    { value: "en", label: "English" },
                    { value: "de", label: "Deutsch" },
                  ]}
                />
                <Select
                  label={t("es.whenQ")}
                  value={c?.question ?? ""}
                  onChange={(e) => setCond(i, e.target.value, q?.options[0] ?? "")}
                  options={qOptions}
                />
              </div>
              {c?.question && (
                <Select
                  label={t("es.whenV")}
                  value={String(c.equals ?? c.includes ?? "")}
                  onChange={(e) => setCond(i, c.question, e.target.value)}
                  options={(q?.options.length ? q.options : ["true", "false"]).map((o) => ({
                    value: o,
                    label: o === "true" ? t("app.yes") : o === "false" ? t("app.no") : o,
                  }))}
                />
              )}
              <TextInput
                label={t("es.subject")}
                value={v.subject}
                onChange={(e) => setV(i, { subject: e.target.value })}
              />
              <TextArea
                label={t("es.body")}
                rows={6}
                value={v.body}
                onChange={(e) => setV(i, { body: e.target.value })}
              />
            </li>
          );
        })}
      </ol>
      <div className="row">
        <Button
          icon="plus"
          onClick={() =>
            setTpl({
              ...tpl,
              variants: [
                ...tpl.variants,
                { key: `variant-${tpl.variants.length + 1}`, language: tpl.defaultLanguage, subject: "", body: "" },
              ],
            })
          }
        >
          {t("es.addVariant")}
        </Button>
      </div>
      <h3 className="h3">{t("es.attachments")}</h3>
      <ul className="plain">
        {tpl.attachments.map((a, i) => {
          const asset = assets.data?.find((x) => x.id === a.assetId);
          const c = a.when?.[0];
          const q = questions.find((x) => x.id === c?.question);
          return (
            <li key={i} className="attach">
              <span>{asset?.filename ?? a.assetId.slice(0, 8)}</span>
              <Select
                label={t("es.attachWhen")}
                value={c?.question ?? ""}
                onChange={(e) =>
                  setTpl({
                    ...tpl,
                    attachments: tpl.attachments.map((x, j) =>
                      j === i
                        ? {
                            ...x,
                            when: e.target.value
                              ? [
                                  {
                                    question: e.target.value,
                                    includes: questions.find((y) => y.id === e.target.value)?.options[0] ?? "",
                                  },
                                ]
                              : undefined,
                          }
                        : x,
                    ),
                  })
                }
                options={qOptions}
              />
              {c && (
                <Select
                  label={t("es.whenV")}
                  value={String(c.includes ?? c.equals ?? "")}
                  onChange={(e) =>
                    setTpl({
                      ...tpl,
                      attachments: tpl.attachments.map((x, j) =>
                        j === i ? { ...x, when: [{ question: c.question, includes: e.target.value }] } : x,
                      ),
                    })
                  }
                  options={(q?.options ?? []).map((o) => ({ value: o, label: o }))}
                />
              )}
              <button
                type="button"
                className="icon-btn"
                aria-label={`${t("q.remove")} ${asset?.filename ?? ""}`}
                onClick={() => setTpl({ ...tpl, attachments: tpl.attachments.filter((_, j) => j !== i) })}
              >
                <Icon name="x" />
              </button>
            </li>
          );
        })}
      </ul>
      <label className="file-label">
        <span>{t("es.upload")}</span>
        <input
          type="file"
          accept="application/pdf,image/png,image/jpeg"
          onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])}
        />
      </label>
      <ErrorNotice error={err} />
      <div className="footer-bar">
        <Button variant="primary" busy={busy} onClick={save}>
          {t("es.saveTemplate")}
        </Button>
      </div>
    </Card>
  );
}
