// @relation(US-346, US-341, scope=file)
// follow-up draft on the lead page. leadfair drafts, the owner sends from their own mailbox.
// FollowUpArea is the lead page's one follow-up card: one consent line for both channels, the personal mail
// (this AI draft, sent from the user's own mailbox) and, below it, the event's template mail (sent by leadfair,
// passed in by the lead page). DraftPanel: "Draft follow-up" (progress line; after 10 s the user may leave),
// options (language, shorter, more formal, Sie / Du; "options changed" hint), the draft marked as AI-written (AI Act
// Art. 50; model and prompt under Details), sentences the record does not support struck through IN PLACE with one
// reason per kind and a next step (XG-CL-3), editable subject and text (a sentence removed because the record
// does not support it stays insertable; one removed for missing consent, a link or an instruction does not: the
// server checks again, the user can still type anything in the mail program and is responsible for it), one primary
// action "Open in <last used target>", Copy (body only), "Mark as sent" (stores what was sent). A draft written
// under marketing consent that is gone now is stale: no compose / copy.
// Errors are sentences with a next step; with the budget used up the user can still write by hand.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Button, Card, errorText, Notice, Pill, useAnnounce, useLoad } from "../ui.tsx";
import { composeLinks, copyText, type ComposeLink, type ComposeTarget } from "./compose.ts";
import "./drafts.css";

const LANGS = ["de", "en", "fr", "it", "es", "nl"] as const;
type Lang = (typeof LANGS)[number];
type FlagKind =
  "not_in_record" | "colleague" | "link" | "offer_without_consent" | "instruction" | "unverified" | "not_requested";
interface Flag {
  kind: FlagKind;
  claim: string;
}
interface Sentence {
  text: string;
  kept: boolean;
  flags: Flag[];
  origin?: "record" | "model";
}
/** kinds a user may put back with one click (a fact the user knows is true); consent, links and instructions: never */
const INSERTABLE: FlagKind[] = ["not_in_record", "colleague", "unverified"];
const insertable = (s: Sentence) => s.flags.length > 0 && s.flags.every((f) => INSERTABLE.includes(f.kind));
const unsafe = (s: Sentence) => s.flags.some((f) => f.kind === "link" || f.kind === "instruction");
/** re-check 2 U1: the cause of a removal (counted by cause, not as "the record does not support it") */
const cause = (s: Sentence): "consent" | "unsafe" | "record" =>
  unsafe(s)
    ? "unsafe"
    : s.flags.some((f) => f.kind === "offer_without_consent" || f.kind === "not_requested")
      ? "consent"
      : "record";
interface Options {
  language: Lang;
  shorter: boolean;
  formal: boolean;
  address: "sie" | "du" | null;
}
interface Draft {
  id: string;
  createdAt: string;
  model: string;
  region: string;
  promptVersion: string;
  language: Lang;
  options: Options;
  marketing: "confirmed" | "requested_only";
  subject: string;
  body: string;
  review: {
    mode?: "reply" | "free";
    subjectReplaced: { text: string; flags: Flag[] } | null;
    paragraphs: { sentences: Sentence[] }[];
  };
  flagged: number;
  withheld: number;
  sentAt: string | null;
  sentSubject: string | null;
  sentBody: string | null;
  stale: boolean;
}
type MarketingState = "confirmed" | "doi_pending" | "doi_expired" | "doi_declined" | "withdrawn" | "none";
interface DraftsView {
  canCreate: boolean;
  recipient: string | null;
  language: Lang;
  marketing: "confirmed" | "requested_only";
  marketingState: MarketingState;
  lastSentAt: string | null;
  drafts: Draft[];
}

const TARGET_KEY = "lc.draft.target";
const lastTarget = (): ComposeTarget => {
  try {
    const v = localStorage.getItem(TARGET_KEY);
    return v === "gmail" || v === "mailto" ? v : "outlook";
  } catch {
    return "outlook";
  }
};
const rememberTarget = (t: ComposeTarget) => {
  try {
    localStorage.setItem(TARGET_KEY, t);
  } catch {
    /* per-viewer convenience only */
  }
};
/** server error codes with their own sentence and whether "Try again" helps */
const ERRORS: Record<string, { key: Key; retry: boolean; manual: boolean }> = {
  llm_budget: { key: "draft.err.budget", retry: false, manual: true },
  too_many_drafts: { key: "draft.err.tooMany", retry: false, manual: true },
  drafts_unavailable: { key: "draft.err.unavailable", retry: false, manual: true },
  llm_unavailable: { key: "draft.err.busy", retry: true, manual: true },
  no_eu_route: { key: "draft.err.noRoute", retry: true, manual: true },
  draft_failed: { key: "draft.err.failed", retry: true, manual: true },
  consent_changed: { key: "draft.err.consentChanged", retry: false, manual: false },
  network: { key: "draft.err.network", retry: true, manual: false },
};

/** one reason per kind, the longest claim of each */
function reasons(flags: Flag[]): Flag[] {
  const byKind = new Map<FlagKind, Flag>();
  for (const f of flags) {
    const cur = byKind.get(f.kind);
    if (!cur || f.claim.length > cur.claim.length) byKind.set(f.kind, f);
  }
  return [...byKind.values()];
}

/** The lead page's follow-up card: one consent line, the personal mail, the event's template mail. */
export function FollowUpArea({
  leadId,
  canDraft,
  template,
}: {
  leadId: string;
  canDraft: boolean;
  template: ReactNode | null;
}) {
  const { t } = useI18n();
  if (!canDraft && !template) return null;
  return (
    <Card title={t("fu.title")} className="followup-area">
      <div className="stack" id="follow-up" data-testid="followup-area">
        {canDraft && <DraftPanel leadId={leadId} />}
        {template && (
          <section
            className="stack followup-template"
            aria-labelledby={`fu-template-${leadId}`}
            data-testid="followup-template"
          >
            <h3 className="h3" id={`fu-template-${leadId}`}>
              {t("fu.template")}
            </h3>
            <p className="hint">{t("fu.templateNote")}</p>
            {template}
          </section>
        )}
      </div>
    </Card>
  );
}

export function DraftPanel({ leadId }: { leadId: string }) {
  const { t, lang: uiLang, dateTime } = useI18n();
  const v = useLoad<DraftsView | null>(
    () =>
      api<DraftsView>("GET", `/api/leads/${leadId}/drafts`).catch((e) =>
        e instanceof ApiError && (e.status === 403 || e.status === 404) ? null : Promise.reject(e),
      ),
    [leadId],
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [manual, setManual] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [editing, setEditing] = useState(false);
  const [confirmRewrite, setConfirmRewrite] = useState(false);
  const [opts, setOpts] = useState<{ language: Lang; shorter: boolean; formal: boolean; address: "sie" | "du" }>({
    language: "en",
    shorter: false,
    formal: false,
    address: "sie",
  });
  const [busy, setBusy] = useState<"write" | "sent" | null>(null);
  const [secs, setSecs] = useState(0);
  const [err, setErr] = useState<unknown>(null);
  const [notice, setNotice] = useState<"longBody" | "copied" | "copyFailed" | null>(null);
  const [target, setTarget] = useState<ComposeTarget>(lastTarget);
  const [live, say] = useAnnounce();
  const started = useRef(0);
  const run = useRef(0);

  const show = (d: Draft) => {
    setDraft(d);
    setManual(false);
    setSubject(d.sentSubject ?? d.subject);
    setBody(d.sentBody ?? d.body);
    setEditing(false);
    setConfirmRewrite(false);
    setNotice(null);
  };
  useEffect(() => {
    if (!v.data) return;
    const latest = v.data.drafts[0] ?? null;
    setOpts((o) => ({
      ...o,
      language: latest?.language ?? v.data!.language,
      shorter: latest?.options.shorter ?? false,
      formal: latest?.options.formal ?? false,
      address: latest?.options.address ?? "sie",
    }));
    if (latest) show(latest);
  }, [v.data]);
  useEffect(() => {
    if (busy !== "write") return;
    started.current = Date.now();
    setSecs(0);
    const h = setInterval(() => setSecs(Math.floor((Date.now() - started.current) / 1000)), 500);
    return () => clearInterval(h);
  }, [busy]);

  if (!v.data) return v.error ? <Notice tone="danger">{errorText(t, v.error)}</Notice> : null;
  const view = v.data;
  const edited = draft !== null && !draft.sentAt && body !== draft.body;

  const write = async () => {
    if (edited && !confirmRewrite) {
      setConfirmRewrite(true);
      return;
    }
    const mine = ++run.current;
    setConfirmRewrite(false);
    setBusy("write");
    setErr(null);
    try {
      const d = await api<Draft>("POST", `/api/leads/${leadId}/drafts`, {
        language: opts.language,
        shorter: opts.shorter,
        formal: opts.formal,
        ...(opts.language === "de" ? { address: opts.address } : {}),
      });
      if (mine === run.current) show(d);
    } catch (e) {
      if (mine === run.current) setErr(e);
    } finally {
      if (mine === run.current) setBusy(null);
    }
  };
  /** stop waiting (the server keeps the draft; it is shown when the user comes back) */
  const cancel = () => {
    run.current++;
    setBusy(null);
  };
  const writeYourself = () => {
    setErr(null);
    setDraft(null);
    setManual(true);
    setSubject(t(`draft.fallbackSubject` as Key));
    setBody("");
    setEditing(true);
  };
  const copy = (text: string): Promise<boolean> =>
    navigator.clipboard.writeText(text).then(
      () => true,
      () => {
        setNotice("copyFailed");
        return false;
      },
    );
  const open = async (l: ComposeLink) => {
    rememberTarget(l.target);
    setTarget(l.target);
    if (!l.bodyInLink && (await copy(body))) setNotice("longBody");
  };
  const markSent = async () => {
    if (!draft) return;
    setBusy("sent");
    setErr(null);
    try {
      const r = await api<{ draft: Draft }>("POST", `/api/leads/${leadId}/drafts/${draft.id}/sent`, {
        lang: uiLang === "de" ? "de" : "en",
        subject,
        body,
      });
      setDraft(r.draft);
      v.setData({ ...view, lastSentAt: r.draft.sentAt });
      say(t("draft.sentNote"));
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const insert = (sentence: string) => {
    const paras = body.split(/\n\n/);
    // before the closing paragraph (the user takes responsibility for the sentence)
    if (paras.length > 1) paras.splice(paras.length - 1, 0, sentence);
    else paras.push(sentence);
    setBody(paras.join("\n\n"));
  };

  const stale = draft?.stale === true;
  const hasText = draft !== null || manual;
  const links = hasText && !stale ? composeLinks(view.recipient, subject, body) : [];
  const primary = links.find((l) => l.target === target) ?? links[0] ?? null;
  const flagText = (f: Flag) => t(`draft.flag.${f.kind}` as Key, { claim: f.claim });
  const linkLabel: Record<ComposeTarget, Key> = {
    outlook: "draft.openOutlook",
    gmail: "draft.openGmail",
    mailto: "draft.openMail",
  };
  const removed = draft ? draft.review.paragraphs.flatMap((p) => p.sentences).filter((s) => !s.kept) : [];
  // re-check 2 U3: the AI's one personal sentence (reply mode) gets one fixed reason, never a folded word list
  const why = (s: Sentence) =>
    s.origin === "model" ? t("draft.personalWhy") : reasons(s.flags).map(flagText).join("; ");
  const removedParts = (["consent", "record", "unsafe"] as const)
    .map((c) => [c, removed.filter((s) => cause(s) === c).length] as const)
    .filter(([, n]) => n > 0)
    .map(([c, n]) => t(`draft.removedBy.${c}` as Key, { n }))
    .join("; ");
  const optionsChanged =
    draft !== null &&
    (draft.options.language !== opts.language ||
      draft.options.shorter !== opts.shorter ||
      draft.options.formal !== opts.formal ||
      (opts.language === "de" && draft.options.address !== opts.address));
  const errInfo = err instanceof ApiError ? ERRORS[err.code] : undefined;
  const mk = view.marketingState ?? (view.marketing === "confirmed" ? "confirmed" : "none");
  const sentAt = draft?.sentAt ?? view.lastSentAt;

  const linkEl = (l: ComposeLink, variant: "primary" | "secondary") => (
    <a
      key={l.target}
      className={`btn btn-${variant}`}
      href={l.href}
      target={l.target === "mailto" ? undefined : "_blank"}
      rel="noopener noreferrer"
      title={l.target === "outlook" ? t("draft.outlookHint") : undefined}
      onClick={() => void open(l)}
      data-testid={`draft-open-${l.target}`}
      data-body-in-link={l.bodyInLink ? "yes" : "no"}
    >
      <span>{t(linkLabel[l.target])}</span>
      {!l.bodyInLink && <span className="draft-link-note"> · {t("draft.textCopied")}</span>}
    </a>
  );

  return (
    <section className="stack draft-panel" data-testid="draft-panel" aria-labelledby={`draft-title-${leadId}`}>
      {live}
      <div className="draft-head">
        <h3 className="h3" id={`draft-title-${leadId}`}>
          {t("draft.title")}
        </h3>
        <Pill tone="info" icon="eye">
          {t("draft.aiBadge")}
        </Pill>
      </div>
      <p className="hint" data-testid="draft-marketing">
        {t(`draft.mk.${mk}` as Key)}
      </p>
      {sentAt && (
        <p data-testid="draft-last-sent">
          <Pill tone="success" icon="check">
            {t("draft.lastSent", { date: dateTime(sentAt) })}
          </Pill>
        </p>
      )}
      {/* re-check 2 U4: the intro only before the first draft */}
      {!draft && !manual && <p className="hint">{t("draft.intro")}</p>}
      <fieldset className="draft-options">
        <div className="field">
          <label htmlFor={`draft-lang-${leadId}`}>{t("draft.language")}</label>
          <select
            id={`draft-lang-${leadId}`}
            className="input compact"
            value={opts.language}
            onChange={(e) => setOpts({ ...opts, language: e.target.value as Lang })}
          >
            {LANGS.map((l) => (
              <option key={l} value={l}>
                {t(`draft.lang.${l}` as Key)}
              </option>
            ))}
          </select>
        </div>
        <label className="draft-check">
          <input
            type="checkbox"
            checked={opts.shorter}
            onChange={(e) => setOpts({ ...opts, shorter: e.target.checked })}
          />{" "}
          {t("draft.shorter")}
        </label>
        <label className="draft-check">
          <input
            type="checkbox"
            checked={opts.formal}
            onChange={(e) => setOpts({ ...opts, formal: e.target.checked })}
          />{" "}
          {t("draft.formal")}
        </label>
        {opts.language === "de" && (
          <div className="draft-address" role="radiogroup" aria-label={t("draft.address")}>
            {(["sie", "du"] as const).map((a) => (
              <label key={a} className="draft-check">
                <input
                  type="radio"
                  name={`draft-address-${leadId}`}
                  checked={opts.address === a}
                  onChange={() => setOpts({ ...opts, address: a })}
                />{" "}
                {t(`draft.${a}` as Key)}
              </label>
            ))}
          </div>
        )}
        {(draft || manual) && view.canCreate && (
          <Button
            variant={stale ? "primary" : "ghost"}
            icon="mail"
            onClick={write}
            busy={busy === "write"}
            data-testid="draft-create"
          >
            {t("draft.regenerate")}
          </Button>
        )}
      </fieldset>
      {optionsChanged && !busy && (
        <p className="hint" data-testid="draft-options-changed">
          {t("draft.optionsChanged")}
        </p>
      )}
      {confirmRewrite && (
        <Notice tone="warning">
          <p>{t("draft.confirmRewrite")}</p>
          <div className="row">
            <Button variant="primary" onClick={write} data-testid="draft-confirm-rewrite">
              {t("draft.replace")}
            </Button>
            <Button variant="ghost" onClick={() => setConfirmRewrite(false)}>
              {t("draft.keepEditing")}
            </Button>
          </div>
        </Notice>
      )}
      {!draft && !manual && view.canCreate && (
        <div className="row">
          <Button variant="primary" icon="mail" onClick={write} busy={busy === "write"} data-testid="draft-create">
            {t("draft.create")}
          </Button>
        </div>
      )}
      {busy === "write" && (
        <div className="stack" role="status" data-testid="draft-progress">
          <p className="draft-progress">{t("draft.progress", { n: secs })}</p>
          {secs >= 10 && (
            <div className="row">
              <span className="hint">{t("draft.slow")}</span>
              <Button variant="ghost" onClick={cancel} data-testid="draft-cancel">
                {t("draft.cancel")}
              </Button>
            </div>
          )}
        </div>
      )}
      {err != null && (
        <Notice tone="danger">
          <p data-testid="draft-error">{errInfo ? t(errInfo.key) : errorText(t, err)}</p>
          <div className="row">
            {(errInfo?.retry ?? !(err instanceof ApiError)) && (
              <Button variant="secondary" onClick={write} data-testid="draft-retry">
                {t("app.retry")}
              </Button>
            )}
            {errInfo?.manual && (
              <Button variant="ghost" onClick={writeYourself} data-testid="draft-write-yourself">
                {t("draft.writeYourself")}
              </Button>
            )}
          </div>
          {err instanceof ApiError && (
            <details className="sub">
              <summary>{t("draft.details")}</summary>
              {err.status} {err.code} · {dateTime(new Date().toISOString())}
            </details>
          )}
        </Notice>
      )}
      {hasText && (
        <div className="stack" data-testid="draft-result">
          {draft && (
            <div className="draft-ai" data-testid="draft-ai-mark">
              <p>
                <strong>{t("draft.aiBadge")}</strong> · {dateTime(draft.createdAt)} · {t("draft.aiMark")}
              </p>
              <details className="sub">
                <summary>{t("draft.details")}</summary>
                {t("draft.meta", { model: draft.model, prompt: draft.promptVersion })}
              </details>
            </div>
          )}
          {stale && (
            <Notice tone="warning">
              <span data-testid="draft-stale">{t("draft.stale")}</span>
            </Notice>
          )}
          {draft && draft.withheld > 0 && <Notice tone="warning">{t("draft.withheld", { n: draft.withheld })}</Notice>}
          {draft?.sentAt && draft.sentBody !== null && <p className="hint">{t("draft.whatYouSent")}</p>}
          <div className="field">
            <label htmlFor={`draft-subject-${leadId}`}>{t("draft.subject")}</label>
            <div className="row draft-subject-row">
              <input
                id={`draft-subject-${leadId}`}
                className="input"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                data-testid="draft-subject"
              />
              {view.recipient && !stale && (
                <Button
                  variant="ghost"
                  onClick={async () => {
                    if (await copy(subject)) setNotice("copied");
                  }}
                  data-testid="draft-copy-subject"
                >
                  {t("draft.copySubject")}
                </Button>
              )}
            </div>
            {draft?.review.subjectReplaced && (
              <span className="draft-why" data-testid="draft-subject-replaced">
                {t("draft.subjectReplaced", {
                  text: draft.review.subjectReplaced.text,
                  why: reasons(draft.review.subjectReplaced.flags).map(flagText).join("; "),
                })}
              </span>
            )}
          </div>
          {editing || edited || manual || (draft?.sentAt && draft.sentBody !== null) ? (
            <div className="field">
              <label htmlFor={`draft-body-${leadId}`}>{t("draft.body")}</label>
              <textarea
                id={`draft-body-${leadId}`}
                className="input textarea draft-text"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                data-testid="draft-body"
              />
              {removed.length > 0 && (
                <div className="stack draft-removed" data-testid="draft-removed">
                  <p className="hint">{t("draft.removedList")}</p>
                  {removed.map((s, i) => (
                    <div key={i} className="stack draft-removed-item" data-testid="draft-removed-item">
                      <div className="row">
                        <del>{s.text}</del>
                        {insertable(s) && (
                          <Button variant="ghost" onClick={() => insert(s.text)} data-testid="draft-insert">
                            {t("draft.insert")}
                          </Button>
                        )}
                      </div>
                      <span className="draft-why" data-testid="draft-removed-why">
                        {why(s)}
                        {!insertable(s) && ` · ${t(unsafe(s) ? "draft.notInsertableUnsafe" : "draft.notInsertable")}`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {draft && !edited && editing && (
                <Button variant="ghost" onClick={() => setEditing(false)} data-testid="draft-back-to-review">
                  {t("draft.backToReview")}
                </Button>
              )}
            </div>
          ) : (
            draft && (
              <>
                {removed.length > 0 && (
                  <p className="hint" data-testid="draft-removed-count">
                    {t("draft.removedSummary", { parts: removedParts })}
                    {removed.some(insertable) && <span data-testid="draft-if-true"> {t("draft.ifTrue")}</span>}
                  </p>
                )}
                <div className="draft-review" data-testid="draft-review" aria-label={t("draft.body")}>
                  {draft.review.paragraphs.map((p, i) => (
                    <p key={i}>
                      {p.sentences.map((s, j) =>
                        s.kept ? (
                          <span key={j}>{s.text} </span>
                        ) : (
                          <span key={j} className="draft-flagged" data-testid="draft-flag">
                            {/* re-check 2 U2: a struck list line keeps its own line; the break comes after the reason */}
                            <del>{s.text.replace(/\n$/, "")}</del>
                            <span className="draft-why">
                              {t("draft.removed")}: {why(s)}
                            </span>
                            {/\n$/.test(s.text) ? "\n" : " "}
                          </span>
                        ),
                      )}
                    </p>
                  ))}
                </div>
                <div className="row">
                  <Button variant="ghost" icon="list" onClick={() => setEditing(true)} data-testid="draft-edit">
                    {t("draft.edit")}
                  </Button>
                </div>
              </>
            )
          )}
          {notice && <Notice tone={notice === "copyFailed" ? "warning" : "info"}>{t(`draft.${notice}` as Key)}</Notice>}
          {!stale && (
            <p className="hint" data-testid="draft-responsible">
              {t("draft.responsible")}
            </p>
          )}
          {!stale && !view.recipient && <Notice tone="info">{t("draft.noEmail")}</Notice>}
          {!stale && (
            <div className="row draft-actions">
              {primary && linkEl(primary, "primary")}
              {links.filter((l) => l !== primary).map((l) => linkEl(l, "secondary"))}
              <Button
                variant={primary ? "secondary" : "primary"}
                icon="list"
                onClick={async () => {
                  if (
                    await copy(
                      copyText(view.recipient, subject, body, { to: t("draft.to"), subject: t("draft.subject") }),
                    )
                  )
                    setNotice("copied");
                }}
                data-testid="draft-copy"
              >
                {view.recipient ? t("draft.copyText") : t("draft.copy")}
              </Button>
              {draft &&
                (draft.sentAt ? (
                  <Pill tone="success" icon="check">
                    {t("draft.sentAt", { date: dateTime(draft.sentAt) })}
                  </Pill>
                ) : (
                  <Button
                    variant="secondary"
                    icon="check"
                    onClick={markSent}
                    busy={busy === "sent"}
                    data-testid="draft-mark-sent"
                  >
                    {t("draft.markSent")}
                  </Button>
                ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
