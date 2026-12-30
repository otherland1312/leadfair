// @relation(US-315, US-311, scope=file)
// Office helpers shared by the leads grid, the lead page, review, owners and webhooks:
// the /v1 client (ETag + problem+json), rating / contact-type words, the card image, the delete dialog with
// its case sentences and the "same person" reason sentence.
import { useEffect, useRef, useState } from "react";
import { CONTACT_TYPE, ratingShort, type ContactType } from "@leadfair/design-tokens/vocab";
import { api, ApiError, getSession } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Button, ErrorNotice, Loading, useLoad } from "../ui.tsx";
import "./office.css";

/** /v1 call with the console session (user tokens work on /v1, SPEC-17); problem+json -> ApiError */
export async function v1<T = unknown>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<{ data: T; etag: string | null }> {
  const s = getSession();
  const headers: Record<string, string> = { ...extra };
  if (s.token) headers.authorization = `Bearer ${s.token}`;
  if (s.tenantId) headers["x-tenant-id"] = s.tenantId;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, "network");
  }
  const text = await res.text();
  let json: { code?: string; detail?: string; title?: string } | null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok)
    throw new ApiError(res.status, json?.code ?? `http_${res.status}`, {
      detail: json?.detail ?? null,
      message: json?.detail ?? json?.title ?? undefined,
    });
  return { data: json as T, etag: res.headers.get("etag") };
}

export function useTypeWord() {
  const { lang } = useI18n();
  return (t: string | null | undefined) => CONTACT_TYPE[(t ?? "prospect") as ContactType]?.word[lang] ?? t ?? "";
}

/** tell the shell that a queue changed (nav counts refresh) */
export const countsChanged = () => window.dispatchEvent(new Event("lc:counts"));

/** a colleague by name, never by e-mail (microcopy rule): "jonas.weber@kessler.example" -> "Jonas Weber" */
/** a member as a person: the display name, else a name from the e-mail */
export const memberName = (m: { email: string; displayName?: string | null }) =>
  m.displayName?.trim() || personName(m.email);

export function personName(email: string): string {
  const parts = (email.split("@")[0] ?? "")
    .replace(/\+.*$/, "")
    .split(/[._-]+/)
    .filter((p) => p && !/^\d+$/.test(p));
  return parts.length ? parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join(" ") : email;
}

/** "HubSpot" / "Salesforce" / null for the fake CRM and unknown */
export const crmName = (kind: string | null | undefined) =>
  kind === "hubspot" ? "HubSpot" : kind === "salesforce" ? "Salesforce" : null;

/** the level a stored rating resolves to on its event's scale (API `ratingLevel`; null = unrated / switched off) */
export interface RatingLevelOut {
  index: number;
  key: string;
  label: { de: string; en: string };
  crmValue: string;
  tone: "strong" | "normal" | "quiet";
}

export function RatingLetter({ level }: { level: RatingLevelOut | null | undefined; rating?: string | null }) {
  const { t, lang } = useI18n();
  if (!level) return <span className="muted">{t("lead.notRated")}</span>;
  const l = { label_de: level.label.de, label_en: level.label.en };
  const full = lang === "de" ? level.label.de : level.label.en;
  return (
    <span
      className={`rating-letter rating-${level.tone}`}
      aria-label={t("lead.rating", { r: full })}
      title={full}
      data-rating={level.key}
    >
      {ratingShort(l, lang)}
    </span>
  );
}

/** The card photo as a data URL (CSP: img-src 'self' data:). */
export function CardImage({ leadId, name, onLoaded }: { leadId: string; name: string; onLoaded?: () => void }) {
  const { t } = useI18n();
  const d = useLoad<{ dataUrl: string } | null>(
    () =>
      api<{ dataUrl: string }>("GET", `/api/office/leads/${leadId}/card`).catch((e) =>
        e instanceof ApiError && e.status === 404 ? null : Promise.reject(e),
      ),
    [leadId],
  );
  useEffect(() => {
    if (d.data) onLoaded?.();
  }, [d.data]);
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorNotice error={d.error} onRetry={d.reload} />;
  if (!d.data) return <p className="muted">{t("lead.cardNone")}</p>;
  return <img className="card-photo" src={d.data.dataUrl} alt={t("lead.cardAlt", { name })} />;
}

export interface DeleteCase {
  leadId: string;
  name: string;
  case: "not_in_crm" | "contact_shared" | "contact_existing" | "contact_ours";
  crm: string | null;
  others: number;
  written: number;
}

/**
 * Delete with a confirm that names what happens where: per case one sentence with its count, the CRM
 * choice for the CRM admin, and the count typed for more than one lead.
 */
export function DeleteDialog({
  ids,
  open,
  onClose,
  onDeleted,
}: {
  ids: string[];
  open: boolean;
  onClose: () => void;
  onDeleted: (n: number) => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const [crm, setCrm] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const pv = useLoad<{ items: DeleteCase[]; canDeleteCrm: boolean } | null>(
    () =>
      open && ids.length ? api("GET", `/api/office/leads/delete-preview?ids=${ids.join(",")}`) : Promise.resolve(null),
    [open, ids.join(",")],
  );
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
    if (open) {
      setCrm(false);
      setTyped("");
      setErr(null);
    }
  }, [open]);
  const items = pv.data?.items ?? [];
  const n = items.length;
  const crmWord = crmName(items.find((x) => x.crm)?.crm) ?? t("del.theCrm");
  const byCase = (c: DeleteCase["case"]) => items.filter((x) => x.case === c).length;
  const inCrm = items.some((x) => x.case !== "not_in_crm");
  const needType = n > 1;
  const ok = n > 0 && (!needType || typed.trim() === String(n));
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ deleted: number }>("POST", "/api/office/leads/delete", {
        ids: items.map((x) => x.leadId),
        crm: crm ? "delete_written" : "keep",
      });
      countsChanged();
      onDeleted(r.deleted);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <dialog ref={ref} className="dialog" aria-labelledby="del-title" onClose={onClose} onCancel={onClose}>
      <h2 id="del-title" className="dialog-title">
        {t("del.title", { n: n || ids.length })}
      </h2>
      {pv.loading && !pv.data ? (
        <Loading />
      ) : (
        <div className="stack">
          <p>{t("del.where")}</p>
          {/* exactly the leads that go, by name */}
          <ul className="plain del-names" data-testid="delete-names">
            {items.slice(0, 10).map((x) => (
              <li key={x.leadId}>
                <strong>{x.name || x.leadId.slice(0, 8)}</strong>
              </li>
            ))}
            {items.length > 10 && <li className="muted">{t("del.more", { n: items.length - 10 })}</li>}
          </ul>
          <ul className="plain" data-testid="delete-cases">
            {(["not_in_crm", "contact_ours", "contact_shared", "contact_existing"] as const)
              .filter((c) => byCase(c) > 0)
              .map((c) => (
                <li key={c} data-case={c}>
                  {t(`del.case.${c}` as Key, { n: byCase(c), crm: crmWord })}
                </li>
              ))}
          </ul>
          {inCrm &&
            (pv.data?.canDeleteCrm ? (
              <label className="check">
                <input type="checkbox" checked={crm} onChange={(e) => setCrm(e.target.checked)} />
                <span>{t("del.crmBox", { crm: crmWord })}</span>
              </label>
            ) : (
              <p className="hint">{t("del.crmAdmin")}</p>
            ))}
          {inCrm && !crm && <p className="hint">{t("del.crmKeep", { crm: crmWord })}</p>}
          {needType && (
            <div className="field">
              <label htmlFor="del-count">{t("del.typeCount", { n })}</label>
              <input
                id="del-count"
                className="input"
                inputMode="numeric"
                autoComplete="off"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
              />
            </div>
          )}
          <ErrorNotice error={err || pv.error} />
          <div className="row dialog-actions">
            <Button variant="ghost" onClick={onClose}>
              {t("del.cancel")}
            </Button>
            <Button variant="danger" icon="x" busy={busy} disabled={!ok} onClick={go}>
              {t("del.confirm", { n })}
            </Button>
          </div>
        </div>
      )}
    </dialog>
  );
}

// @relation(US-311-AC1, scope=range_start)
/** "Same name, different company" from the API's reason parts */
export function reasonSentence(t: ReturnType<typeof useI18n>["t"], r: { same: string[]; different: string[] }): string {
  const parts = [...r.same.map((g) => t(`same.s.${g}` as Key)), ...r.different.map((g) => t(`same.d.${g}` as Key))];
  const s = parts.length ? parts.join(", ") : t("same.unclear");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
// @relation(US-311-AC1, scope=range_end)

/** confidence in words with the percentage */
export function confidenceText(t: ReturnType<typeof useI18n>["t"], word: string, c: number | null) {
  return word === "unknown" || c === null
    ? t("lead.ai.conf.unknown")
    : t(`lead.ai.conf.${word}` as Key, { p: `${Math.round(c * 100)} %` });
}

interface Incident {
  id: string;
  cause: "network" | "auth" | string;
  startedAt: string;
  closedAt: string | null;
  pausedLeads: number;
  sentAfter: number;
}

// @relation(US-337, scope=range_start)
/**
 * Console part: one incident banner for the whole console with cause and start time; after recovery it
 * reads "n leads sent after the outage" until closed. Neutral colours (paused is not an error).
 */
export function IncidentBanner({ path }: { path: string }) {
  const { t, lang } = useI18n();
  const [closed, setClosed] = useState<string | null>(null);
  const d = useLoad<{ list: Incident[]; crm: string | null } | null>(async () => {
    const list = await api<Incident[]>("GET", "/api/crm/incidents").catch(() => null);
    if (!list?.length) return null;
    const ints = await api<{ kind: string; status: string }[]>("GET", "/api/integrations").catch(() => null);
    return { list, crm: crmName(ints?.find((i) => i.status === "active")?.kind) };
  }, [path]);
  useEffect(() => {
    const id = setInterval(d.reload, 30_000);
    return () => clearInterval(id);
  }, []);
  const inc = d.data?.list[0];
  if (!inc || closed === inc.id) return null;
  const crm = d.data!.crm ?? t("inc.theCrm");
  const time = new Intl.DateTimeFormat(lang === "de" ? "de-DE" : "en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(inc.startedAt));
  const open = inc.closedAt === null;
  // a closed incident with nothing sent after it is not news
  if (!open && !inc.sentAfter) return null;
  return (
    <div
      className={`incident ${open ? "incident-open" : "incident-closed"}`}
      role="status"
      data-testid="incident-banner"
    >
      <span>
        {open
          ? t(inc.cause === "auth" ? "inc.open.auth" : "inc.open.network", { crm, time, n: inc.pausedLeads })
          : t("inc.closed", { n: inc.sentAfter })}
      </span>
      <span className="row tight">
        {open && inc.cause === "auth" && (
          <a className="btn btn-secondary compact" href="/console/setup">
            {t("inc.reconnect")}
          </a>
        )}
        {!open && (
          <button className="btn btn-ghost compact" onClick={() => setClosed(inc.id)}>
            {t("inc.dismiss")}
          </button>
        )}
      </span>
    </div>
  );
}
// @relation(US-337, scope=range_end)
