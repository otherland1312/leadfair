// @relation(US-421-AC2, REQ-F-081, REQ-F-080, scope=file)
// Webhooks: the workspace's subscriptions and their delivery log, with "Replay" for a
// delivery that succeeded or gave up. The page calls the public API (/v1/webhooks…) with the console session,
// so the UI and the OpenAPI document cannot drift apart (parity: the same operations, the same
// permission webhook.read / webhook.manage).
import { useEffect, useState } from "react";
import { useI18n, type Key } from "../i18n/index.tsx";
import { useApp } from "../state.tsx";
import { Button, Card, Empty, ErrorNotice, Loading, PageHeader, Pill, useAnnounce, useLoad } from "../ui.tsx";
import { v1 } from "./office.tsx";

interface Sub {
  id: string;
  url: string;
  eventTypes: string[];
  status: "active" | "unverified" | "disabled";
  description: string | null;
}
interface Delivery {
  id: string;
  eventType: string;
  status: "pending" | "delivering" | "retrying" | "succeeded" | "dead";
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: string;
  redeliveryOf: string | null;
}

export function Webhooks() {
  const { t } = useI18n();
  const subs = useLoad<{ data: Sub[] }>(
    async () => (await v1<{ data: Sub[] }>("GET", "/v1/webhooks?limit=100")).data,
    [],
  );
  const [sel, setSel] = useState<string | null>(null);
  useEffect(() => {
    if (!sel && subs.data?.data[0]) setSel(subs.data.data[0].id);
  }, [subs.data]);
  const cur = subs.data?.data.find((s) => s.id === sel) ?? null;
  return (
    <>
      <PageHeader title={t("hook.title")} sub={t("hook.sub")} />
      <ErrorNotice error={subs.error} onRetry={subs.reload} />
      {subs.loading && !subs.data ? (
        <Loading />
      ) : !subs.data?.data.length ? (
        <Empty>{t("hook.empty")}</Empty>
      ) : (
        <div className="split hooks">
          <Card title={t("hook.subs")}>
            <ul className="plain">
              {subs.data.data.map((s) => (
                <li key={s.id}>
                  <button
                    className={`hook-sub ${s.id === sel ? "hook-sub-on" : ""}`}
                    aria-pressed={s.id === sel}
                    onClick={() => setSel(s.id)}
                  >
                    <strong>{s.description || s.url}</strong>
                    <span className="sub">{s.url}</span>
                    <span className="row tight">
                      <Pill tone={s.status === "active" ? "success" : s.status === "disabled" ? "danger" : "warning"}>
                        {t(`hook.status.${s.status}` as Key)}
                      </Pill>
                      <span className="hint">{t("hook.events", { list: s.eventTypes.join(", ") })}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </Card>
          {cur && <Deliveries sub={cur} />}
        </div>
      )}
    </>
  );
}

function Deliveries({ sub }: { sub: Sub }) {
  const { t, dateTime } = useI18n();
  const { can } = useApp();
  const d = useLoad<{ data: Delivery[] }>(
    async () => (await v1<{ data: Delivery[] }>("GET", `/v1/webhooks/${sub.id}/deliveries?limit=50`)).data,
    [sub.id],
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  const replay = async (x: Delivery) => {
    setBusy(x.id);
    setErr(null);
    try {
      await v1("POST", `/v1/webhooks/${sub.id}/deliveries/${x.id}/redeliver`);
      say(t("hook.replayed"), "success");
      d.reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const tone = (s: Delivery["status"]) => (s === "succeeded" ? "success" : s === "dead" ? "danger" : "info");
  return (
    <Card title={t("hook.deliveriesOf", { url: sub.description || sub.url })}>
      {live}
      <ErrorNotice error={err || d.error} onRetry={d.error ? d.reload : undefined} />
      {d.loading && !d.data ? (
        <Loading />
      ) : !d.data?.data.length ? (
        <Empty>{t("hook.noDeliveries")}</Empty>
      ) : (
        <div className="table-wrap">
          <table className="table" data-testid="deliveries">
            <caption className="sr-only">{t("hook.deliveries")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("hook.col.event")}</th>
                <th scope="col">{t("hook.col.status")}</th>
                <th scope="col">{t("hook.col.attempts")}</th>
                <th scope="col">{t("hook.col.at")}</th>
                <th scope="col">
                  <span className="sr-only">{t("hook.replay")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {d.data.data.map((x) => (
                <tr key={x.id} data-status={x.status}>
                  <td>
                    <code>{x.eventType}</code>
                    {x.redeliveryOf && <span className="sub">{t("hook.replayCopy")}</span>}
                  </td>
                  <td>
                    <Pill tone={tone(x.status)}>{t(`hook.d.${x.status}` as Key)}</Pill>
                    {x.lastError && x.status !== "succeeded" && (
                      <span className="sub">
                        {t("hook.lastError", { e: x.lastStatusCode ? `${x.lastStatusCode}` : x.lastError })}
                      </span>
                    )}
                  </td>
                  <td className="num">{x.attempts}</td>
                  <td>{dateTime(x.createdAt)}</td>
                  <td>
                    {can("webhook.manage") &&
                      (x.status === "succeeded" || x.status === "dead") &&
                      sub.status === "active" && (
                        <Button
                          busy={busy === x.id}
                          icon="sync"
                          aria-label={t("hook.replayOf", { type: x.eventType, at: dateTime(x.createdAt) })}
                          onClick={() => replay(x)}
                        >
                          {t("hook.replay")}
                        </Button>
                      )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
