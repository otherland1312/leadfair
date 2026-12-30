// @relation(REQ-F-071, US-302, US-311, US-205b, scope=file)
// Review queues: Low confidence (field, value, confidence in words, the card beside it,
// keyboard J/K/Enter/E/D, the rule in force), Same person? (two records field by field, the reason in
// words, one suggestion per pair) and CRM changed (keep the CRM value or use the correction). Every
// decision is audited server-side; the creator of an item cannot decide it (four-eyes).
import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Link, useLocation, navigate } from "../router.tsx";
import { useApp } from "../state.tsx";
import { Button, Card, Empty, ErrorNotice, Loading, PageHeader, Pill, useAnnounce, useLoad } from "../ui.tsx";
import { CardImage, confidenceText, countsChanged, reasonSentence } from "./office.tsx";

type Tab = "low" | "same" | "changed";

export function Review() {
  const { t } = useI18n();
  const { eventId } = useApp();
  const { query } = useLocation();
  const tab = ((query.get("tab") as Tab | null) ?? "low") satisfies Tab;
  const ev = eventId ? `?event=${eventId}` : "";
  const low = useLoad<{ items: LowItem[]; rule: { autoApply: boolean; rule?: string } }>(
    () => api("GET", `/api/office/review/low-confidence${ev}`),
    [eventId],
  );
  const same = useLoad<{ items: SameItem[] }>(() => api("GET", `/api/office/review/same-person${ev}`), [eventId]);
  const changed = useLoad<any[]>(
    () => api("GET", `/api/review-items?type=crm_changed${eventId ? `&event=${eventId}` : ""}`),
    [eventId],
  );
  const setTab = (x: Tab) => navigate(`/review${x === "low" ? "" : `?tab=${x}`}`, { replace: true });
  const tabs: [Tab, Key, number][] = [
    ["low", "rev.tabLow", low.data?.items.length ?? 0],
    ["same", "rev.tabSame", same.data?.items.length ?? 0],
    ["changed", "rev.tabChanged", changed.data?.length ?? 0],
  ];
  return (
    <>
      <PageHeader title={t("rev.title")} />
      <div className="tabs" role="tablist" aria-label={t("rev.title")}>
        {tabs.map(([k, key, n]) => (
          <button
            key={k}
            role="tab"
            id={`tab-${k}`}
            aria-controls={`panel-${k}`}
            aria-selected={tab === k}
            className={`tab ${tab === k ? "active" : ""}`}
            onClick={() => setTab(k)}
          >
            {t(key, { n })}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="stack review-panel">
        {tab === "low" ? (
          <LowConfidence d={low} />
        ) : tab === "same" ? (
          <SamePerson d={same} />
        ) : (
          <CrmChanged d={changed} />
        )}
      </div>
    </>
  );
}

interface LowItem {
  leadId: string;
  eventId: string;
  eventName: string;
  name: string;
  company: string | null;
  contact: Record<string, string>;
  reasons: string[];
  hasCard: boolean;
  fields: {
    field: string;
    value: string | null;
    confidence: number | null;
    confidenceWord: string;
    needsCheck: boolean;
    model: string | null;
    provider: string | null;
    region: string | null;
    promptVersion: string | null;
  }[];
  canDecide: boolean;
}

type Load<T> = ReturnType<typeof useLoad<T>>;

function LowConfidence({ d }: { d: Load<{ items: LowItem[]; rule: { autoApply: boolean; rule?: string } }> }) {
  const { t } = useI18n();
  const [i, setI] = useState(0);
  const [later, setLater] = useState<Set<string>>(new Set());
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  const firstInput = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const all = d.data?.items ?? [];
  const items = [...all.filter((x) => !later.has(x.leadId)), ...all.filter((x) => later.has(x.leadId))];
  const cur = items[Math.min(i, Math.max(0, items.length - 1))] ?? null;
  useEffect(() => setEdits({}), [cur?.leadId]);
  const decide = async (action: "approve" | "discard") => {
    if (!cur || busy || !cur.canDecide) return;
    setBusy(true);
    setErr(null);
    try {
      const contact = Object.keys(edits).length
        ? Object.fromEntries(Object.entries({ ...cur.contact, ...edits }).filter(([, v]) => v !== ""))
        : undefined;
      await api("POST", `/api/leads/${cur.leadId}/review`, { action, ...(contact ? { contact } : {}) });
      say(action === "approve" ? t("low.approved") : t("low.discarded"), "success");
      countsChanged();
      d.setData({ ...d.data!, items: all.filter((x) => x.leadId !== cur.leadId) });
      // focus never lost after an action
      panel.current?.focus();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const typing =
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement;
      if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement) && !(e.target instanceof HTMLAnchorElement)) {
        e.preventDefault();
        void decide("approve");
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "j") setI((x) => Math.min(x + 1, items.length - 1));
      else if (k === "k") setI((x) => Math.max(x - 1, 0));
      else if (k === "e") {
        e.preventDefault();
        firstInput.current?.focus();
      } else if (k === "d" && cur) {
        setLater((s) => new Set(s).add(cur.leadId));
        setI((x) => Math.min(x, items.length - 1));
      } else return;
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  });
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorNotice error={d.error} onRetry={d.reload} />;
  const rule = d.data!.rule;
  return (
    <>
      {live}
      <p className="hint" data-testid="hold-rule">
        {rule.autoApply ? t("low.ruleAuto", { rule: rule.rule ?? "" }) : t("low.rule")}
      </p>
      {!cur ? (
        <Empty icon="check">{t("low.empty")}</Empty>
      ) : (
        <div className="review-item" ref={panel} tabIndex={-1} aria-label={cur.name || cur.company || ""}>
          <div className="row review-bar">
            <strong aria-live="polite">{t("low.left", { n: items.length })}</strong>
            <span className="muted">
              {t("low.position", { i: Math.min(i, items.length - 1) + 1, n: items.length })}
            </span>
            <span className="hint">{t("low.keys")}</span>
          </div>
          <div className="split">
            <Card
              headingLevel={3}
              title={<Link to={`/leads/${cur.leadId}`}>{cur.name || cur.company || cur.leadId.slice(0, 8)}</Link>}
            >
              <p className="sub">{[cur.company, cur.eventName].filter(Boolean).join(" · ")}</p>
              {cur.reasons.length > 0 && (
                <p>{t("low.why", { r: cur.reasons.map((r) => reasonWord(t, r)).join(", ") })}</p>
              )}
              <ErrorNotice error={err} />
              <table className="table compact-table low-table">
                <thead>
                  <tr>
                    <th scope="col">{t("low.field")}</th>
                    <th scope="col">{t("low.value")}</th>
                    <th scope="col">{t("low.confidence")}</th>
                  </tr>
                </thead>
                <tbody>
                  {cur.fields.map((f, n) => (
                    <tr key={f.field} className={f.needsCheck ? "row-check" : ""} data-field={f.field}>
                      <th scope="row">
                        <label htmlFor={`low-${f.field}`}>{t(`field.${f.field}` as Key)}</label>
                        {f.needsCheck && <Pill tone="warning">{t("low.check")}</Pill>}
                      </th>
                      <td>
                        <input
                          id={`low-${f.field}`}
                          ref={n === 0 ? firstInput : undefined}
                          className="input compact"
                          value={edits[f.field] ?? f.value ?? ""}
                          onChange={(e) => setEdits({ ...edits, [f.field]: e.target.value })}
                          disabled={!cur.canDecide}
                        />
                      </td>
                      <td>{confidenceText(t, f.confidenceWord, f.confidence)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {cur.canDecide && (
                <div className="row">
                  <Button variant="primary" busy={busy} onClick={() => decide("approve")}>
                    {t("low.approve")}
                  </Button>
                  <Button variant="ghost" busy={busy} onClick={() => decide("discard")}>
                    {t("low.discard")}
                  </Button>
                  <Button variant="ghost" onClick={() => setLater((s) => new Set(s).add(cur.leadId))}>
                    {t("low.later")}
                  </Button>
                </div>
              )}
            </Card>
            <Card headingLevel={3} title={t("lead.card")}>
              <CardImage leadId={cur.leadId} name={cur.name} />
            </Card>
          </div>
        </div>
      )}
    </>
  );
}

const reasonWord = (t: ReturnType<typeof useI18n>["t"], r: string) =>
  r.startsWith("review:")
    ? t("low.reason.field", { field: t(`field.${r.slice(7)}` as Key) })
    : ["not_legible", "no_contact_data", "injection_suspected"].includes(r)
      ? t(`low.reason.${r}` as Key)
      : r;

interface SameItem {
  key: string;
  leadId: string;
  eventId: string;
  sources: ("leadfair" | "crm")[];
  rows: { field: string; left: string | null; right: string | null; match: "same" | "different" | "missing" }[];
  reason: { same: string[]; different: string[] };
  score: number | null;
  otherLeadId: string | null;
  canDecide: boolean;
}

function SamePerson({ d }: { d: Load<{ items: SameItem[] }> }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [later, setLater] = useState<Set<string>>(new Set());
  const [live, say] = useAnnounce();
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorNotice error={d.error} onRetry={d.reload} />;
  const all = d.data!.items;
  const items = [...all.filter((x) => !later.has(x.key)), ...all.filter((x) => later.has(x.key))];
  const decide = async (s: SameItem, decision: "link" | "different") => {
    setBusy(s.key);
    setErr(null);
    try {
      await api("POST", "/api/office/review/same-person/decide", { key: s.key, decision });
      say(decision === "link" ? t("same.linked") : t("same.kept"), "success");
      countsChanged();
      d.reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {live}
      <p className="hint">{t("same.promise")}</p>
      <ErrorNotice error={err} />
      {items.length === 0 && <Empty icon="check">{t("same.empty")}</Empty>}
      {items.map((s) => {
        const src = s.sources.length > 1 ? "both" : s.sources[0];
        return (
          <Card key={s.key} headingLevel={3} title={reasonSentence(t, s.reason)} className="same-card">
            <p className="row">
              <Pill tone="neutral">{t(`same.src.${src}` as Key)}</Pill>
            </p>
            <table className="table compact-table same-table" data-testid="same-rows">
              <thead>
                <tr>
                  <th scope="col">
                    <span className="sr-only">{t("low.field")}</span>
                  </th>
                  <th scope="col">
                    <Link to={`/leads/${s.leadId}`}>{t("same.this")}</Link>
                  </th>
                  <th scope="col">
                    {s.otherLeadId ? <Link to={`/leads/${s.otherLeadId}`}>{t("same.other")}</Link> : t("same.other")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {s.rows.map((r) => (
                  <tr key={r.field} className={r.match === "different" ? "row-diff" : ""} data-match={r.match}>
                    <th scope="row">
                      {t(`field.${r.field}` as Key)}
                      {r.match === "different" && <span className="sr-only"> ({t("same.diffMark")})</span>}
                    </th>
                    <td>{r.left ?? "–"}</td>
                    <td>{r.right ?? "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {s.canDecide && (
              <div className="row">
                <Button variant="primary" busy={busy === s.key} onClick={() => decide(s, "link")}>
                  {t("same.link")}
                </Button>
                <Button busy={busy === s.key} onClick={() => decide(s, "different")}>
                  {t("same.different")}
                </Button>
                <Button variant="ghost" onClick={() => setLater((x) => new Set(x).add(s.key))}>
                  {t("same.later")}
                </Button>
              </div>
            )}
          </Card>
        );
      })}
    </>
  );
}

function CrmChanged({ d }: { d: Load<any[]> }) {
  const { t } = useI18n();
  const { can } = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorNotice error={d.error} onRetry={d.reload} />;
  const decide = async (it: any, decision: "use_correction" | "keep_crm") => {
    setBusy(it.id);
    setErr(null);
    try {
      await api("POST", `/api/review-items/${it.id}/decision`, { decision });
      say(t("rev.decided"), "success");
      countsChanged();
      d.reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {live}
      <ErrorNotice error={err} />
      {d.data!.length === 0 && <Empty icon="check">{t("changed.empty")}</Empty>}
      {d.data!.map((it) => {
        const c = it.lead?.contact ?? {};
        const fields = [...new Set<string>((it.proposal?.conflicts ?? []).flatMap((x: any) => x.fields ?? []))]
          .map((f) => (f.startsWith("contact.") ? t(`field.${f.slice(8)}` as Key) : f))
          .join(", ");
        return (
          <Card
            key={it.id}
            headingLevel={3}
            title={
              <Link to={`/leads/${it.leadId}`}>
                {[c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || it.leadId.slice(0, 8)}
              </Link>
            }
          >
            <p>{t("changed.what", { fields })}</p>
            {can("review.decide", it.eventId) && (
              <div className="row">
                {can("integration.manage") && (
                  <Button variant="primary" busy={busy === it.id} onClick={() => decide(it, "use_correction")}>
                    {t("changed.use")}
                  </Button>
                )}
                <Button busy={busy === it.id} onClick={() => decide(it, "keep_crm")}>
                  {t("changed.keep")}
                </Button>
              </div>
            )}
          </Card>
        );
      })}
    </>
  );
}
