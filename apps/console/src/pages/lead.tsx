// @relation(US-334, US-312, US-405, US-315, US-301-AC2, US-205b, REQ-F-100, REQ-NF-060, REQ-F-050, REQ-F-052, scope=file)
// Lead detail: header with person, company, rating, type and owner;
// contact with inline edit (save on blur, "Saved"; PATCH /v1/leads/{id}: field clocks for the phones, the CRM
// correction follows the guard), answers, the note log, the card photo, the CRM card (deep link, "in CRM
// after n s", history in sentences), consent + legal basis, AI provenance per value (model,
// provider, region, prompt version, confidence, until a person confirms it), follow-up, delete with
// the case dialog.
import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Link, navigate } from "../router.tsx";
import { useApp } from "../state.tsx";
import {
  Button,
  Card,
  ErrorNotice,
  Icon,
  Loading,
  NoteLog,
  Notice,
  PageHeader,
  Pill,
  SyncPill,
  useAnnounce,
  useLoad,
} from "../ui.tsx";
import { CardImage, confidenceText, crmName, DeleteDialog, RatingLetter, useTypeWord, v1 } from "./office.tsx";
import { FollowUpArea } from "../drafts/DraftPanel.tsx";

const CONTACT = [
  "firstName",
  "lastName",
  "email",
  "company",
  "jobTitle",
  "phone",
  "mobile",
  "website",
  "street",
  "zip",
  "city",
  "country",
] as const;
type ContactKey = (typeof CONTACT)[number];

export function LeadDetail({ id }: { id: string }) {
  const { t, dateTime } = useI18n();
  const g = useI18n().t;
  const typeWord = useTypeWord();
  const { can } = useApp();
  const d = useLoad<any>(() => api("GET", `/api/leads/${id}`), [id]);
  const o = useLoad<any>(() => api("GET", `/api/office/leads/${id}`), [id]);
  const ev = d.data?.event?.id as string | undefined;
  const crm = useLoad<any>(() => api("GET", `/api/leads/${id}/crm`).catch(() => null), [id]);
  const pv = useLoad<any>(
    () =>
      ev && can("followup.send", ev) ? api("POST", `/api/leads/${id}/follow-up/preview`, {}) : Promise.resolve(null),
    [id, ev],
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [del, setDel] = useState(false);
  const [live, say] = useAnnounce();
  if ((d.loading && !d.data) || (o.loading && !o.data)) return <Loading />;
  if (d.error || o.error) return <ErrorNotice error={d.error || o.error} onRetry={() => (d.reload(), o.reload())} />;
  const x = d.data;
  const xo = o.data;
  const c = x.lead.contact ?? {};
  const name = [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || id.slice(0, 8);
  const retry = async () => {
    setBusy("retry");
    setErr(null);
    try {
      await api("POST", `/api/leads/${id}/retry`);
      say(t("lead.retried"));
      d.reload();
      crm.reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const send = async () => {
    setBusy("send");
    setErr(null);
    try {
      const r = await api<any>("POST", `/api/leads/${id}/follow-up`, {
        idempotencyKey: crypto.randomUUID().replace(/-/g, ""),
      });
      say(t("lead.fuSent", { variant: r.variant, lang: r.language }));
      d.reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const blocked: string | null = pv.data ? (pv.data.blocked ?? null) : null;
  const capturedBy =
    xo.capturedBy.kind === "device"
      ? xo.capturedBy.name
        ? t("leads.sharedPhone", { name: xo.capturedBy.name })
        : t("leads.sharedPhoneNoName")
      : (xo.capturedBy.name ?? t("leads.teamMember"));
  const crmWord = crmName(crm.data?.crm) ?? "CRM";
  // @relation(US-346, US-341, US-232-AC1, scope=range_start)
  return (
    <>
      {live}
      <p>
        <Link to="/leads" className="back-link">
          ← {t("lead.back")}
        </Link>
      </p>
      <PageHeader
        title={name}
        sub={
          <span className="lead-meta">
            <span>{[c.company, x.event.name, dateTime(x.lead.capturedAt)].filter(Boolean).join(" · ")}</span>
            <span data-testid="captured-by">{t("lead.capturedBy", { name: capturedBy })}</span>
          </span>
        }
        actions={
          <span className="lead-tags">
            <RatingLetter level={xo.ratingLevel} />
            {xo.score !== null && <span className="score-hint">{t("leads.scoreHint", { n: xo.score })}</span>}
            <Pill tone="neutral">{typeWord(xo.contactType)}</Pill>
            {xo.owner ? (
              <Pill tone="neutral">{t("lead.ownerIs", { name: xo.owner.name ?? "" })}</Pill>
            ) : xo.needsOwner ? (
              <Pill tone="warning">{t("lead.needsOwner")}</Pill>
            ) : (
              <Pill tone="neutral">{t("lead.noOwner")}</Pill>
            )}
          </span>
        }
      />
      <ErrorNotice error={err} />
      <div className="grid-detail">
        <div className="stack">
          <Card title={t("lead.contact")}>
            {xo.can.edit ? (
              <ContactEdit id={id} contact={c} onSaved={() => (d.reload(), crm.reload())} />
            ) : (
              <dl className="dl">
                {CONTACT.filter((k) => c[k]).map((k) => (
                  <div key={k}>
                    <dt>{t(`field.${k}` as Key)}</dt>
                    <dd>{c[k]}</dd>
                  </div>
                ))}
              </dl>
            )}
          </Card>
          <Card title={t("lead.answers")}>
            {xo.intention && <p className="eyebrow">{t("lead.intention", { t: xo.intention })}</p>}
            <dl className="dl">
              {x.questions.map((q: any) => (
                <div key={q.id}>
                  <dt>{q.label}</dt>
                  <dd>{fmt(x.lead.answers?.[q.id], t)}</dd>
                </div>
              ))}
            </dl>
          </Card>
          <Card title={t("lead.notesLog")}>
            <NoteLog entries={xo.notes} meId="" />
          </Card>
          <Card title={t("lead.card")}>
            <CardImage leadId={id} name={name} />
          </Card>
          <Card title={t("lead.ai.title")}>
            {xo.ai.length === 0 ? (
              <p className="muted">{t("lead.ai.none")}</p>
            ) : (
              <ul className="plain ai-list" data-testid="ai-provenance">
                {xo.ai.map((a: any) => (
                  <li key={a.field} className="ai-item" data-field={a.field}>
                    <p>
                      <strong>{t(`field.${a.field}` as Key)}</strong>: {a.value}{" "}
                      {a.confirmed ? (
                        <Pill tone="success" icon="check">
                          {t("lead.ai.confirmed")}
                        </Pill>
                      ) : (
                        <Pill tone="info" icon="eye">
                          {t("lead.ai.unconfirmed")}
                        </Pill>
                      )}
                    </p>
                    <dl className="ai-prov">
                      <div>
                        <dt>{t("lead.ai.model")}</dt>
                        <dd>{a.model ?? "–"}</dd>
                      </div>
                      <div>
                        <dt>{t("lead.ai.provider")}</dt>
                        <dd>{a.provider ?? "–"}</dd>
                      </div>
                      <div>
                        <dt>{t("lead.ai.region")}</dt>
                        <dd>{a.region ?? "–"}</dd>
                      </div>
                      <div>
                        <dt>{t("lead.ai.prompt")}</dt>
                        <dd>{a.promptVersion ?? "–"}</dd>
                      </div>
                      <div>
                        <dt>{t("lead.ai.confidence")}</dt>
                        <dd>{confidenceText(t, a.confidenceWord, a.confidence)}</dd>
                      </div>
                    </dl>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
        <div className="stack">
          {/* one follow-up card on top of the right column: one consent line, the personal mail
              (AI draft, sent from the owner's own mailbox) and the event's template mail (sent by leadfair) */}
          <FollowUpArea
            leadId={id}
            canDraft={can("draft.create", ev)}
            template={
              can("followup.send", ev) ? (
                <>
                  {pv.loading ? (
                    <Loading />
                  ) : pv.data?.template === false ? (
                    <Notice tone="info">{t("lead.fuNoTemplate")}</Notice>
                  ) : pv.data ? (
                    <>
                      <p className="eyebrow">
                        {pv.data.variant} · {pv.data.language}
                      </p>
                      <p>
                        <strong>{pv.data.subject}</strong>
                      </p>
                      <p className="prewrap preview">{pv.data.body}</p>
                      {pv.data.attachments?.length > 0 && (
                        <p className="sub">
                          {t("lead.attachments")}: {pv.data.attachments.map((a: any) => a.filename).join(", ")}
                        </p>
                      )}
                    </>
                  ) : null}
                  <ErrorNotice error={pv.error} />
                  <Button
                    variant="secondary"
                    icon="mail"
                    onClick={send}
                    busy={busy === "send"}
                    disabled={Boolean(blocked) || !pv.data || pv.data.template === false}
                    reason={blocked ? t(`lead.fuBlocked.${blocked}` as Key) : null}
                  >
                    {t("lead.fuSend")}
                  </Button>
                  {x.followUps.length > 0 && (
                    <>
                      <h4 className="h3">{t("lead.fuHistory")}</h4>
                      <ul className="plain">
                        {x.followUps.map((m: any) => (
                          <li key={m.id}>
                            <Pill
                              tone={m.status === "sent" ? "success" : m.status === "failed" ? "danger" : "warning"}
                              icon={m.status === "sent" ? "check" : m.status === "failed" ? "warn" : "clock"}
                            >
                              {m.status}
                            </Pill>{" "}
                            {m.subject} <span className="sub">{dateTime(m.sent_at ?? m.created_at)}</span>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </>
              ) : null
            }
          />
          <Card title={t("lead.syncTitle")} actions={<SyncPill status={x.sync.status} />}>
            {crm.data?.status === "synced" ? (
              <p className="crm-line" data-testid="crm-line">
                <span>{t("lead.crm.in", { crm: crmWord })}</span>
                {crm.data.deepLink && (
                  <a href={crm.data.deepLink} target="_blank" rel="noopener noreferrer">
                    {t("lead.crm.open", { crm: crmWord })} <Icon name="arrow" size="xs" />
                  </a>
                )}
                {crm.data.inCrmAfterMs !== null && (
                  <span className="muted">{t("lead.crm.after", { t: afterText(crm.data.inCrmAfterMs) })}</span>
                )}
              </p>
            ) : (
              <p className="muted">{x.sync.reason ?? t("lead.crm.notYet")}</p>
            )}
            {crm.data?.ownerWarning && (
              <Notice tone="warning">{t("lead.crm.ownerWarning", { why: crm.data.ownerWarning })}</Notice>
            )}
            {(crm.data?.history?.length ?? 0) > 0 && (
              <>
                <h3 className="h3">{t("lead.crm.history")}</h3>
                <ul className="log" data-testid="crm-history">
                  {crm.data.history.map((hh: string, i: number) => (
                    <li key={i}>{hh}</li>
                  ))}
                </ul>
              </>
            )}
            {can("lead.sync_retry", ev) && x.sync.status !== "synced" && (
              <Button onClick={retry} busy={busy === "retry"} icon="sync">
                {t("lead.retry")}
              </Button>
            )}
          </Card>
          <Card title={t("lead.consent")}>
            {/* "asked, refused" reads differently from "not asked" */}
            {x.emailConsent && <p data-testid="email-consent">{t(`lead.emailConsent.${x.emailConsent}` as Key)}</p>}
            <ul className="plain">
              {x.consents.map((r: any) => (
                <li key={r.purpose}>
                  <strong>{t(`lead.purpose.${r.purpose}` as Key)}</strong> · {t(`lead.basis.${r.legal_basis}` as Key)}
                  <span className="sub">
                    {r.purpose === "marketing_email" && r.state ? (
                      // the marketing state in words (confirmed / declined / unsubscribed / pending ...)
                      <>
                        {g(`pr.mk.${r.state}` as Key)}
                        {r.doi_confirmed_at || r.doi_declined_at || r.withdrawn_at
                          ? ` · ${g("pr.mk.since", { date: dateTime(r.doi_confirmed_at ?? r.doi_declined_at ?? r.withdrawn_at) })}`
                          : ""}{" "}
                        ·{" "}
                        {t("lead.given", {
                          date: dateTime(r.given_at),
                          v: r.notice_version ?? "–",
                          lang: r.language ?? "–",
                          method: r.method,
                        })}
                      </>
                    ) : r.withdrawn_at ? (
                      t("lead.withdrawn", { date: dateTime(r.withdrawn_at) })
                    ) : r.purpose === "lead_capture" ? (
                      dateTime(r.given_at)
                    ) : (
                      t("lead.given", {
                        date: dateTime(r.given_at),
                        v: r.notice_version ?? "–",
                        lang: r.language ?? "–",
                        method: r.method,
                      })
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
          {(x.visitorMails?.length ?? 0) > 0 && (
            <Card title={g("pr.mk.mails")}>
              <ul className="plain">
                {x.visitorMails.map((m: any) => (
                  <li key={m.id}>
                    <Pill
                      tone={m.status === "sent" ? "success" : m.status === "failed" ? "danger" : "warning"}
                      icon={m.status === "sent" ? "check" : m.status === "failed" ? "warn" : "clock"}
                    >
                      {g(`pr.mk.kind.${m.kind}` as Key)}
                    </Pill>{" "}
                    <span className="sub">{dateTime(m.sent_at ?? m.created_at)}</span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>
      {xo.can.delete && (
        <div className="footer-bar lead-footer">
          <Button variant="danger" icon="x" onClick={() => setDel(true)}>
            {t("lead.delete")}
          </Button>
        </div>
      )}
      <DeleteDialog
        ids={[id]}
        open={del}
        onClose={() => setDel(false)}
        onDeleted={() => {
          setDel(false);
          navigate("/leads");
        }}
      />
    </>
  );
  // @relation(US-346, US-341, US-232-AC1, scope=range_end)
}

/** "12 s" / "3 min" */
const afterText = (ms: number) =>
  ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`;

// @relation(US-312, scope=range_start)
/**
 * Every contact field editable; saved on blur through PATCH /v1/leads/{id} with If-Match:
 * saves run one after the other, each with the ETag of the previous answer; on 412 the lead is read again and the
 * field is sent again when nobody else changed THAT field (field-level merge, as on the phones); only a change of the
 * same field is a conflict. The ETag also covers the CRM state, so a background CRM sync can move it again between the
 * re-read and the resend: the merge is tried up to MERGE_TRIES times, each time with a fresh read and the same check. The inputs stay read-only until the first ETag is there (never `If-Match: *`).
 */
const MERGE_TRIES = 3;
// @relation(US-312, scope=range_end)

function ContactEdit({
  id,
  contact,
  onSaved,
}: {
  id: string;
  contact: Record<string, string | undefined>;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const init = () => Object.fromEntries(CONTACT.map((k) => [k, contact[k] ?? ""])) as Record<string, string>;
  const [vals, setVals] = useState<Record<string, string>>(init);
  const base = useRef<Record<string, string>>(init());
  const etag = useRef<string | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [ready, setReady] = useState(false);
  const [state, setState] = useState<Record<string, "saving" | "saved" | undefined>>({});
  const [err, setErr] = useState<unknown>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const read = async () => {
    const r = await v1<{ contact: Record<string, string> }>("GET", `/v1/leads/${id}`);
    etag.current = r.etag;
    return Object.fromEntries(CONTACT.map((k) => [k, r.data.contact?.[k] ?? ""])) as Record<string, string>;
  };
  useEffect(() => {
    setReady(false);
    read()
      .then((now) => {
        base.current = now;
        setVals(now);
        setReady(true);
      })
      .catch(setErr);
  }, [id]);
  const send = async (k: ContactKey, v: string, tries = 0): Promise<void> => {
    try {
      const r = await v1(
        "PATCH",
        `/v1/leads/${id}`,
        { policy: "overwrite", contact: { [k]: v === "" ? null : v } },
        { "if-match": etag.current! },
      );
      etag.current = r.etag;
      base.current = { ...base.current, [k]: v };
      setState((s) => ({ ...s, [k]: "saved" }));
      onSaved();
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 412) || tries >= MERGE_TRIES) throw e;
      const server = await read();
      if ((server[k] ?? "") === (base.current[k] ?? "")) {
        // someone changed other fields: keep theirs, send ours again on the new version
        const old = base.current;
        base.current = { ...server, [k]: old[k] ?? "" };
        // fields the user did not touch show the colleague's value; typed, unsaved text stays
        setVals(
          (cur) =>
            Object.fromEntries(
              CONTACT.map((f) => [f, cur[f] !== (old[f] ?? "") ? cur[f]! : (server[f] ?? "")]),
            ) as Record<string, string>,
        );
        return send(k, v, tries + 1);
      }
      // the same field changed meanwhile: a real conflict, the server value wins on screen
      base.current = server;
      setVals((cur) => ({ ...cur, [k]: server[k] ?? "" }));
      setState((s) => ({ ...s, [k]: undefined }));
      setConflict(k);
    }
  };
  const save = (k: ContactKey) => {
    const v = (vals[k] ?? "").trim();
    if (!ready || (base.current[k] ?? "") === v) return;
    setState((s) => ({ ...s, [k]: "saving" }));
    setErr(null);
    setConflict(null);
    queue.current = queue.current.then(() =>
      send(k, v).catch((e) => {
        setState((s) => ({ ...s, [k]: undefined }));
        setErr(e);
      }),
    );
  };
  return (
    <div className="stack">
      <p className="hint">{t("lead.editHint")}</p>
      {conflict && (
        <Notice tone="warning">{t("lead.saveConflictField", { field: t(`field.${conflict}` as Key) })}</Notice>
      )}
      <ErrorNotice error={err} />
      <div className="edit-grid">
        {CONTACT.map((k) => (
          <div className="field" key={k}>
            <label htmlFor={`f-${k}`}>{t(`field.${k}` as Key)}</label>
            <input
              id={`f-${k}`}
              className="input"
              value={vals[k]}
              readOnly={!ready}
              aria-busy={!ready || undefined}
              onChange={(e) => setVals((cur) => ({ ...cur, [k]: e.target.value }))}
              onBlur={() => save(k)}
              aria-describedby={`s-${k}`}
            />
            <span id={`s-${k}`} className="save-state" aria-live="polite">
              {state[k] === "saving" ? t("lead.saving") : state[k] === "saved" ? t("lead.saved") : ""}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function fmt(v: unknown, t: ReturnType<typeof useI18n>["t"]): string {
  if (v === undefined || v === null || v === "") return "–";
  if (typeof v === "boolean") return v ? t("app.yes") : t("app.no");
  if (Array.isArray(v)) return v.join(", ");
  return String(v);
}
