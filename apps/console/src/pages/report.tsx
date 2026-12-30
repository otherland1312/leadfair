// @relation(US-352, US-356, scope=file)
// The management report of the selected event. Numbers first (a manager reads it in 30
// seconds): leads, top leads, cost per lead and per top lead; then the fair cost (entered here by the event manager,
// total or lines, audited), contact types, the rating split (score bands when the rating is off), lead quality,
// promises and the top conversations by name. Team totals only, unless the workspace enabled per-person numbers
// . The PDF (German by default, English) shows the same figures with the same formatting rules (fmt).
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CONTACT_TYPE, type ContactType } from "@leadfair/design-tokens/vocab";
import { api, ApiError, download, getSession } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Link } from "../router.tsx";
import { useApp } from "../state.tsx";
import {
  Button,
  Card,
  Check,
  Empty,
  ErrorNotice,
  Loading,
  Notice,
  PageHeader,
  TextInput,
  errorText,
  useLoad,
} from "../ui.tsx";
import "./report.css";

type Lang = "de" | "en";
interface Label {
  de: string;
  en: string;
}
interface Share {
  n: number;
  of: number;
}
const LINES = ["standSpace", "standBuild", "travel", "staff", "other"] as const;
type Line = (typeof LINES)[number];
interface Cost {
  totalCents: number;
  lines: Record<Line, number | null> | null;
  version: number;
}
interface Previous {
  name: string;
  endsOn: string | null;
  perLeadCents: number | null;
  perTopLeadCents: number | null;
}
interface PersonRow {
  key: string;
  kind: "member" | "device";
  name: string | null;
  conversations: number;
  leads: number;
  topLeads: number;
}
interface Report {
  event: {
    id: string;
    name: string;
    startsOn: string | null;
    endsOn: string | null;
    closed: boolean | null;
    timeZone: string;
  };
  generatedAt: string;
  costVisible: boolean;
  previous: Previous | null;
  cost: Cost | null;
  perPerson: boolean;
  crmConnected: boolean;
  figures: {
    conversations: number;
    byType: { key: ContactType; count: number }[];
    leads: number;
    split: { basis: "rating" | "score"; rows: { key: string; label: Label; count: number; top: boolean }[] };
    topLevel: { label: Label; count: number };
    cost: { totalCents: number; perLeadCents: number | null; perTopLeadCents: number | null } | null;
    quality: { email: Share; doi: Share; intention: Share; promise: Share; crm: Share | null };
    promises: { open: number; done: number };
    top: { name: string; company: string | null }[];
    perPerson: PersonRow[] | null;
  };
}

// ---- the PDF's display rules (apps/api/src/reports/render.ts fmt), so page and PDF print the same ----
const DASH = "—";
const loc = (l: Lang) => (l === "de" ? "de-DE" : "en-GB");
export const fmt = {
  int: (n: number, l: Lang) => new Intl.NumberFormat(loc(l)).format(n),
  eur: (c: number | null, l: Lang) =>
    c === null
      ? DASH
      : new Intl.NumberFormat(loc(l), {
          style: "currency",
          currency: "EUR",
          minimumFractionDigits: c % 100 ? 2 : 0,
          maximumFractionDigits: c % 100 ? 2 : 0,
        }).format(c / 100),
  eurExact: (c: number | null, l: Lang) =>
    c === null
      ? DASH
      : new Intl.NumberFormat(loc(l), {
          style: "currency",
          currency: "EUR",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(c / 100),
  pct: (s: Share, l: Lang) =>
    s.of > 0 ? (l === "de" ? `${Math.round((100 * s.n) / s.of)} %` : `${Math.round((100 * s.n) / s.of)}%`) : DASH,
  date: (d: string, l: Lang) =>
    new Intl.DateTimeFormat(loc(l), { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" }).format(
      new Date(`${d}T12:00:00Z`),
    ),
  dateTime: (iso: string, l: Lang, timeZone: string) =>
    new Intl.DateTimeFormat(loc(l), {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone,
    }).format(new Date(iso)),
  eurDelta: (c: number, l: Lang) =>
    new Intl.NumberFormat(loc(l), {
      style: "currency",
      currency: "EUR",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
      signDisplay: "exceptZero",
    })
      .format(c / 100)
      .replace("\u2212", "-"),
};

/** the PDF's file name, the same rule as the server (render.ts reportFileName) */
export function reportFileName(eventName: string, lang: Lang): string {
  const slug =
    eventName
      .replace(/ä/g, "ae")
      .replace(/ö/g, "oe")
      .replace(/ü/g, "ue")
      .replace(/Ä/g, "Ae")
      .replace(/Ö/g, "Oe")
      .replace(/Ü/g, "Ue")
      .replace(/ß/g, "ss")
      .replace(/ł/g, "l")
      .replace(/Ł/g, "L")
      .replace(/ı/g, "i")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .replace(/ø/g, "o")
      .replace(/Ø/g, "O")
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase()
      .slice(0, 60)
      .replace(/-$/, "") || "event";
  return `${lang === "de" ? "messebericht" : "fair-report"}-${slug}.pdf`;
}

export function ReportPage() {
  const { t, lang } = useI18n();
  const { eventId, events, can } = useApp();
  const d = useLoad<Report | null>(
    () => (eventId ? api("GET", `/api/events/${eventId}/report`) : Promise.resolve(null)),
    [eventId],
  );
  const [busy, setBusy] = useState<Lang | "print" | null>(null);
  const [live, announce, clearToast] = useToast();
  // print: the shell's navigation stays off the paper while this page is open (the Print button opens the PDF)
  useEffect(() => {
    document.body.classList.add("print-report");
    return () => document.body.classList.remove("print-report");
  }, []);
  const ev = events.find((e) => e.id === eventId);
  const title = t("report.title");
  if (!eventId)
    return (
      <>
        <PageHeader title={title} />
        <Empty icon="chart">{t("report.noEvent")}</Empty>
      </>
    );
  const x = d.data;
  const l = lang as Lang;
  const pdf = async (pl: Lang) => {
    setBusy(pl);
    try {
      await download(
        `/api/events/${eventId}/report.pdf?lang=${pl}`,
        reportFileName(x?.event.name ?? ev?.name ?? "event", pl),
      );
    } catch (e) {
      announce(errorText(t, e), "danger");
    } finally {
      setBusy(null);
    }
  };
  // Print opens the one-page server PDF (in the UI language) in a new tab, where the browser prints it as is.
  // The tab opens synchronously in the click (popup blockers), the PDF follows when it has loaded.
  const print = async () => {
    const w = window.open("", "_blank");
    setBusy("print");
    try {
      const s = getSession();
      const res = await fetch(`/api/events/${eventId}/report.pdf?lang=${l}`, {
        headers: {
          ...(s.token ? { authorization: `Bearer ${s.token}` } : {}),
          ...(s.tenantId ? { "x-tenant-id": s.tenantId } : {}),
        },
      });
      if (!res.ok)
        throw new ApiError(
          res.status,
          ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `http_${res.status}`,
        );
      const url = URL.createObjectURL(await res.blob());
      if (w) w.location.href = url;
      else window.location.assign(url);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      w?.close();
      announce(errorText(t, e), "danger");
    } finally {
      setBusy(null);
    }
  };
  // without the right to read the report there is nothing to download or retry
  const forbidden = d.error instanceof ApiError && d.error.status === 403;
  const dates = x ? [x.event.startsOn, x.event.endsOn].filter(Boolean).map((s) => fmt.date(s!, l)) : [];
  const sub = x
    ? [
        x.event.name,
        dates.length === 2 && dates[0] !== dates[1] ? `${dates[0]} – ${dates[1]}` : dates[0],
        t("report.asOf", { t: fmt.dateTime(x.generatedAt, l, x.event.timeZone) }),
        x.event.closed === false ? t("report.provisional") : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : ev?.name;
  return (
    <div className="report">
      <PageHeader
        title={title}
        sub={<span data-testid="report-sub">{sub}</span>}
        actions={
          forbidden ? undefined : (
            <div className="report-actions">
              <Button
                variant="primary"
                icon="download"
                busy={busy === "de"}
                onClick={() => void pdf("de")}
                data-testid="report-pdf-de"
              >
                {t("report.pdfDe")}
              </Button>
              <Button icon="download" busy={busy === "en"} onClick={() => void pdf("en")} data-testid="report-pdf-en">
                {t("report.pdfEn")}
              </Button>
              <Button variant="ghost" busy={busy === "print"} onClick={() => void print()} data-testid="report-print">
                {t("report.print")}
              </Button>
            </div>
          )
        }
      />
      {live}
      <ErrorNotice error={d.error} onRetry={forbidden ? undefined : d.reload} />
      {!x && d.loading && <Loading />}
      {x && (
        <Figures
          r={x}
          lang={l}
          canPrivacy={can("privacy.manage")}
          reload={d.reload}
          announce={announce}
          clearToast={clearToast}
        />
      )}
    </div>
  );
}

type Announce = (m: string, tone?: "success" | "danger" | "info") => void;

/** the console's toast region (as useAnnounce), plus a way to clear it (no stale success next to an error) */
function useToast(): [ReactNode, Announce, () => void] {
  const [m, setM] = useState<{ msg: string; tone: "success" | "danger" | "info" } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const say = useCallback<Announce>((msg, tone = "success") => {
    setM({ msg, tone });
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setM(null), 8000);
  }, []);
  const clear = useCallback(() => setM(null), []);
  const node = (
    <div className="toast-region" aria-live="polite" aria-atomic="true">
      {m && <div className={`toast toast-${m.tone}`}>{m.msg}</div>}
    </div>
  );
  return [node, say, clear];
}

function Figures({
  r,
  lang,
  canPrivacy,
  reload,
  announce,
  clearToast,
}: {
  r: Report;
  lang: Lang;
  canPrivacy: boolean;
  reload: () => void;
  announce: Announce;
  clearToast: () => void;
}) {
  const { t } = useI18n();
  const f = r.figures;
  const level = lang === "de" ? f.topLevel.label.de : f.topLevel.label.en;
  const lab = (x: Label) => (lang === "de" ? x.de : x.en);
  // the previous closed fair (with a cost) as reference for "was it worth it"
  const prev = r.costVisible ? r.previous : null;
  const vs = (cur: number | null | undefined, before: number | null) =>
    prev && cur !== null && cur !== undefined && before !== null
      ? t("report.vs", { d: fmt.eurDelta(cur - before, lang), name: prev.name })
      : null;
  const vsLead = vs(f.cost?.perLeadCents, prev?.perLeadCents ?? null);
  const vsTop = vs(f.cost?.perTopLeadCents, prev?.perTopLeadCents ?? null);
  const person = (x: PersonRow) =>
    x.kind === "device" ? t("report.p.device", { name: x.name ?? "?" }) : (x.name ?? t("report.p.former"));
  const quality: [Key, Share | null][] = [
    ["report.q.email", f.quality.email],
    ["report.q.doi", f.quality.doi],
    ["report.q.intention", f.quality.intention],
    ["report.q.promise", f.quality.promise],
    ["report.q.crm", f.quality.crm],
  ];
  return (
    <>
      <div className="counters report-kpis" data-testid="report-kpis">
        <div className="counter">
          <strong data-testid="kpi-leads">{fmt.int(f.leads, lang)}</strong>
          <span>{t("report.leads")}</span>
          <small>{t("report.leadsSub")}</small>
        </div>
        <div className="counter">
          <strong data-testid="kpi-top">{fmt.int(f.topLevel.count, lang)}</strong>
          <span>{t("report.top", { level })}</span>
        </div>
        <div className="counter">
          <strong data-testid="kpi-per-lead">
            {r.costVisible ? fmt.eurExact(f.cost?.perLeadCents ?? null, lang) : DASH}
          </strong>
          <span>{t("report.perLead")}</span>
          {vsLead && <small data-testid="kpi-per-lead-vs">{vsLead}</small>}
        </div>
        <div className="counter">
          <strong data-testid="kpi-per-top">
            {r.costVisible ? fmt.eurExact(f.cost?.perTopLeadCents ?? null, lang) : DASH}
          </strong>
          <span>{t("report.perTop")}</span>
          {vsTop && <small data-testid="kpi-per-top-vs">{vsTop}</small>}
        </div>
      </div>
      {prev && (
        <p className="report-note" data-testid="report-compare">
          {t("report.compare", {
            name: prev.name,
            lead: fmt.eurExact(prev.perLeadCents, lang),
            top: fmt.eurExact(prev.perTopLeadCents, lang),
          })}
        </p>
      )}

      {r.costVisible ? (
        <CostCard r={r} lang={lang} reload={reload} announce={announce} clearToast={clearToast} />
      ) : (
        <p className="report-note">{t("report.cost.hidden")}</p>
      )}

      {f.conversations === 0 ? (
        <Empty icon="chart">{t("report.empty")}</Empty>
      ) : (
        <>
          <div className="report-grid">
            <Card title={t("report.byType")}>
              <table className="table compact-table report-table" data-testid="report-types">
                <tbody>
                  {f.byType.map((x) => (
                    <tr key={x.key}>
                      <th scope="row">{CONTACT_TYPE[x.key]?.word[lang] ?? x.key}</th>
                      <td className="num">{fmt.int(x.count, lang)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th scope="row">{t("report.conversations")}</th>
                    <td className="num" data-testid="report-conversations">
                      {fmt.int(f.conversations, lang)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </Card>
            <Card title={f.split.basis === "rating" ? t("report.split") : t("report.splitScore")}>
              <table className="table compact-table report-table" data-testid="report-split">
                <tbody>
                  {f.split.rows.map((x) => (
                    <tr key={x.key}>
                      <th scope="row">{lab(x.label)}</th>
                      <td className="num">{fmt.int(x.count, lang)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th scope="row">{t("report.leadsTotal")}</th>
                    <td className="num">{fmt.int(f.leads, lang)}</td>
                  </tr>
                </tfoot>
              </table>
              {f.split.basis === "score" && (
                <p className="report-note" data-testid="report-score-note">
                  {t("report.scoreNote")}
                </p>
              )}
            </Card>
          </div>

          <Card title={t("report.quality")}>
            <table className="table compact-table report-table report-quality" data-testid="report-quality">
              <tbody>
                {quality.map(([k, s]) => (
                  <tr key={k} data-testid={`q-${k.slice("report.q.".length)}`}>
                    <th scope="row">{t(k)}</th>
                    <td className={`num report-muted${s ? "" : " report-nocrm"}`}>
                      {s ? t("report.of", { n: fmt.int(s.n, lang), of: fmt.int(s.of, lang) }) : t("report.noCrm")}
                    </td>
                    <td className="bar-cell" aria-hidden="true">
                      {s && <meter className="bar" min={0} max={Math.max(1, s.of)} value={s.n} />}
                    </td>
                    <td className="num report-pct">{s ? fmt.pct(s, lang) : DASH}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="report-promises" data-testid="report-promises">
              <strong>{t("report.promises")}:</strong>{" "}
              {t("report.promisesLine", { open: fmt.int(f.promises.open, lang), done: fmt.int(f.promises.done, lang) })}
            </p>
          </Card>

          <Card title={t("report.topList", { level })}>
            {f.top.length ? (
              <ul className="report-top" data-testid="report-top">
                {f.top.map((x, i) => (
                  <li key={i}>
                    <strong>{x.name}</strong>
                    {x.company ? <span> · {x.company}</span> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="report-muted">{t("report.noTop")}</p>
            )}
          </Card>

          {f.perPerson ? (
            <Card title={t("report.perPerson")}>
              <table className="table compact-table report-table" data-testid="report-per-person">
                <thead>
                  <tr>
                    <th scope="col">{t("report.p.name")}</th>
                    <th scope="col" className="num">
                      {t("report.p.conversations")}
                    </th>
                    <th scope="col" className="num">
                      {t("report.p.leads")}
                    </th>
                    <th scope="col" className="num">
                      {t("report.p.top")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {f.perPerson.map((x) => (
                    <tr key={x.key}>
                      <th scope="row">{person(x)}</th>
                      <td className="num">{fmt.int(x.conversations, lang)}</td>
                      <td className="num">{fmt.int(x.leads, lang)}</td>
                      <td className="num">{fmt.int(x.topLeads, lang)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          ) : (
            <p className="report-note" data-testid="report-team-only">
              {t("report.teamOnly")} {canPrivacy && <Link to="/privacy?tab=stats">{t("report.teamOnlyLink")}</Link>}
            </p>
          )}
        </>
      )}
    </>
  );
}

const MONEY = /^\d{1,9}([.,]\d{1,2})?$/;
/** "2.750,50" / "2750.50" / "2,750.50" -> 2750.5; null for empty; NaN for nonsense */
export function parseEuro(s: string): number | null {
  const v = s.replace(/\s|€/g, "");
  if (!v) return null;
  // the last separator with 1-2 digits after it is the decimal mark; other dots/commas group thousands
  const m = /^(.*?)(?:[.,](\d{1,2}))?$/.exec(v)!;
  const whole = m[1]!.replace(/[.,](?=\d{3}(\D|$))/g, "");
  const num = m[2] !== undefined ? `${whole}.${m[2]}` : whole;
  return MONEY.test(num) ? Number(num) : NaN;
}
const euroField = (cents: number | null | undefined) =>
  cents === null || cents === undefined ? "" : (cents / 100).toFixed(2).replace(/\.00$/, "");

function CostCard({
  r,
  lang,
  reload,
  announce,
  clearToast,
}: {
  r: Report;
  lang: Lang;
  reload: () => void;
  announce: Announce;
  clearToast: () => void;
}) {
  const { t } = useI18n();
  const cost = r.cost;
  const fromCost = () => ({
    split: Boolean(cost?.lines),
    total: euroField(cost?.totalCents),
    lines: Object.fromEntries(LINES.map((k) => [k, euroField(cost?.lines?.[k])])) as Record<Line, string>,
  });
  const [open, setOpen] = useState(false);
  const [split, setSplit] = useState(() => fromCost().split);
  const [total, setTotal] = useState(() => fromCost().total);
  const [lines, setLines] = useState<Record<Line, string>>(() => fromCost().lines);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<Partial<Record<Line | "total", string>>>({});
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const resetValues = () => {
    const c = fromCost();
    setSplit(c.split);
    setTotal(c.total);
    setLines(c.lines);
    setFieldError({});
    setConfirmRemove(false);
  };
  /** the form always starts from the saved cost (on open and on Cancel; new saved values replace the fields) */
  const resetFromCost = () => {
    resetValues();
    setError(null);
  };
  useEffect(resetValues, [r.cost]);
  const parsedLines = LINES.map((k) => [k, parseEuro(lines[k])] as const);
  const badLines = parsedLines.filter(([, v]) => Number.isNaN(v)).map(([k]) => k);
  const sumCents = parsedLines.reduce((s, [, v]) => s + (v && !Number.isNaN(v) ? Math.round(v * 100) : 0), 0);
  const close = () => {
    resetFromCost();
    setOpen(false);
  };
  const send = async (body: unknown, done: Key) => {
    setBusy(true);
    setError(null);
    try {
      await api("PUT", `/api/events/${r.event.id}/report/cost`, body);
      announce(t(done), "success");
      setOpen(false);
      reload();
    } catch (err) {
      const msg =
        err instanceof ApiError && err.status === 409
          ? t("report.cost.conflict")
          : err instanceof ApiError && err.code === "cost_zero"
            ? t("report.cost.zero")
            : errorText(t, err);
      setError(msg);
      clearToast();
      if (err instanceof ApiError && err.status === 409) reload();
    } finally {
      setBusy(false);
    }
  };
  const fail = (fields: Partial<Record<Line | "total", string>>, msg: string) => {
    setFieldError(fields);
    setError(msg);
    clearToast(); // an earlier "Cost saved." must not stand next to the error
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const version = cost ? { version: cost.version } : {};
    if (split) {
      if (badLines.length) {
        const first = t(`report.line.${badLines[0]}` as Key);
        return fail(
          Object.fromEntries(badLines.map((k) => [k, t("report.cost.invalid")])),
          t("report.cost.invalidField", { field: first }),
        );
      }
      if (sumCents === 0) return fail({}, t("report.cost.zero"));
      return send({ lines: Object.fromEntries(parsedLines.map(([k, v]) => [k, v])), ...version }, "report.cost.saved");
    }
    const v = parseEuro(total);
    if (Number.isNaN(v))
      return fail(
        { total: t("report.cost.invalid") },
        t("report.cost.invalidField", { field: t("report.cost.totalField") }),
      );
    if (v === 0) return fail({ total: t("report.cost.zeroField") }, t("report.cost.zero"));
    return send({ total: v, ...version }, "report.cost.saved");
  };
  return (
    <Card
      title={t("report.cost.title")}
      className="report-cost"
      actions={
        !open && (
          <Button
            icon={cost ? undefined : "plus"}
            onClick={() => {
              resetFromCost();
              setOpen(true);
            }}
            data-testid="cost-edit"
          >
            {cost ? t("report.cost.change") : t("report.cost.edit")}
          </Button>
        )
      }
    >
      {cost ? (
        <div data-testid="cost-summary">
          <p className="report-cost-total">
            {t("report.cost.total")}: <strong data-testid="cost-total">{fmt.eur(cost.totalCents, lang)}</strong>
          </p>
          {cost.lines && (
            <p className="report-muted">
              {LINES.filter((k) => cost.lines![k] !== null)
                .map((k) => `${t(`report.line.${k}` as Key)} ${fmt.eur(cost.lines![k], lang)}`)
                .join(" · ")}
            </p>
          )}
        </div>
      ) : (
        !open && <p className="report-muted">{t("report.cost.none")}</p>
      )}
      {open && (
        <form className="report-cost-form" onSubmit={(e) => void save(e)} noValidate>
          <Check
            label={t("report.cost.split")}
            checked={split}
            onChange={(e) => setSplit(e.currentTarget.checked)}
            data-testid="cost-split"
          />
          {split ? (
            <>
              <div className="report-lines">
                {LINES.map((k) => (
                  <TextInput
                    key={k}
                    label={t(`report.line.${k}` as Key)}
                    inputMode="decimal"
                    value={lines[k]}
                    error={fieldError[k] ?? null}
                    onChange={(e) => {
                      setLines({ ...lines, [k]: e.currentTarget.value });
                      setFieldError({ ...fieldError, [k]: undefined });
                    }}
                    data-testid={`cost-${k}`}
                  />
                ))}
              </div>
              <p aria-live="polite" data-testid="cost-sum">
                {t("report.cost.sum", { v: badLines.length ? DASH : fmt.eur(sumCents, lang) })}
              </p>
            </>
          ) : (
            <TextInput
              label={t("report.cost.totalField")}
              inputMode="decimal"
              value={total}
              error={fieldError.total ?? null}
              onChange={(e) => {
                setTotal(e.currentTarget.value);
                setFieldError({});
              }}
              data-testid="cost-total-input"
            />
          )}
          {error && (
            <Notice tone="danger">
              <span data-testid="cost-error">{error}</span>
            </Notice>
          )}
          <p className="hint">{t("report.cost.hint")}</p>
          <div className="report-cost-actions">
            <Button variant="primary" type="submit" busy={busy} data-testid="cost-save">
              {t("report.cost.save")}
            </Button>
            <Button variant="ghost" type="button" onClick={close}>
              {t("report.cost.cancel")}
            </Button>
            {cost &&
              (confirmRemove ? (
                <Button
                  variant="danger"
                  type="button"
                  busy={busy}
                  onClick={() => void send({ version: cost.version }, "report.cost.removed")}
                  data-testid="cost-remove-confirm"
                >
                  {t("report.cost.removeConfirm")}
                </Button>
              ) : (
                <Button variant="danger" type="button" onClick={() => setConfirmRemove(true)} data-testid="cost-remove">
                  {t("report.cost.remove")}
                </Button>
              ))}
          </div>
        </form>
      )}
    </Card>
  );
}
