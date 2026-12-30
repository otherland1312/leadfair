// @relation(REQ-F-064, US-332, scope=file)
// CRM error queue: counters, errors grouped by cause with the closest valid value
// ("Use and send", "Apply to the N others"), plain reasons, the error code only under "Details",
// fix-and-send for missing identity fields, retry all. Retries reuse the same external id, so nothing is
// written twice.
import { useState } from "react";
import { api } from "../api.ts";
import type { Analytics, Integration } from "../api-types.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Link } from "../router.tsx";
import { useApp } from "../state.tsx";
import {
  Button,
  Card,
  Empty,
  ErrorNotice,
  Loading,
  PageHeader,
  TextInput,
  syncWord,
  useAnnounce,
  useLoad,
} from "../ui.tsx";
import { countsChanged, crmName } from "./office.tsx";

interface ErrRow {
  leadId: string;
  eventId: string;
  contact: Record<string, string | undefined>;
  reason: string;
  code: string | null;
  attempts: number;
  integration: string | null;
  at: string;
  suggestion: { field: string; label?: string; object: string; sent: string; value: string; similar: number } | null;
}

export function SyncErrors() {
  const { t, dateTime, lang } = useI18n();
  const { eventId, can } = useApp();
  const q = eventId ? `?event=${eventId}` : "";
  const errs = useLoad<ErrRow[]>(() => api("GET", `/api/sync-errors${q}`), [eventId]);
  const an = useLoad<Analytics | null>(
    () => (can("analytics.read") ? api("GET", `/api/dashboard/analytics${q}`) : Promise.resolve(null)),
    [eventId],
  );
  const ints = useLoad<Integration[] | null>(
    () =>
      can("integration.manage")
        ? api<Integration[]>("GET", "/api/integrations").catch(() => null)
        : Promise.resolve(null),
    [],
  );
  const [sel, setSel] = useState<string | null>(null);
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  const reload = () => (errs.reload(), an.reload(), countsChanged());
  const retry = async (leadId: string, contact?: Record<string, string>) => {
    setBusy(leadId);
    setErr(null);
    try {
      await api("POST", `/api/sync-errors/${leadId}/retry`, contact && Object.keys(contact).length ? { contact } : {});
      say(t("err.queued", { n: 1 }));
      setEdit({});
      reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const fix = async (r: ErrRow, applyToSimilar: boolean) => {
    const s = r.suggestion!;
    setBusy(`${r.leadId}:${applyToSimilar}`);
    setErr(null);
    try {
      const out = await api<{ queued: number }>("POST", `/api/sync-errors/${r.leadId}/fix`, {
        field: s.field,
        value: s.value,
        applyToSimilar,
      });
      say(t("fixq.sent", { n: out.queued }), "success");
      reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const retryAll = async () => {
    setBusy("all");
    setErr(null);
    try {
      const r = await api<{ queued: number }>("POST", "/api/sync-errors/retry-all", {});
      say(t("err.queued", { n: r.queued }));
      reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const s = an.data?.sync;
  const rows = errs.data ?? [];
  // @relation(US-332, scope=range_start)
  // One group per cause (picklist field + rejected value); the rest stays one list
  const groups = new Map<string, ErrRow[]>();
  // @relation(US-332, scope=range_end)
  for (const r of rows)
    if (r.suggestion)
      groups.set(`${r.code}|${r.suggestion.field}|${r.suggestion.sent}`, [
        ...(groups.get(`${r.code}|${r.suggestion.field}|${r.suggestion.sent}`) ?? []),
        r,
      ]);
  const other = rows.filter((r) => !r.suggestion);
  const crmOf = (key: string | null) => crmName(ints.data?.find((i) => i.id === key)?.kind) ?? t("fixq.theCrm");
  const selected = other.find((e) => e.leadId === sel) ?? other[0] ?? null;
  const nameOf = (e: ErrRow) =>
    [e.contact.firstName, e.contact.lastName].filter(Boolean).join(" ") || e.contact.email || e.leadId.slice(0, 8);
  return (
    <>
      {live}
      <PageHeader
        title={t("err.title")}
        sub={t("err.promise")}
        actions={
          can("lead.sync_retry") && rows.length > 0 ? (
            <Button icon="sync" busy={busy === "all"} onClick={retryAll}>
              {t("err.retryAll")}
            </Button>
          ) : null
        }
      />
      {s && (
        <div className="counters">
          <Counter n={s.synced} label={syncWord("synced", lang)} />
          <Counter n={s.pending} label={syncWord("pending", lang)} />
          <Counter n={s.review} label={syncWord("review", lang)} />
          <Counter n={s.error} label={syncWord("error", lang)} danger={s.error > 0} testId="counter-error" />
        </div>
      )}
      <ErrorNotice error={err || errs.error} onRetry={errs.error ? errs.reload : undefined} />
      {errs.loading && !errs.data ? (
        <Loading />
      ) : !rows.length ? (
        <Empty icon="check">{t("err.empty")}</Empty>
      ) : (
        <div className="stack">
          {[...groups.values()].map((g) => {
            const first = g[0]!;
            const sg = first.suggestion!;
            return (
              <Card
                key={`${first.code}|${sg.field}|${sg.sent}`}
                headingLevel={3}
                title={t("fixq.group", {
                  field: sg.label ?? sg.field,
                  sent: sg.sent,
                  crm: crmOf(first.integration),
                  n: g.length,
                })}
                className="fix-group"
              >
                <p>
                  {t("fixq.suggest")}: <strong data-testid="suggested-value">{sg.value}</strong>
                </p>
                <ul className="plain">
                  {g.map((r) => (
                    <li key={r.leadId}>
                      <Link to={`/leads/${r.leadId}`}>{nameOf(r)}</Link>{" "}
                      <span className="muted">{r.contact.company}</span>
                    </li>
                  ))}
                </ul>
                {can("lead.sync_retry", first.eventId) && (
                  <div className="row">
                    <Button
                      variant={g.length > 1 ? "secondary" : "primary"}
                      busy={busy === `${first.leadId}:false`}
                      onClick={() => fix(first, false)}
                    >
                      {t("fixq.useFor", { name: nameOf(first) })}
                    </Button>
                    {g.length > 1 && (
                      <Button variant="primary" busy={busy === `${first.leadId}:true`} onClick={() => fix(first, true)}>
                        {t("fixq.applyAll", { n: g.length })}
                      </Button>
                    )}
                  </div>
                )}
                <Details code={first.code} reason={first.reason} />
              </Card>
            );
          })}
          {other.length > 0 && (
            <div className="split">
              <div className="card table-wrap">
                <table className="table">
                  <caption className="sr-only">{t("fixq.other")}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{t("leads.col.name")}</th>
                      <th scope="col">{t("err.detailTitle")}</th>
                      <th scope="col">{t("leads.col.captured")}</th>
                      <th scope="col">
                        <span className="sr-only">{t("err.retry")}</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {other.map((e) => (
                      <tr key={e.leadId} className={selected?.leadId === e.leadId ? "row-selected" : ""}>
                        <td>
                          <button
                            className="link-btn"
                            onClick={() => (setSel(e.leadId), setEdit({}))}
                            aria-pressed={selected?.leadId === e.leadId}
                          >
                            <strong>{nameOf(e)}</strong>
                          </button>
                          <span className="sub">{e.contact.company}</span>
                        </td>
                        <td>
                          {e.reason}
                          <span className="sub">{t("err.attempts", { n: e.attempts })}</span>
                        </td>
                        <td>{dateTime(e.at)}</td>
                        <td>
                          {can("lead.sync_retry", e.eventId) && (
                            <Button busy={busy === e.leadId} icon="sync" onClick={() => retry(e.leadId)}>
                              {t("err.retry")}
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {selected && (
                <Card title={<Link to={`/leads/${selected.leadId}`}>{nameOf(selected)}</Link>} className="detail-panel">
                  <p className="eyebrow">{t("err.detailTitle")}</p>
                  <div className="notice notice-danger" role="note">
                    <div className="notice-body">
                      <p>{selected.reason}</p>
                    </div>
                  </div>
                  <Details code={selected.code} />
                  {can("lead.update", selected.eventId) &&
                    (["email", "lastName", "company"] as const).map((k) => (
                      <TextInput
                        key={`${selected.leadId}-${k}`}
                        label={t(`field.${k}` as Key)}
                        defaultValue={selected.contact[k] ?? ""}
                        onChange={(ev) => setEdit({ ...edit, [k]: ev.target.value })}
                      />
                    ))}
                  {can("lead.sync_retry", selected.eventId) && (
                    <Button
                      variant="primary"
                      busy={busy === selected.leadId}
                      onClick={() => retry(selected.leadId, edit)}
                    >
                      {t("err.fix")}
                    </Button>
                  )}
                </Card>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** raw codes only under a folded "Details" */
function Details({ code, reason }: { code: string | null; reason?: string }) {
  const { t } = useI18n();
  if (!code && !reason) return null;
  return (
    <details className="details">
      <summary>{t("fixq.details")}</summary>
      {reason && <p className="hint">{reason}</p>}
      {code && <code>{t("fixq.code", { code })}</code>}
    </details>
  );
}

function Counter({ n, label, danger, testId }: { n: number; label: string; danger?: boolean; testId?: string }) {
  return (
    <div className={`counter ${danger ? "counter-danger" : ""}`} data-testid={testId}>
      <strong>{n}</strong>
      <span>{label}</span>
    </div>
  );
}
export { Counter };
