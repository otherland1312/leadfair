// @relation(REQ-F-072, US-351, US-356, US-351-AC2, scope=file)
// Live analytics + daily debrief: counters per event and source, CRM status, the
// debrief numbers (today by contact type and rating, A-leads, promises open, unassigned, in the CRM).
// works council: team totals by default; per-person rows only when an owner switched
// them on. At phone width the numbers come first. Polls 15 s.
import { useEffect } from "react";
import { api } from "../api.ts";
import type { Analytics } from "../api-types.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Link } from "../router.tsx";
import { useApp } from "../state.tsx";
import { Card, Empty, ErrorNotice, Loading, Notice, PageHeader, syncWord, useLoad } from "../ui.tsx";
import { Counter } from "./sync-errors.tsx";
import { useTypeWord } from "./office.tsx";
import "./privacy.css";

export function Analytics() {
  const { t, dateTime, lang } = useI18n();
  const g = useI18n().t;
  const { eventId, can } = useApp();
  const d = useLoad<Analytics>(
    () => api("GET", `/api/dashboard/analytics${eventId ? `?event=${eventId}` : ""}`),
    [eventId],
  );
  useEffect(() => {
    const id = setInterval(d.reload, 15_000);
    return () => clearInterval(id);
  }, [eventId]);
  const x = d.data;
  const label = (k: string) => (k === "none" ? g("an.none") : k);
  const typeWord = useTypeWord();
  return (
    <div className="debrief">
      <PageHeader
        title={t("an.title")}
        sub={x ? <span aria-live="polite">{t("an.updated", { t: dateTime(x.at) })}</span> : undefined}
      />
      {x && (
        <div className="counters" data-testid="debrief-counters">
          <Counter n={x.today} label={t("an.today")} />
          <Counter n={x.aLeads} label={g("an.aLeads")} />
          <Counter n={x.promisesOpen} label={g("an.promisesOpen")} />
          <Counter n={x.unassigned} label={g("an.unassigned")} />
        </div>
      )}
      <ErrorNotice error={d.error} onRetry={d.reload} />
      {!x && d.loading && <Loading />}
      {x && (
        <>
          <div className="counters counters-debrief">
            <Counter n={x.total} label={t("an.total")} />
            <Counter n={x.lastHour} label={t("an.lastHour")} />
            <Counter n={x.inCrm} label={g("an.inCrm")} />
            <Counter n={x.hot} label={t("an.hot")} />
          </div>
          {x.total === 0 ? (
            <Empty icon="chart">{t("an.empty")}</Empty>
          ) : (
            <div className="grid3">
              <Breakdown
                title={g("an.byType")}
                rows={x.todayByType.map((r) => ({
                  key: r.key === "none" ? label(r.key) : typeWord(r.key),
                  count: r.count,
                }))}
                total={Math.max(1, x.today)}
              />
              <Breakdown
                title={g("an.byRating")}
                rows={x.todayByRating.map((r) => ({
                  key: r.label ? (lang === "de" ? r.label.de : r.label.en) : label(r.key),
                  count: r.count,
                }))}
                total={Math.max(1, x.today)}
              />
              <Breakdown
                title={t("an.bySync")}
                rows={["synced", "pending", "review", "error"].map((k) => ({
                  key: syncWord(k, lang),
                  count: x.sync[k as keyof Analytics["sync"]],
                }))}
                total={x.total}
              />
              {x.perPerson && x.byUser && (
                <Breakdown title={t("an.byUser")} rows={x.byUser} total={x.total} testId="per-person" />
              )}
              <Breakdown
                title={t("an.bySource")}
                rows={x.bySource.map((r) => ({ key: t(`source.${r.key}` as Key), count: r.count }))}
                total={x.total}
              />
              <Breakdown title={t("an.byEvent")} rows={x.byEvent} total={x.total} />
            </div>
          )}
          {x.doi.total > 0 && (
            <p data-testid="doi-tile">
              {can("privacy.manage") ? (
                <Link to="/privacy?tab=doi">{g("pr.doi.tile", { c: x.doi.confirmed, n: x.doi.total })}</Link>
              ) : (
                g("pr.doi.tile", { c: x.doi.confirmed, n: x.doi.total })
              )}
            </p>
          )}
          {!x.perPerson && (
            <Notice tone="info">
              <span data-testid="team-only">{g("an.teamOnly")}</span>{" "}
              {can("privacy.manage") && <Link to="/privacy?tab=stats">{g("an.teamOnlyLink")}</Link>}
            </Notice>
          )}
        </>
      )}
    </div>
  );
}

function Breakdown({
  title,
  rows,
  total,
  testId,
}: {
  title: string;
  rows: { key: string; count: number }[];
  total: number;
  testId?: string;
}) {
  return (
    <Card title={title}>
      <table className="table compact-table" data-testid={testId}>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <th scope="row">{r.key}</th>
              <td className="num">{r.count}</td>
              <td className="bar-cell" aria-hidden="true">
                <meter className="bar" min={0} max={Math.max(1, total)} value={r.count} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}
