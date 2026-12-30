// @relation(US-411, scope=file)
// Devices (XG-TR-2/3): device, person, last seen, app version, unsent; sorted by unsent first. "Wipe"
// states the unsent count before it runs; the phone empties itself on its next connection and shows "Signed out
// by your admin". Rendered on the Team page for owners and admins (no route of its own: app.tsx stays unchanged).
import { useState } from "react";
import { api } from "../api.ts";
import { useI18n } from "../i18n/index.tsx";
import { Button, Card, Empty, ErrorNotice, Loading, Notice, Pill, useAnnounce, useLoad } from "../ui.tsx";

interface DeviceRow {
  id: string;
  person: string | null;
  kind: "member" | "device_key";
  appVersion: string | null;
  lastSeen: string;
  pending: number | null;
  wipeRequestedAt: string | null;
  wipedAt: string | null;
  memberRemoved: boolean;
}

/** "2 h ago" style relative time for the last-seen column */
export function ago(iso: string, lang: "de" | "en", now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  const rtf = new Intl.RelativeTimeFormat(lang === "de" ? "de-DE" : "en-GB", { numeric: "auto" });
  if (s < 60) return rtf.format(-s, "second");
  if (s < 3600) return rtf.format(-Math.round(s / 60), "minute");
  if (s < 86_400) return rtf.format(-Math.round(s / 3600), "hour");
  return rtf.format(-Math.round(s / 86_400), "day");
}

export function Devices() {
  const { t, lang } = useI18n();
  const list = useLoad<DeviceRow[]>(() => api("GET", "/api/devices/overview"), []);
  const [confirm, setConfirm] = useState<DeviceRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  const wipe = async (d: DeviceRow) => {
    setBusy(true);
    setErr(null);
    try {
      await api("POST", `/api/devices/${encodeURIComponent(d.id)}/wipe`);
      setConfirm(null);
      say(t("dev.wipeDone"));
      list.reload();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={t("dev.title")}>
      {live}
      <p className="muted">{t("dev.sub")}</p>
      <ErrorNotice error={err || list.error} />
      {list.loading && !list.data ? (
        <Loading />
      ) : !list.data?.length ? (
        <Empty icon="phone">{t("dev.none")}</Empty>
      ) : (
        <div className="table-wrap">
          <table className="table" data-testid="devices">
            <caption className="sr-only">{t("dev.title")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("dev.colPerson")}</th>
                <th scope="col">{t("dev.colDevice")}</th>
                <th scope="col">{t("dev.colLastSeen")}</th>
                <th scope="col">{t("dev.colVersion")}</th>
                <th scope="col">{t("dev.colUnsent")}</th>
                <th scope="col">
                  <span className="sr-only">{t("dev.wipe")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((d) => (
                <tr key={d.id} data-testid={`device-${d.id}`}>
                  <td>
                    {d.person ?? t("dev.unknown")}
                    {d.memberRemoved && <div className="sub">{t("dev.removed")}</div>}
                  </td>
                  <td>
                    <code>{d.id}</code>
                  </td>
                  <td title={d.lastSeen}>{ago(d.lastSeen, lang)}</td>
                  <td>{d.appVersion ?? "–"}</td>
                  <td>{d.pending === null ? "–" : d.pending > 0 ? <Pill tone="warning">{d.pending}</Pill> : "0"}</td>
                  <td>
                    {d.wipedAt ? (
                      <Pill tone="neutral">{t("dev.wiped")}</Pill>
                    ) : d.wipeRequestedAt ? (
                      <Pill tone="info">{t("dev.wipeRequested")}</Pill>
                    ) : (
                      <Button
                        variant="ghost"
                        onClick={() => setConfirm(d)}
                        aria-label={`${t("dev.wipe")} ${d.person ?? d.id}`}
                      >
                        {t("dev.wipe")}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {confirm && (
        <Notice tone="danger">
          <div className="stack" role="alertdialog" aria-labelledby="wipe-title" data-testid="wipe-confirm">
            <strong id="wipe-title">{t("dev.wipeTitle")}</strong>
            <p>{confirm.pending === null ? t("dev.wipeUnknown") : t("dev.wipeBody", { n: confirm.pending })}</p>
            <div className="row">
              <Button variant="danger" busy={busy} onClick={() => wipe(confirm)}>
                {t("dev.wipeConfirm")}
              </Button>
              <Button variant="ghost" onClick={() => setConfirm(null)}>
                {t("dev.cancel")}
              </Button>
            </div>
          </div>
        </Notice>
      )}
    </Card>
  );
}
