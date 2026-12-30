// @relation(US-229-AC2, US-210-AC7, US-229-AC6, US-249-AC4, scope=file)
// Key accounts: the event manager's page for and the console side:
//   - "Customer recognition on" / "off: CRM not connected / scope missing / CRM not reachable" (GET /api/accounts/status)
//   - the key-account rule of the selected event as one choice: every customer account with an owner (default), a CRM
//     field condition, or an uploaded list; and the alert switch for the event (PUT /api/key-accounts/rule).
//     The field is picked from the CRM's own fields (label + type, GET /api/key-accounts/fields), the value from
//     the field's options; after saving, "Matches N accounts in your CRM (e.g. …)" or a warning for none.
//     The stored list is shown and edited line by line.
//   - team-level counts only: alerts sent and opened per kind, never per person (GET /api/signals/stats, BetrVG §87)
//   - owners / admins: deliveries that failed for good (dead letters, GET /api/signals/dead-letters)
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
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
  Select,
  TextArea,
  TextInput,
  useAnnounce,
  useLoad,
} from "../ui.tsx";

type Mode = "owned" | "field" | "list";
interface Rule {
  mode: Mode;
  fieldName: string | null;
  fieldValue: string | null;
  listCount: number;
  list?: string[];
  alertsEnabled: boolean;
  stored: boolean;
}
interface Stat {
  kind: string;
  signals: number;
  sent: number;
  opened: number | null;
}
interface Field {
  name: string;
  label: string;
  type: string;
  options: string[];
}
interface Dead {
  deliveries: {
    signalId: string;
    kind: string;
    channel: string;
    attempts: number;
    error: string | null;
    deadAt: string;
  }[];
  devices: {
    signalId: string;
    kind: string;
    deviceId: string;
    status: string;
    attempts: number;
    error: string | null;
    at: string;
  }[];
}

export function KeyAccounts() {
  const { t } = useI18n();
  const { eventId, events, can } = useApp();
  const ev = events.find((e) => e.id === eventId);
  const status = useLoad<{ status: "on" | "off"; reason: string | null }>(() => api("GET", "/api/accounts/status"), []);
  const rule = useLoad<Rule | null>(
    () => (eventId ? api("GET", `/api/key-accounts/rule?event=${eventId}`) : Promise.resolve(null)),
    [eventId],
  );
  const stats = useLoad<Stat[]>(
    () => (eventId ? api("GET", `/api/signals/stats?event=${eventId}`) : Promise.resolve([])),
    [eventId],
  );
  const dead = useLoad<Dead | null>(
    () => (can("audit.read") ? api("GET", "/api/signals/dead-letters") : Promise.resolve(null)),
    [],
  );
  const fields = useLoad<{ status: "ok" | "off"; reason: string | null; fields: Field[] } | null>(
    () => (eventId ? api("GET", `/api/key-accounts/fields?event=${eventId}`) : Promise.resolve(null)),
    [eventId],
  );
  const [preview, setPreview] = useState<{ n: number; examples: string[] } | null>(null);
  const [live, say] = useAnnounce();
  const [mode, setMode] = useState<Mode>("owned");
  const [field, setField] = useState("");
  const [value, setValue] = useState("");
  const [list, setList] = useState("");
  const [alerts, setAlerts] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => {
    const r = rule.data;
    if (!r) return;
    setMode(r.mode);
    setField(r.fieldName ?? "");
    setValue(r.fieldValue ?? "");
    setAlerts(r.alertsEnabled);
    setList((r.list ?? []).join("\n"));
  }, [rule.data]);

  const lines = list
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  const fieldList = fields.data?.fields ?? [];
  const picked = fieldList.find((f) => f.name === field) ?? null;
  const valid =
    mode === "owned" || (mode === "field" && !!picked && value.trim() !== "") || (mode === "list" && lines.length > 0);
  const why = valid ? null : mode === "field" ? t("keyacc.save.why.field") : t("keyacc.save.why.list");
  /** what the saved rule means in the CRM (the key accounts the phones would cache) */
  const check = async () => {
    if (!eventId) return;
    const top = await api<{ status: string; accounts: { name: string }[] }>(
      "GET",
      `/api/accounts/top?event=${eventId}`,
    ).catch(() => null);
    setPreview(
      top && top.status === "ok"
        ? { n: top.accounts.length, examples: top.accounts.slice(0, 3).map((a) => a.name) }
        : null,
    );
  };
  const save = async () => {
    if (!eventId) return;
    setBusy(true);
    setErr(null);
    try {
      // a stored list is kept when nothing new was pasted: send it again only when replaced
      const body = {
        mode,
        alertsEnabled: alerts,
        ...(mode === "field" ? { fieldName: field.trim(), fieldValue: value.trim() } : {}),
        ...(mode === "list" ? { list: lines } : {}),
      };
      rule.setData(await api<Rule>("PUT", `/api/key-accounts/rule?event=${eventId}`, body));
      say(t("keyacc.saved"));
      if (mode === "field") void check();
      else setPreview(null);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  const upload = async (f: File | undefined) => {
    if (!f) return;
    const text = await f.text();
    setList(
      text
        .split(/\r?\n/)
        .map((x) => x.replace(/^"|"$/g, "").trim())
        .filter(Boolean)
        .slice(0, 5000)
        .join("\n"),
    );
  };
  const off = status.data?.status === "off";

  return (
    <>
      {live}
      <PageHeader title={t("keyacc.title")} sub={ev ? ev.name : t("keyacc.noEvent")} />
      <div className="stack" data-testid="key-accounts">
        {status.data ? (
          <Notice tone={off ? "warning" : "success"}>
            <span data-testid={`recognition-${status.data.status}`}>
              {off
                ? t("keyacc.off", { reason: t(`keyacc.reason.${status.data.reason ?? "crm_down"}` as Key) })
                : t("keyacc.on")}
            </span>
          </Notice>
        ) : (
          <ErrorNotice error={status.error} onRetry={status.reload} />
        )}

        <Card title={t("keyacc.rule")}>
          {!eventId ? (
            <Empty>{t("keyacc.noEvent")}</Empty>
          ) : rule.loading && !rule.data ? (
            <Loading />
          ) : (
            <div className="stack">
              <ErrorNotice error={rule.error || err} onRetry={rule.error ? rule.reload : undefined} />
              <p className="muted">{t("keyacc.rule.sub")}</p>
              <Select
                label={t("keyacc.mode")}
                value={mode}
                onChange={(e) => setMode(e.target.value as Mode)}
                options={(["owned", "field", "list"] as const).map((m) => ({
                  value: m,
                  label: t(`keyacc.mode.${m}` as Key),
                }))}
                data-testid="keyacc-mode"
              />
              {mode === "field" &&
                (fields.loading && !fields.data ? (
                  <p className="muted">{t("keyacc.field.loading")}</p>
                ) : fields.data?.status !== "ok" ? (
                  <Notice tone="warning">
                    {t("keyacc.field.off", { reason: t(`keyacc.reason.${fields.data?.reason ?? "crm_down"}` as Key) })}
                  </Notice>
                ) : (
                  <div className="grid2">
                    <Select
                      label={t("keyacc.field")}
                      value={field}
                      onChange={(e) => (setField(e.target.value), setValue(""), setPreview(null))}
                      options={[
                        { value: "", label: t("keyacc.field.pick") },
                        ...fieldList.map((f) => ({
                          value: f.name,
                          label: t("keyacc.field.type", {
                            label: f.label,
                            type: t(`keyacc.field.type.${f.type}` as Key),
                          }),
                        })),
                      ]}
                      data-testid="keyacc-field"
                    />
                    {picked && picked.options.length ? (
                      <Select
                        label={t("keyacc.value")}
                        value={value}
                        onChange={(e) => (setValue(e.target.value), setPreview(null))}
                        options={[
                          { value: "", label: t("keyacc.value.pick") },
                          ...picked.options.map((o) => ({ value: o, label: o })),
                        ]}
                        data-testid="keyacc-value"
                      />
                    ) : (
                      <TextInput
                        label={t("keyacc.value")}
                        hint={t("keyacc.value.hint")}
                        value={value}
                        onChange={(e) => (setValue(e.target.value), setPreview(null))}
                        disabled={!picked}
                        data-testid="keyacc-value"
                      />
                    )}
                  </div>
                ))}
              {mode === "field" && preview && (
                <Notice tone={preview.n ? "success" : "warning"}>
                  <span data-testid={preview.n ? "keyacc-preview" : "keyacc-preview-none"}>
                    {preview.n
                      ? t("keyacc.preview", { n: preview.n, examples: preview.examples.join(", ") })
                      : t("keyacc.preview.none")}
                  </span>
                </Notice>
              )}
              {mode === "list" && (
                <div className="stack">
                  {rule.data?.mode === "list" && rule.data.listCount > 0 && (
                    <p className="muted" data-testid="keyacc-list-count">
                      {t("keyacc.list.current", { n: rule.data.listCount })}
                    </p>
                  )}
                  <TextArea
                    label={t("keyacc.list")}
                    hint={t("keyacc.list.hint")}
                    rows={8}
                    value={list}
                    onChange={(e) => setList(e.target.value)}
                    data-testid="keyacc-list"
                  />
                  <label className="file-pick">
                    <span>{t("keyacc.list.upload")}</span>
                    <input
                      type="file"
                      accept=".csv,.txt,text/csv,text/plain"
                      onChange={(e) => void upload(e.target.files?.[0])}
                    />
                  </label>
                </div>
              )}
              <Check
                label={t("keyacc.alerts")}
                checked={alerts}
                onChange={(e) => setAlerts(e.target.checked)}
                data-testid="keyacc-alerts"
              />
              <p className="hint">{alerts ? t("keyacc.alerts.on") : t("keyacc.alerts.off")}</p>
              <div className="row">
                <Button
                  variant="primary"
                  busy={busy}
                  disabled={!valid}
                  reason={why}
                  onClick={() => void save()}
                  data-testid="keyacc-save"
                >
                  {t("keyacc.save")}
                </Button>
              </div>
            </div>
          )}
        </Card>

        <Card title={t("keyacc.stats")}>
          <p className="muted">{t("keyacc.stats.sub")}</p>
          {(stats.data ?? []).length === 0 ? (
            <Empty>{t("keyacc.stats.none")}</Empty>
          ) : (
            <div className="table-wrap">
              <table className="table" data-testid="signal-stats">
                <thead>
                  <tr>
                    <th scope="col">{t("keyacc.stats.kind")}</th>
                    <th scope="col" className="num">
                      {t("keyacc.stats.signals")}
                    </th>
                    <th scope="col" className="num">
                      {t("keyacc.stats.sent")}
                    </th>
                    <th scope="col" className="num">
                      {t("keyacc.stats.opened")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {(stats.data ?? []).map((s) => (
                    <tr key={s.kind}>
                      <th scope="row">{t(`keyacc.kind.${s.kind}` as Key)}</th>
                      <td className="num">{s.signals}</td>
                      <td className="num">{s.sent}</td>
                      <td className="num">{s.opened ?? t("keyacc.stats.hidden")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {(stats.data ?? []).some((s) => s.opened === null) && (
                <p className="hint">{t("keyacc.stats.hidden.note")}</p>
              )}
              {(stats.data ?? []).some((s) => s.sent < s.signals) && (
                <p className="hint" data-testid="stats-undelivered">
                  {t("keyacc.stats.undelivered")}
                </p>
              )}
            </div>
          )}
        </Card>

        {dead.data && (
          <Card title={t("keyacc.dead")}>
            <p className="muted">{t("keyacc.dead.sub")}</p>
            {dead.data.deliveries.length + dead.data.devices.length === 0 ? (
              <Empty>{t("keyacc.dead.none")}</Empty>
            ) : (
              <div className="table-wrap">
                <table className="table" data-testid="dead-letters">
                  <thead>
                    <tr>
                      <th scope="col">{t("keyacc.stats.kind")}</th>
                      <th scope="col">{t("keyacc.dead.where")}</th>
                      <th scope="col" className="num">
                        {t("keyacc.dead.attempts")}
                      </th>
                      <th scope="col">{t("keyacc.dead.error")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dead.data.deliveries.map((x) => (
                      <tr key={`d-${x.signalId}-${x.channel}`}>
                        <th scope="row">{t(`keyacc.kind.${x.kind}` as Key)}</th>
                        <td>{x.channel}</td>
                        <td className="num">{x.attempts}</td>
                        <td>
                          <code>{x.error ?? ""}</code>
                        </td>
                      </tr>
                    ))}
                    {dead.data.devices.map((x) => (
                      <tr key={`p-${x.signalId}-${x.deviceId}`}>
                        <th scope="row">{t(`keyacc.kind.${x.kind}` as Key)}</th>
                        <td>{t("keyacc.dead.device", { id: x.deviceId })}</td>
                        <td className="num">{x.attempts}</td>
                        <td>
                          <code>{x.error ?? x.status}</code>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}
      </div>
    </>
  );
}
