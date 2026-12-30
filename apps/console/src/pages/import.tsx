// @relation(US-316, scope=file)
// Organiser export import: drop the CSV/XLSX of the
// organiser's lead service (LeadSuccess, Scan2Lead, DMAG-type) -> column mapping (remembered per organiser,
// preview of 5 rows) -> dry-run summary -> import -> per-row result (downloadable) -> undo within the window.
// The file goes up in parts under the 1 MB body cap; the server parses it and never keeps the bytes.
import { useEffect, useMemo, useState } from "react";
import { api, download } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { navigate, useLocation } from "../router.tsx";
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
  Pill,
  Select,
  TextInput,
  useAnnounce,
  useLoad,
} from "../ui.tsx";
import "./setup.css";

const TARGETS = [
  "badgeId",
  "fullName",
  "salutation",
  "firstName",
  "lastName",
  "email",
  "company",
  "jobTitle",
  "phone",
  "mobile",
  "street",
  "zip",
  "city",
  "country",
  "website",
  "scannedAt",
] as const;
type Target = (typeof TARGETS)[number];
type Mapping = Partial<Record<Target, string>>;
type Outcome = "matched" | "created" | "duplicate" | "error" | "skipped";
interface Job {
  id: string;
  eventId: string;
  organiser: string;
  fileName: string;
  status: "uploading" | "parsed" | "imported" | "undone" | "failed";
  headers: string[];
  rowCount: number | null;
  mapping: Mapping | null;
  options: { createUnmatched?: boolean };
  summary: (Summary & { remembered?: boolean; truncated?: boolean }) | null;
  error: string | null;
  createdAt: string;
  importedAt: string | null;
  undoUntil: string | null;
  canUndo: boolean;
  preview?: { n: number; cells: string[] }[];
}
interface Summary {
  rows: number;
  matched: number;
  created: number;
  duplicate: number;
  error: number;
  skipped: number;
  filled: number;
  matchedByEmail: number;
  withoutAnswers: number;
  nameConflicts: number;
}
interface Warning {
  code: string;
  n: number;
  lossy: boolean;
}
interface PlanRow {
  n: number;
  outcome: Outcome;
  reason: string | null;
  name: string | null;
  company: string | null;
  badgeId?: string | null;
}
const PART = 640 * 1024;
const TONE: Record<Outcome, "success" | "info" | "neutral" | "danger" | "warning"> = {
  matched: "success",
  created: "info",
  duplicate: "neutral",
  error: "danger",
  skipped: "warning",
};

/** reason codes -> words (EN/DE); several are joined by "|" */
function useReason() {
  const { t } = useI18n();
  return (reason: string | null) =>
    (reason ?? "")
      .split("|")
      .filter(Boolean)
      .map((r) => {
        const [code, param] = r.split(":", 2);
        return t(`imp.reason.${code}` as Key, { row: param ?? "" });
      })
      .join(" ");
}

function toB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function Import() {
  const { t } = useI18n();
  const { eventId, events, can } = useApp();
  const { query } = useLocation();
  const jobId = query.get("job");
  if (!eventId) return <Empty>{t("es.noEvent")}</Empty>;
  const ev = events.find((e) => e.id === eventId);
  if (!can("lead.update", eventId)) return <Empty>{t("app.notAllowed")}</Empty>;
  return (
    <>
      <PageHeader title={t("imp.title")} sub={ev?.name} />
      <p className="muted">{t("imp.sub")}</p>
      {jobId ? <JobView key={jobId} jobId={jobId} /> : <Upload eventId={eventId} />}
      <History eventId={eventId} current={jobId} />
    </>
  );
}

function Steps({ at }: { at: 1 | 2 | 3 | 4 }) {
  const { t } = useI18n();
  const names: Key[] = ["imp.step.file", "imp.step.columns", "imp.step.check", "imp.step.result"];
  return (
    <ol className="import-steps" aria-label={t("imp.steps")}>
      {names.map((k, i) => (
        <li key={k} aria-current={i + 1 === at ? "step" : undefined}>
          {i + 1}. {t(k)}
        </li>
      ))}
    </ol>
  );
}

function Upload({ eventId }: { eventId: string }) {
  const { t } = useI18n();
  const maps = useLoad<{
    remembered: { key: string; organiser: string }[];
    known: { key: string; organiser: string }[];
  }>(() => api("GET", "/api/import-mappings"), []);
  const [organiser, setOrganiser] = useState("");
  const [other, setOther] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const options = useMemo(() => {
    const seen = new Set<string>();
    const out: { value: string; label: string }[] = [];
    for (const o of [...(maps.data?.remembered ?? []), ...(maps.data?.known ?? [])]) {
      if (seen.has(o.organiser)) continue;
      seen.add(o.organiser);
      out.push({ value: o.organiser, label: o.organiser });
    }
    return [
      { value: "", label: t("imp.organiserDetect") },
      ...out,
      { value: "__other", label: t("imp.organiserOther") },
    ];
  }, [maps.data]);
  const start = async () => {
    if (!file) return setMsg(t("imp.pickFile"));
    if (file.size > 10 * 1024 * 1024) return setMsg(t("imp.tooBig"));
    const name = organiser === "__other" ? other.trim() : organiser;
    if (organiser === "__other" && !name) return setMsg(t("imp.nameOrganiser"));
    setMsg(null);
    setErr(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parts = Math.max(1, Math.ceil(bytes.length / PART));
      const job = await api<{ id: string }>("POST", `/api/events/${eventId}/imports`, {
        fileName: file.name.slice(0, 200),
        bytes: bytes.length,
        parts,
        ...(name ? { organiser: name } : {}),
      });
      for (let n = 0; n < parts; n++) {
        setProgress(t("imp.uploading", { n: n + 1, total: parts }));
        await api("PUT", `/api/imports/${job.id}/parts/${n}`, {
          data: toB64(bytes.subarray(n * PART, (n + 1) * PART)),
        });
      }
      navigate(`/import?job=${job.id}`);
    } catch (x) {
      setErr(x);
    } finally {
      setProgress(null);
    }
  };
  return (
    <Card title={t("imp.fileTitle")}>
      <Steps at={1} />
      <div className="stack">
        <div className="grid2">
          <Select
            label={t("imp.organiser")}
            hint={t("imp.organiserHint")}
            value={organiser}
            onChange={(e) => setOrganiser(e.target.value)}
            options={options}
          />
          {organiser === "__other" && (
            <TextInput
              label={t("imp.organiserName")}
              value={other}
              maxLength={80}
              onChange={(e) => setOther(e.target.value)}
            />
          )}
        </div>
        <label className="file-label">
          <span>{t("imp.file")}</span>
          <input
            type="file"
            accept=".csv,.txt,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            data-testid="import-file"
          />
        </label>
        <p className="hint">{t("imp.fileHint")}</p>
        {msg && <Notice tone="warning">{msg}</Notice>}
        {progress && <p role="status">{progress}</p>}
        <ErrorNotice error={err} />
        <div className="footer-bar">
          <Button variant="primary" icon="arrow" onClick={start} busy={Boolean(progress)}>
            {t("imp.upload")}
          </Button>
        </div>
      </div>
    </Card>
  );
}

function JobView({ jobId }: { jobId: string }) {
  const { t } = useI18n();
  const job = useLoad<Job>(() => api("GET", `/api/imports/${jobId}`), [jobId]);
  if (job.error) return <ErrorNotice error={job.error} onRetry={job.reload} />;
  if (!job.data) return <Loading />;
  const j = job.data;
  if (j.status === "failed")
    return (
      <Card title={t("imp.fileTitle")}>
        <Notice tone="danger">{t(`imp.fileError.${j.error ?? "bad_xlsx"}` as Key)}</Notice>
        <div className="footer-bar">
          <Button onClick={() => navigate("/import")}>{t("imp.again")}</Button>
        </div>
      </Card>
    );
  if (j.status === "uploading") return <Notice tone="warning">{t("imp.incomplete")}</Notice>;
  if (j.status === "parsed") return <MapAndCheck job={j} onDone={job.reload} />;
  return <Result job={j} onChange={job.reload} />;
}

function MapAndCheck({ job, onDone }: { job: Job; onDone: () => void }) {
  const { t } = useI18n();
  const reason = useReason();
  const [organiser, setOrganiser] = useState(job.organiser === "Organiser" ? "" : job.organiser);
  const [mapping, setMapping] = useState<Mapping>(job.mapping ?? {});
  const [createUnmatched, setCreate] = useState(false);
  const [dry, setDry] = useState<{ summary: Summary; rows: PlanRow[]; warnings: Warning[]; lossy: boolean } | null>(
    null,
  );
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => setDry(null), [mapping, createUnmatched]);
  // a mapping that loses data is never remembered without a deliberate tick
  useEffect(() => setRemember(dry ? !dry.lossy : true), [dry]);
  const body = (withRemember = false) => ({
    organiser: organiser.trim() || t("imp.organiserFallback"),
    mapping: Object.fromEntries(Object.entries(mapping).filter(([, v]) => v)),
    options: { createUnmatched },
    ...(withRemember ? { remember } : {}),
  });
  const used = new Map(
    Object.entries(mapping)
      .filter(([, v]) => v)
      .map(([k, v]) => [v, k]),
  );
  const check = async () => {
    if (!mapping.badgeId && !mapping.email && !mapping.lastName && !mapping.fullName) return setMsg(t("imp.needKey"));
    setMsg(null);
    setBusy("dry");
    setErr(null);
    try {
      setDry(await api("POST", `/api/imports/${job.id}/dry-run`, body()));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const run = async () => {
    setBusy("import");
    setErr(null);
    try {
      await api("POST", `/api/imports/${job.id}/import`, body(true));
      onDone();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <Card title={t("imp.columnsTitle", { file: job.fileName })}>
        <Steps at={dry ? 3 : 2} />
        {job.summary?.remembered && <Notice tone="success">{t("imp.remembered", { organiser: job.organiser })}</Notice>}
        {job.summary?.truncated && <Notice tone="warning">{t("imp.truncated", { n: job.rowCount ?? 0 })}</Notice>}
        <div className="stack">
          <TextInput
            label={t("imp.organiser")}
            hint={t("imp.organiserRemember")}
            value={organiser}
            maxLength={80}
            onChange={(e) => setOrganiser(e.target.value)}
          />
          <div className="map-grid" data-testid="column-mapping">
            {TARGETS.map((tg) => (
              <Select
                key={tg}
                label={t(`imp.target.${tg}` as Key)}
                value={mapping[tg] ?? ""}
                onChange={(e) => setMapping({ ...mapping, [tg]: e.target.value || undefined })}
                options={[
                  { value: "", label: t("imp.notInFile") },
                  ...job.headers.map((h) => ({
                    value: h,
                    label: used.has(h) && used.get(h) !== tg ? `${h} (${t(`imp.target.${used.get(h)}` as Key)})` : h,
                  })),
                ]}
              />
            ))}
          </div>
          <Check
            label={t("imp.createUnmatched")}
            checked={createUnmatched}
            onChange={(e) => setCreate(e.target.checked)}
          />
          <h3 className="h3">{t("imp.preview", { n: job.preview?.length ?? 0, total: job.rowCount ?? 0 })}</h3>
          <div className="table-scroll">
            <table className="table" data-testid="import-preview">
              <thead>
                <tr>
                  {job.headers.map((h) => (
                    <th key={h} scope="col">
                      {h}
                      {used.has(h) && <span className="hint"> → {t(`imp.target.${used.get(h)}` as Key)}</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(job.preview ?? []).map((r) => (
                  <tr key={r.n}>
                    {job.headers.map((h, i) => (
                      <td key={h}>{r.cells[i]}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {msg && <Notice tone="warning">{msg}</Notice>}
          <ErrorNotice error={err} />
          {!dry && (
            <div className="footer-bar">
              <Button variant="primary" icon="arrow" onClick={check} busy={busy === "dry"}>
                {t("imp.check")}
              </Button>
            </div>
          )}
        </div>
      </Card>
      {dry && (
        <Card title={t("imp.checkTitle")}>
          <p className="summary-line" data-testid="dry-summary" role="status">
            {t("imp.summary", {
              rows: dry.summary.rows,
              matched: dry.summary.matched,
              byEmail: dry.summary.matchedByEmail,
              created: dry.summary.created,
              duplicate: dry.summary.duplicate,
              error: dry.summary.error,
            })}
          </p>
          {dry.summary.skipped > 0 && <p>{t("imp.skippedLine", { n: dry.summary.skipped })}</p>}
          {dry.warnings.map((w) => (
            <Notice key={w.code} tone={w.lossy ? "warning" : "info"}>
              <span data-testid={`warn-${w.code}`}>{t(`imp.warn.${w.code}` as Key, { n: w.n })}</span>
            </Notice>
          ))}
          <Check
            label={
              dry.lossy
                ? t("imp.rememberLossy", { organiser: organiser.trim() || t("imp.organiserFallback") })
                : t("imp.remember", { organiser: organiser.trim() || t("imp.organiserFallback") })
            }
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            data-testid="remember-mapping"
          />
          {dry.rows.length > 0 && (
            <>
              <h3 className="h3">{t("imp.needsLook")}</h3>
              <RowTable rows={dry.rows} reason={reason} />
            </>
          )}
          <div className="footer-bar">
            <Button variant="ghost" onClick={() => setDry(null)}>
              {t("imp.changeColumns")}
            </Button>
            <Button
              variant="primary"
              icon="arrow"
              onClick={run}
              busy={busy === "import"}
              disabled={dry.summary.matched + dry.summary.created === 0}
              reason={dry.summary.matched + dry.summary.created === 0 ? t("imp.nothingToImport") : null}
            >
              {t("imp.run", { n: dry.summary.matched + dry.summary.created })}
            </Button>
          </div>
        </Card>
      )}
    </>
  );
}

function RowTable({ rows, reason }: { rows: PlanRow[]; reason: (r: string | null) => string }) {
  const { t } = useI18n();
  return (
    <div className="table-scroll">
      <table className="table" data-testid="row-results">
        <thead>
          <tr>
            <th scope="col">{t("imp.col.row")}</th>
            <th scope="col">{t("imp.col.result")}</th>
            <th scope="col">{t("imp.col.who")}</th>
            <th scope="col">{t("imp.col.reason")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.n}>
              <td>{r.n}</td>
              <td>
                <Pill tone={TONE[r.outcome]}>{t(`imp.outcome.${r.outcome}` as Key)}</Pill>
              </td>
              <td>{[r.name, r.company].filter(Boolean).join(" · ") || "–"}</td>
              <td>{reason(r.reason)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Result({ job, onChange }: { job: Job; onChange: () => void }) {
  const { t, dateTime, lang } = useI18n();
  const reason = useReason();
  const [filter, setFilter] = useState<"" | Outcome>("");
  const [offset, setOffset] = useState(0);
  const rows = useLoad<PlanRow[]>(
    () => api("GET", `/api/imports/${job.id}/rows?limit=100&offset=${offset}${filter ? `&outcome=${filter}` : ""}`),
    [job.id, filter, offset, job.status],
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [confirm, setConfirm] = useState(false);
  const [undo, setUndo] = useState<{ removed: number; restored: number; kept: { n: number; reason: string }[] } | null>(
    null,
  );
  const [live, say] = useAnnounce();
  const s = job.summary!;
  const doUndo = async () => {
    setBusy("undo");
    setErr(null);
    try {
      const r = await api<{ removed: number; restored: number; kept: { n: number; reason: string }[] }>(
        "POST",
        `/api/imports/${job.id}/undo`,
      );
      setUndo(r);
      setConfirm(false);
      say(t("imp.undone", { removed: r.removed, restored: r.restored }));
      onChange();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card title={job.status === "undone" ? t("imp.undoneTitle") : t("imp.resultTitle")}>
      {live}
      <Steps at={4} />
      <p className="summary-line" data-testid="result-summary">
        {t("imp.resultLine", {
          rows: s.rows,
          filled: s.filled,
          matched: s.matched,
          created: s.created,
          duplicate: s.duplicate,
          error: s.error,
        })}
      </p>
      {(s.withoutAnswers ?? 0) > 0 && job.status === "imported" && (
        <Notice tone="info">{t("imp.warn.without_answers", { n: s.withoutAnswers })}</Notice>
      )}
      {job.status === "imported" && job.canUndo && (
        <p className="hint">{t("imp.crmAfter", { when: dateTime(job.undoUntil) })}</p>
      )}
      {undo && (
        <Notice tone="success">
          {t("imp.undone", { removed: undo.removed, restored: undo.restored })}{" "}
          {undo.kept.length > 0 && t("imp.undoKept", { n: undo.kept.length })}
        </Notice>
      )}
      <div className="row">
        <Select
          label={t("imp.filter")}
          value={filter}
          onChange={(e) => (setFilter(e.target.value as Outcome | ""), setOffset(0))}
          options={[
            { value: "", label: t("imp.filterAll") },
            ...(["matched", "created", "duplicate", "error", "skipped"] as const).map((o) => ({
              value: o,
              label: t(`imp.outcome.${o}` as Key),
            })),
          ]}
        />
      </div>
      {rows.data ? <RowTable rows={rows.data} reason={reason} /> : <Loading />}
      <div className="row">
        {offset > 0 && (
          <Button variant="ghost" onClick={() => setOffset(Math.max(0, offset - 100))}>
            {t("imp.prev")}
          </Button>
        )}
        {rows.data?.length === 100 && (
          <Button variant="ghost" onClick={() => setOffset(offset + 100)}>
            {t("imp.next")}
          </Button>
        )}
      </div>
      <ErrorNotice error={err || rows.error} />
      {confirm && (
        <Notice tone="warning">
          <p>{t("imp.undoConfirm", { created: s.created, filled: s.filled })}</p>
          <div className="row">
            <Button variant="danger" onClick={doUndo} busy={busy === "undo"}>
              {t("imp.undoYes")}
            </Button>
            <Button variant="ghost" onClick={() => setConfirm(false)}>
              {t("app.cancel")}
            </Button>
          </div>
        </Notice>
      )}
      <div className="footer-bar">
        <Button
          variant="secondary"
          icon="download"
          onClick={() => download(`/api/imports/${job.id}/result.csv?lang=${lang}`, "import-result.csv").catch(setErr)}
        >
          {t("imp.download")}
        </Button>
        {job.status === "imported" && job.canUndo && !confirm && (
          <Button variant="ghost" onClick={() => setConfirm(true)}>
            {t("imp.undo", { when: dateTime(job.undoUntil) })}
          </Button>
        )}
        <Button variant="primary" onClick={() => navigate("/import")}>
          {t("imp.another")}
        </Button>
      </div>
    </Card>
  );
}

function History({ eventId, current }: { eventId: string; current: string | null }) {
  const { t, dateTime } = useI18n();
  const list = useLoad<Job[]>(() => api("GET", `/api/events/${eventId}/imports`), [eventId, current]);
  const done = (list.data ?? []).filter((j) => j.id !== current && (j.status === "imported" || j.status === "undone"));
  if (!done.length) return null;
  return (
    <Card title={t("imp.history")}>
      <ul className="plain">
        {done.map((j) => (
          <li key={j.id}>
            <a
              href={`/console/import?job=${j.id}`}
              onClick={(e) => (e.preventDefault(), navigate(`/import?job=${j.id}`))}
            >
              {j.organiser} · {j.fileName}
            </a>{" "}
            <span className="hint">
              {dateTime(j.importedAt)} · {t(j.status === "undone" ? "imp.statusUndone" : "imp.statusImported")}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
