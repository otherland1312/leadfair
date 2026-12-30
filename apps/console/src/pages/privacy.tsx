// @relation(REQ-F-100, REQ-F-102, REQ-F-103, US-117, US-235, US-233, US-119, US-356, US-401, scope=file)
// Privacy (SPEC-24): notice versions (DE/EN), retention policy + manual run,
// data-subject search -> JSON export (Art. 15) or erasure (Art. 17, typed confirmation), request log,
// CRM erasure propagation status. Tabs (?tab=), consent texts with the phone preview,
// confirmation e-mail state + settings, sending domain, statistics switch for
// the works council, the erase word in the UI language.
import { useEffect, useState, type FormEvent } from "react";
import { api, download, getSession } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Link, useLocation } from "../router.tsx";
import { useApp } from "../state.tsx";
import {
  Button,
  Card,
  Check,
  ErrorNotice,
  Loading,
  Notice,
  PageHeader,
  Pill,
  Select,
  TextArea,
  TextInput,
  useAnnounce,
  useLoad,
} from "../ui.tsx";
import { Domain } from "./domain.tsx";
import "./privacy.css";

const TABS = ["requests", "texts", "doi", "domain", "stats", "retention"] as const;
type Tab = (typeof TABS)[number];

export function Privacy() {
  const { t } = useI18n();
  const g = useI18n().t;
  const { query } = useLocation();
  const q = query.get("tab");
  const tab: Tab = (TABS as readonly string[]).includes(q ?? "") ? (q as Tab) : "requests";
  return (
    <>
      <PageHeader title={t("pr.title")} />
      <nav className="tabs tabs-nav" aria-label={t("pr.title")}>
        {TABS.map((k) => (
          <Link
            key={k}
            to={`/privacy?tab=${k}`}
            className={`tab ${tab === k ? "active" : ""}`}
            aria-current={tab === k ? "page" : undefined}
          >
            {g(`pr.tab.${k}` as Key)}
          </Link>
        ))}
      </nav>
      <div className="stack">
        {tab === "requests" && <Dsar />}
        {tab === "texts" && <Notices />}
        {tab === "doi" && (
          <>
            <DoiOverview />
            <MailPolicy />
          </>
        )}
        {tab === "domain" && <Domain />}
        {tab === "stats" && <Stats />}
        {tab === "retention" && <Retention />}
      </div>
    </>
  );
}

function Dsar() {
  const { t, dateTime } = useI18n();
  const g = useI18n().t;
  // @relation(US-401-AC2, scope=range_start)
  // The confirmation word follows the UI language (ERASE / LÖSCHEN)
  const word = g("pr.erase.word");
  // @relation(US-401-AC2, scope=range_end)
  const [by, setBy] = useState<"email" | "phone" | "name">("email");
  const [value, setValue] = useState("");
  const [matches, setMatches] = useState<any[] | null>(null);
  // The request is bound to the identifier searched for, and records how the requester was verified
  const [subject, setSubject] = useState<Record<string, string> | null>(null);
  const [method, setMethod] = useState("email_reply");
  const [reference, setReference] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  const log = useLoad<any[]>(() => api("GET", "/api/privacy/dsar"), []);
  const crm = useLoad<any[]>(() => api("GET", "/api/privacy/crm-erasures"), []);
  const search = async (e: FormEvent) => {
    e.preventDefault();
    setBusy("search");
    setErr(null);
    try {
      const r = await api<{ matches: any[] }>("POST", "/api/privacy/subjects/search", { [by]: value.trim() });
      setSubject({ [by]: value.trim() });
      setMatches(r.matches);
      setPicked(new Set(r.matches.map((m) => m.leadId)));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const ids = [...picked];
  const bound = () => ({ subject: subject!, verification: { method, reference: reference.trim() } });
  const verified = reference.trim().length >= 3;
  const exportJson = async () => {
    setBusy("export");
    setErr(null);
    try {
      await download("/api/privacy/dsar", `dsar-${new Date().toISOString().slice(0, 10)}.json`, {
        method: "POST",
        body: { kind: "access", leadIds: ids, ...bound() },
      });
      log.reload();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const erase = async () => {
    setBusy("erase");
    setErr(null);
    try {
      const r = await api<any>("POST", "/api/privacy/dsar", {
        kind: "erasure",
        leadIds: ids,
        confirm: word,
        ...bound(),
      });
      // sentences in the UI language, ICU plurals; record ids only under Details
      say(
        [
          t("pr.erased", { n: r.leads }),
          t("pr.erased.crm", { q: r.crm.queued }),
          ...(r.crm.skippedExisting ? [t("pr.erased.kept", { s: r.crm.skippedExisting })] : []),
        ].join(" "),
      );
      setMatches(null);
      setPicked(new Set());
      setConfirm("");
      log.reload();
      crm.reload();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card title={t("pr.dsar")}>
      {live}
      <p className="muted">{t("pr.dsarSub")}</p>
      <form className="grid4" onSubmit={search}>
        <Select
          label={t("pr.by")}
          value={by}
          onChange={(e) => setBy(e.target.value as "email")}
          options={(["email", "phone", "name"] as const).map((k) => ({ value: k, label: t(`pr.by.${k}`) }))}
        />
        <TextInput
          label={t(`pr.by.${by}`)}
          type={by === "email" ? "email" : "text"}
          required
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <div className="align-end">
          <Button variant="secondary" type="submit" busy={busy === "search"}>
            {t("pr.search")}
          </Button>
        </div>
      </form>
      <ErrorNotice error={err} />
      {matches && (
        <>
          <p role="status">{matches.length ? t("pr.matches", { n: matches.length }) : t("pr.noMatch")}</p>
          <ul className="plain">
            {matches.map((m) => (
              <li key={m.leadId}>
                <Check
                  label={`${m.name || "–"} · ${m.company ?? ""} · ${m.email ?? ""} · ${m.eventName} · ${dateTime(m.capturedAt)}`}
                  aria-label={t("pr.select", { event: m.eventName, date: dateTime(m.capturedAt) })}
                  checked={picked.has(m.leadId)}
                  onChange={(e) => {
                    const n = new Set(picked);
                    if (e.target.checked) n.add(m.leadId);
                    else n.delete(m.leadId);
                    setPicked(n);
                  }}
                />
              </li>
            ))}
          </ul>
          {matches.length > 0 && (
            <div className="grid4">
              <Select
                label={t("pr.verifyMethod")}
                value={method}
                onChange={(e) => setMethod(e.target.value)}
                options={(
                  ["email_reply", "id_document", "in_person", "signed_letter", "account", "other"] as const
                ).map((k) => ({ value: k, label: t(`pr.verify.${k}` as Key) }))}
              />
              <TextInput
                label={t("pr.verifyRef")}
                required
                value={reference}
                maxLength={200}
                autoComplete="off"
                onChange={(e) => setReference(e.target.value)}
              />
            </div>
          )}
          {matches.length > 0 && (
            <div className="dsar-actions">
              <Button icon="download" busy={busy === "export"} disabled={!ids.length || !verified} onClick={exportJson}>
                {t("pr.export")}
              </Button>
              <div className="erase-box">
                <TextInput
                  label={g("pr.erase.label")}
                  value={confirm}
                  autoComplete="off"
                  onChange={(e) => setConfirm(e.target.value)}
                />
                <Button
                  variant="danger"
                  busy={busy === "erase"}
                  disabled={!ids.length || confirm.trim() !== word || !verified}
                  onClick={erase}
                >
                  {t("pr.erase")}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
      <h3 className="h3">{t("pr.history")}</h3>
      {log.loading ? (
        <Loading />
      ) : !log.data?.length ? (
        <p className="muted">{t("pr.noRequests")}</p>
      ) : (
        <table className="table">
          <tbody>
            {log.data.slice(0, 20).map((r) => (
              <tr key={r.id}>
                <td>{dateTime(r.createdAt)}</td>
                <td>{t(`pr.k.${r.kind}` as Key)}</td>
                <td>{r.subjectHint}</td>
                <td>{r.leadCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {(crm.data?.length ?? 0) > 0 && (
        <>
          <h3 className="h3">{t("pr.crm")}</h3>
          <ul className="plain" data-testid="crm-erasure-lines">
            {crmLines(crm.data!).map((x) => (
              <li key={`${x.crm}-${x.state}`}>
                <Pill
                  tone={
                    x.state === "done"
                      ? "success"
                      : x.state === "failed"
                        ? "danger"
                        : x.state === "pending"
                          ? "warning"
                          : "neutral"
                  }
                >
                  {t(`pr.crm.line.${x.state}` as Key, { crm: CRM_NAME[x.crm] ?? x.crm, n: x.n })}
                </Pill>
              </li>
            ))}
          </ul>
          <details>
            <summary>{t("pr.crm.details")}</summary>
            <table className="table">
              <tbody>
                {crm.data!.slice(0, 20).map((r) => (
                  <tr key={r.id}>
                    <td>{CRM_NAME[r.crm] ?? r.crm}</td>
                    <td>
                      <code>
                        {r.object}/{r.recordId}
                      </code>
                    </td>
                    <td>{r.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>
      )}
    </Card>
  );
}

const CRM_NAME: Record<string, string> = { hubspot: "HubSpot", salesforce: "Salesforce", fake: "Demo CRM" };
type CrmState = "pending" | "done" | "failed" | "kept";
/** M8: one sentence per CRM and state (counts), from the crm_erasure rows */
export function crmLines(
  rows: readonly { crm: string; status: string }[],
): { crm: string; state: CrmState; n: number }[] {
  const by = new Map<string, { crm: string; state: CrmState; n: number }>();
  for (const r of rows) {
    const state: CrmState =
      r.status === "done"
        ? "done"
        : r.status === "failed"
          ? "failed"
          : r.status === "skipped_existing" || r.status === "not_applicable"
            ? "kept"
            : "pending";
    const k = `${r.crm}|${state}`;
    const cur = by.get(k) ?? { crm: r.crm, state, n: 0 };
    cur.n++;
    by.set(k, cur);
  }
  return [...by.values()];
}

const RULES = [
  "cardImagesDays",
  "unqualifiedLeadsDays",
  "qualifiedScoreMin",
  "allLeadsDays",
  "followUpCopiesDays",
  "operationalDays",
] as const;
const NULLABLE = new Set(["unqualifiedLeadsDays", "allLeadsDays"]);

function Retention() {
  const { t } = useI18n();
  const d = useLoad<any>(() => api("GET", "/api/privacy/retention"), []);
  const [r, setR] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  useEffect(() => {
    if (d.data)
      setR(Object.fromEntries(RULES.map((k) => [k, d.data.rules[k] === null ? "" : String(d.data.rules[k])])));
  }, [d.data]);
  const save = async () => {
    setBusy("save");
    setErr(null);
    try {
      await api(
        "PUT",
        "/api/privacy/retention",
        Object.fromEntries(RULES.map((k) => [k, r[k] === "" && NULLABLE.has(k) ? null : Number(r[k])])),
      );
      say(t("app.saved"));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const run = async () => {
    setBusy("run");
    setErr(null);
    try {
      const x = await api<any>("POST", "/api/privacy/retention/run", {});
      say(t("pr.ran", { cards: x.cardImages, leads: x.leadsErased }));
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card title={t("pr.retention")}>
      {live}
      {d.loading ? (
        <Loading />
      ) : (
        <>
          <div className="grid3">
            {RULES.map((k) => (
              <TextInput
                key={k}
                label={t(`pr.r.${k}` as Key)}
                type="number"
                min={0}
                inputMode="numeric"
                value={r[k] ?? ""}
                onChange={(e) => setR({ ...r, [k]: e.target.value })}
              />
            ))}
          </div>
          <ErrorNotice error={err || d.error} />
          <div className="footer-bar">
            <Button busy={busy === "run"} onClick={run}>
              {t("pr.runNow")}
            </Button>
            <Button variant="primary" busy={busy === "save"} onClick={save}>
              {t("app.save")}
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}

/** v2 after v1, v3 after "v2", else "<version>-2" */
const nextVersion = (v: string) => {
  if (v === "default-v1") return "v2";
  const m = /^(.*?)(\d+)$/.exec(v);
  return m ? `${m[1]}${Number(m[2]) + 1}` : `${v}-2`;
};

// @relation(US-230, scope=range_start)
/** what the phone shows, live from the draft: the staff prompt or the visitor screen (231 layout) */
function PhonePreview({
  purpose,
  language,
  body,
  draft,
}: {
  purpose: string;
  language: string;
  body: string;
  draft: boolean;
}) {
  const g = useI18n().t;
  const de = language === "de";
  const [who, setWho] = useState<"visitor" | "staff">("visitor");
  if (purpose === "partner_sharing" && who === "staff") setWho("visitor");
  // sync contract 1.2: the spoken question is read by staff only
  if (purpose === "marketing_question" && who === "visitor") setWho("staff");
  return (
    <figure
      className="phone"
      aria-label={`${g("pr.texts.preview")} (${language.toUpperCase()})${draft ? ` · ${g("pr.texts.draft")}` : ""}`}
      data-testid={`phone-${purpose}-${language}`}
    >
      <div className="tabs phone-tabs" role="tablist">
        {(["visitor", "staff"] as const).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={who === k}
            className={`tab ${who === k ? "active" : ""}`}
            onClick={() => setWho(k)}
          >
            {g(k === "visitor" ? "pr.texts.visitor" : "pr.texts.staff")}
          </button>
        ))}
      </div>
      {draft && <p className="phone-head">{g("pr.texts.draft")}</p>}
      {who === "visitor" ? (
        <div className="phone-screen" lang={language}>
          <p className="phone-head">
            {de ? "Für Sie" : "For you"} <span className="phone-lang">{g("pr.texts.langSwitch")}</span>
          </p>
          <label className="phone-check">
            <input type="checkbox" disabled /> <span className="phone-body">{body}</span>
          </label>
          <p className="phone-link">{de ? "Datenschutzhinweis" : "Privacy notice"}</p>
          <p className="phone-give">{de ? "Zurück an das Standpersonal" : "Give back to staff"}</p>
        </div>
      ) : (
        <div className="phone-screen" lang={language}>
          <p className="phone-head">{g("pr.texts.staffAsk")}</p>
          <p className="phone-body">{body}</p>
          <p className="phone-actions">
            <span>{g("pr.texts.yes")}</span> <span>{g("pr.texts.no")}</span> <span>{g("pr.texts.show")}</span>
          </p>
        </div>
      )}
      {body.length > 400 && <p className="check-fail">{g("pr.texts.long")}</p>}
    </figure>
  );
}
// @relation(US-230, scope=range_end)

function Notices() {
  const { t } = useI18n();
  const g = useI18n().t;
  const d = useLoad<{ current: any[] }>(() => api("GET", "/api/consent-notices"), []);
  const [edit, setEdit] = useState<{ purpose: string; language: string; version: string; body: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [dup, setDup] = useState<string | null>(null);
  const [live, say] = useAnnounce();
  const publish = async () => {
    if (!edit) return;
    setBusy(true);
    setErr(null);
    setDup(null);
    try {
      await api("POST", "/api/consent-notices", edit);
      say(t("pr.published"));
      setEdit(null);
      setConfirming(false);
      d.reload();
    } catch (x) {
      // a duplicate version name in plain words
      if ((x as { status?: number }).status === 409) setDup(edit.version);
      else setErr(x);
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={t("pr.notices")}>
      {live}
      <p className="muted">{g("pr.texts.sub")}</p>
      {d.loading ? <Loading /> : null}
      <ul className="plain notices">
        {d.data?.current.map((n) => {
          const editing = edit && edit.purpose === n.purpose && edit.language === n.language ? edit : null;
          const label = `${t(`pr.purpose.${n.purpose}` as Key)} ${n.language.toUpperCase()}`;
          return (
            <li key={`${n.purpose}:${n.language}`}>
              <div className="q-head">
                <strong>
                  {t(`pr.purpose.${n.purpose}` as Key)} · {n.language.toUpperCase()}
                </strong>
                <span className="row tight">
                  <Pill tone={n.default ? "warning" : "success"}>
                    {t("pr.noticeVersion")} {n.version}
                    {n.default ? ` · ${t("pr.noticeDefault")}` : ""}
                  </Pill>
                  <Button
                    variant="ghost"
                    aria-label={`${t("pr.publish")}: ${label}`}
                    onClick={() => (
                      setEdit({
                        purpose: n.purpose,
                        language: n.language,
                        version: nextVersion(n.version),
                        body: n.body,
                      }),
                      setDup(null),
                      setConfirming(false)
                    )}
                  >
                    {t("pr.publish")}
                  </Button>
                </span>
              </div>
              <div className="text-pair">
                <div className="stack">
                  {!editing && <p className="prewrap muted">{n.body}</p>}
                  {editing && (
                    <>
                      <TextInput
                        autoFocus
                        label={t("pr.noticeVersion")}
                        hint={g("pr.texts.versionHint", { v: nextVersion(n.version) })}
                        required
                        pattern="[A-Za-z0-9._-]{1,32}"
                        value={editing.version}
                        onChange={(e) => setEdit({ ...editing, version: e.target.value })}
                      />
                      <TextArea
                        label={g("pr.texts.textLabel", {
                          purpose: t(`pr.purpose.${n.purpose}` as Key),
                          lang: n.language.toUpperCase(),
                        })}
                        rows={5}
                        value={editing.body}
                        onChange={(e) => setEdit({ ...editing, body: e.target.value })}
                      />
                      {dup && (
                        <Notice tone="warning">{g("pr.texts.exists", { v: dup, next: nextVersion(dup) })}</Notice>
                      )}
                      {confirming ? (
                        <Notice tone="warning">
                          <span data-testid="publish-confirm">{g("pr.texts.confirm", { v: editing.version })}</span>
                          <span className="row">
                            <Button variant="primary" busy={busy} onClick={publish}>
                              {t("pr.publish")}
                            </Button>
                            <Button variant="ghost" onClick={() => setConfirming(false)}>
                              {t("app.cancel")}
                            </Button>
                          </span>
                        </Notice>
                      ) : (
                        <div className="row">
                          <Button
                            variant="primary"
                            disabled={!editing.version.trim() || !editing.body.trim()}
                            reason={!editing.version.trim() ? g("pr.texts.needVersion") : null}
                            onClick={() => setConfirming(true)}
                          >
                            {t("pr.publish")}
                          </Button>
                          <Button variant="ghost" onClick={() => setEdit(null)}>
                            {t("app.cancel")}
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </div>
                {n.purpose !== "capture_notice" && (
                  <PhonePreview
                    purpose={n.purpose}
                    language={n.language}
                    body={editing ? editing.body : n.body}
                    draft={Boolean(editing)}
                  />
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <ErrorNotice error={err || d.error} />
      {!d.data && !d.loading && <Notice tone="warning">–</Notice>}
    </Card>
  );
}

// @relation(US-235, US-233, scope=range_start)
// ----------: confirmation e-mail (double opt-in) ----------
function DoiOverview() {
  const g = useI18n().t;
  const { dateTime } = useI18n();
  const { eventId } = useApp();
  const d = useLoad<any>(() => api("GET", `/api/privacy/doi${eventId ? `?event=${eventId}` : ""}`), [eventId]);
  const x = d.data;
  return (
    <Card title={g("pr.doi.title")}>
      {/* the intro follows the timing setting */}
      <p className="muted">{x ? g(`pr.doi.subTiming.${x.timing}` as Key) : g("pr.doi.sub")}</p>
      <ErrorNotice error={d.error} onRetry={d.reload} />
      {!x && d.loading && <Loading />}
      {x && (
        <>
          {x.missing?.includes("privacy_url") && (
            <Notice tone="danger">
              <span data-testid="doi-missing-privacy">{g("pr.doi.missingPrivacy")}</span>
            </Notice>
          )}
          {/* one bucket per visitor; declined stays declined; confirmed-then-unsubscribed apart */}
          <div className="doi-states" data-testid="doi-states">
            {(["held", "pending", "confirmed", "declined", "expired", "unsubscribed", "withdrawn"] as const).map(
              (k) => (
                <div key={k} className="counter" data-testid={`doi-${k}`}>
                  <strong>{x.states[k]}</strong>
                  <span>{g(`pr.doi.${k}` as Key)}</span>
                </div>
              ),
            )}
          </div>
          <p className="sub" data-testid="doi-sent">
            {x.sent === 1 ? g("pr.doi.sentOne", { r: x.reminded }) : g("pr.doi.sent", { n: x.sent, r: x.reminded })}
          </p>
          {Object.entries(x.blocked as Record<string, number>).map(([k, n]) => (
            <Notice key={k} tone="warning">
              {g("pr.doi.blocked", { reason: g(`pr.doi.b.${k}` as Key), n })}
            </Notice>
          ))}
          {x.held.length > 0 && (
            <>
              <h3 className="h3">{g("pr.doi.heldList")}</h3>
              <ul className="plain">
                {x.held.map((h: any) => (
                  <li key={h.leadId}>
                    <Link to={`/leads/${h.leadId}`}>{h.company || h.leadId.slice(0, 8)}</Link>{" "}
                    <span className="sub">{dateTime(h.capturedAt)}</span>{" "}
                    <Pill tone="warning" icon="clock">
                      {g("pr.doi.held")}
                    </Pill>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </Card>
  );
}
// @relation(US-235, US-233, scope=range_end)

function MailPolicy() {
  const g = useI18n().t;
  const d = useLoad<{ policy: any }>(() => api("GET", "/api/mail/policy"), []);
  const [p, setP] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  useEffect(() => {
    if (d.data) setP(d.data.policy);
  }, [d.data]);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api("PUT", "/api/mail/policy", {
        ...p,
        privacyUrl: p.privacyUrl?.trim() || null,
        contactEmail: p.contactEmail?.trim() || null,
      });
      say(g("pr.pol.saved"));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={g("pr.pol.title")}>
      {live}
      {!p ? (
        <Loading />
      ) : (
        <div className="stack">
          <div className="grid3">
            <Select
              label={g("pr.pol.timing")}
              value={p.doiTiming}
              onChange={(e) => setP({ ...p, doiTiming: e.target.value })}
              options={(["on_sync", "day_end"] as const).map((k) => ({ value: k, label: g(`pr.pol.timing.${k}`) }))}
            />
            <TextInput
              label={g("pr.pol.reminder")}
              type="number"
              min={0}
              max={13}
              value={p.doiReminderDays}
              onChange={(e) => setP({ ...p, doiReminderDays: Number(e.target.value) })}
            />
            <TextInput
              label={g("pr.pol.expiry")}
              type="number"
              min={1}
              max={30}
              value={p.doiExpiryDays}
              onChange={(e) => setP({ ...p, doiExpiryDays: Number(e.target.value) })}
            />
          </div>
          <TextInput
            label={g("pr.pol.privacyUrl")}
            type="url"
            placeholder="https://"
            value={p.privacyUrl ?? ""}
            onChange={(e) => setP({ ...p, privacyUrl: e.target.value })}
          />
          <TextInput
            label={g("pr.pol.contact")}
            type="email"
            placeholder="datenschutz@kessler.example"
            value={p.contactEmail ?? ""}
            onChange={(e) => setP({ ...p, contactEmail: e.target.value })}
          />
          <Check
            label={g("pr.pol.notice")}
            checked={p.noticeMail}
            onChange={(e) => setP({ ...p, noticeMail: e.target.checked })}
          />
          <div className="row">
            <Button variant="primary" busy={busy} onClick={save}>
              {g("pr.pol.save")}
            </Button>
          </div>
        </div>
      )}
      <ErrorNotice error={err || d.error} />
    </Card>
  );
}

// @relation(US-356, scope=range_start)
// ----------: statistics per person (works council) ----------
function Stats() {
  const g = useI18n().t;
  const { dateTime, lang } = useI18n();
  const { me } = useApp();
  const owner = me?.principal?.role === "owner";
  const d = useLoad<any>(() => api("GET", "/api/privacy/analytics-setting"), []);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  const set = async (perPerson: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      await api("PUT", "/api/privacy/analytics-setting", { perPerson, ...(note.trim() ? { note: note.trim() } : {}) });
      say(g(perPerson ? "an.st.on" : "an.st.off"));
      setNote("");
      d.reload();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  const x = d.data;
  return (
    <Card title={g("an.st.title")}>
      {live}
      {/* the intro follows the state */}
      <p className="muted">{d.data?.perPerson ? g("an.st.subOn") : g("an.st.sub")}</p>
      <p>
        <a
          href={`/info/works-council?lang=${lang}${getSession().tenantId ? `&w=${getSession().tenantId}` : ""}`}
          target="_blank"
          rel="noopener"
        >
          {g("an.st.info")}
        </a>
      </p>
      {!x ? (
        <Loading />
      ) : (
        <div className="stack">
          <Notice tone={x.perPerson ? "warning" : "success"}>
            <span data-testid="per-person-state">
              {x.perPerson && x.updatedAt
                ? g("an.st.onSince", { t: dateTime(x.updatedAt), note: x.note ?? "–" })
                : g(x.perPerson ? "an.st.on" : "an.st.off")}
            </span>
            {x.note && !x.perPerson ? <span className="sub"> · {x.note}</span> : null}
          </Notice>
          {x.updatedAt && (
            <p className="sub">{g("an.st.changed", { t: dateTime(x.updatedAt), who: x.updatedBy ?? "" })}</p>
          )}
          {!x.perPerson && (
            <TextInput
              label={g("an.st.note")}
              value={note}
              maxLength={500}
              disabled={!owner}
              onChange={(e) => setNote(e.target.value)}
            />
          )}
          <div className="row">
            <Button
              variant={x.perPerson ? "secondary" : "danger"}
              busy={busy}
              disabled={!owner || (!x.perPerson && !note.trim())}
              reason={!owner ? g("an.st.ownerOnly") : null}
              onClick={() => set(!x.perPerson)}
            >
              {g(x.perPerson ? "an.st.disable" : "an.st.enable")}
            </Button>
          </div>
        </div>
      )}
      <ErrorNotice error={err || d.error} />
    </Card>
  );
}
// @relation(US-356, scope=range_end)
