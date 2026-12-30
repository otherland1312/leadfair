// @relation(US-119, scope=file)
// Sending domain: the admin enters the domain, gets the DNS records with copy buttons, presses
// Verify and reads in words which record is missing or wrong (XG-CL-4). Rendered as the "Sending
// domain" tab of the privacy page (/privacy?tab=domain).
import { useState, type FormEvent } from "react";
import { api } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Button, Card, ErrorNotice, Loading, Notice, Pill, TextInput, useAnnounce, useLoad } from "../ui.tsx";

interface Rec {
  key: "dkim" | "return_path_mx" | "spf" | "dmarc";
  type: string;
  name: string;
  host: string;
  value: string;
  priority?: number;
  optional?: boolean;
}
interface Check {
  key: Rec["key"];
  ok: boolean;
  reason: null | "missing" | "mismatch" | "doubled_host" | "truncated";
  name: string;
  found?: string;
}
interface Dom {
  id: string;
  domain: string;
  fromAddress: string;
  status: "pending" | "active" | "failed";
  records: Rec[];
  lastCheck: Check[] | null;
  checkedAt: string | null;
}

export function Domain() {
  const g = useI18n().t;
  const { dateTime } = useI18n();
  const d = useLoad<{ domain: Dom | null }>(() => api("GET", "/api/mail/domain"), []);
  const [domain, setDomain] = useState("");
  const [local, setLocal] = useState("messe");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [edit, setEdit] = useState(false);
  const [live, say] = useAnnounce();
  const add = async (e: FormEvent) => {
    e.preventDefault();
    setBusy("add");
    setErr(null);
    try {
      d.setData(await api("POST", "/api/mail/domain", { domain: domain.trim(), fromLocal: local.trim() || "messe" }));
      setEdit(false);
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const verify = async () => {
    setBusy("verify");
    setErr(null);
    try {
      const r = await api<{ domain: Dom; active: boolean }>("POST", "/api/mail/domain/verify");
      d.setData({ domain: r.domain });
      say(g(`domain.status.${r.domain.status}` as Key), r.active ? "success" : "danger");
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      say(g("domain.copied"));
    } catch {
      /* clipboard blocked: the value stays selectable */
    }
  };
  const x = d.data?.domain;
  const checks = new Map((x?.lastCheck ?? []).map((c) => [c.key, c]));
  return (
    <Card title={g("domain.title")}>
      {live}
      <p className="muted">{g("domain.sub")}</p>
      {d.loading && !d.data ? <Loading /> : null}
      <ErrorNotice error={err || d.error} />
      {d.data && (!x || edit) && (
        <>
          {!x && <Notice tone="warning">{g("domain.none")}</Notice>}
          <form className="grid4" onSubmit={add}>
            <TextInput
              label={g("domain.domain")}
              required
              placeholder="kessler.example"
              autoComplete="off"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
            />
            <TextInput
              label={g("domain.local")}
              value={local}
              autoComplete="off"
              onChange={(e) => setLocal(e.target.value)}
            />
            <div className="align-end">
              <Button variant="primary" type="submit" busy={busy === "add"} disabled={!domain.trim()}>
                {g("domain.add")}
              </Button>
            </div>
          </form>
        </>
      )}
      {x && !edit && (
        <div className="stack">
          <div className="q-head">
            <strong>{g("domain.from", { address: x.fromAddress })}</strong>
            <Pill
              tone={x.status === "active" ? "success" : x.status === "failed" ? "danger" : "warning"}
              icon={x.status === "active" ? "check" : "warn"}
            >
              {x.domain}
            </Pill>
          </div>
          <Notice tone={x.status === "active" ? "success" : x.status === "failed" ? "danger" : "warning"}>
            <span data-testid="domain-status">{g(`domain.status.${x.status}` as Key)}</span>
            {/* name the records that are missing or wrong */}
            {x.status !== "active" && (x.lastCheck ?? []).some((c) => !c.ok) && (
              <span className="sub">
                {" "}
                {g("domain.missingList", {
                  n: (x.lastCheck ?? []).filter((c) => !c.ok).length,
                  list: (x.lastCheck ?? [])
                    .filter((c) => !c.ok)
                    .map((c) => g(`domain.r.${c.key}` as Key))
                    .join(", "),
                })}
              </span>
            )}
          </Notice>
          <div className="table-scroll">
            <table className="table dns-table">
              <thead>
                <tr>
                  <th scope="col">{g("domain.type")}</th>
                  <th scope="col">{g("domain.name")}</th>
                  <th scope="col">{g("domain.value")}</th>
                  <th scope="col">
                    <span className="sr-only">{g("domain.ok")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {x.records.map((r) => {
                  const c = checks.get(r.key);
                  const label = g(`domain.r.${r.key}` as Key);
                  return (
                    <tr key={r.key}>
                      <th scope="row">
                        {label}
                        <span className="sub">{r.type}</span>
                      </th>
                      <td>
                        <code className="dns-value">{r.name}</code>
                        <Button
                          variant="ghost"
                          className="compact"
                          aria-label={g("domain.copyName", { record: label })}
                          onClick={() => copy(r.name)}
                        >
                          {g("domain.copy")}
                        </Button>
                        {/* the host part for panels that append the zone */}
                        <span className="sub">{g("domain.host")}:</span>
                        <code className="dns-value" data-testid={`host-${r.key}`}>
                          {r.host}
                        </code>
                        <Button
                          variant="ghost"
                          className="compact"
                          aria-label={`${g("domain.copy")}: ${g("domain.host")}, ${label}`}
                          onClick={() => copy(r.host)}
                        >
                          {g("domain.copy")}
                        </Button>
                      </td>
                      <td>
                        {r.optional && <p className="sub">{g("domain.optional")}</p>}
                        {r.priority !== undefined && (
                          <p className="sub" data-testid={`priority-${r.key}`}>
                            {g("domain.priority")}: {r.priority}
                          </p>
                        )}
                        {r.key === "dmarc" && c?.ok && c.found ? (
                          <span>{g("domain.kept", { p: c.found })}</span>
                        ) : (
                          <>
                            <code className="dns-value">{r.value}</code>
                            <Button
                              variant="ghost"
                              className="compact"
                              aria-label={g("domain.copyValue", { record: label })}
                              onClick={() => copy(r.value)}
                            >
                              {g("domain.copy")}
                            </Button>
                            {r.value.length > 255 && <p className="sub">{g("domain.long")}</p>}
                          </>
                        )}
                      </td>
                      <td data-testid={`check-${r.key}`}>
                        {c ? (
                          c.ok ? (
                            <Pill tone="success" icon="check">
                              {g("domain.ok")}
                            </Pill>
                          ) : (
                            <span className="check-fail">
                              {g(
                                c.reason === "doubled_host"
                                  ? "domain.doubled_host"
                                  : c.reason === "truncated"
                                    ? "domain.truncated"
                                    : c.reason === "mismatch"
                                      ? "domain.mismatch"
                                      : "domain.missing",
                                { name: c.name, domain: x.domain, host: r.host },
                              )}
                            </span>
                          )
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {x.checkedAt && <p className="sub">{g("domain.checked", { t: dateTime(x.checkedAt) })}</p>}
          <div className="row">
            <Button variant="primary" icon="check" busy={busy === "verify"} onClick={verify}>
              {g("domain.verify")}
            </Button>
            <Button variant="ghost" onClick={() => setEdit(true)}>
              {g("domain.replace")}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
