// @relation(US-261, US-248-AC4, scope=file)
// Teams channels: booth cards in the customer's Teams channel through a Workflows flow. Set up in a few
// minutes with the guide (team or service account, never a person's account), "Save and send test card", then the
// channel list says per channel: working / paused with the reason in words and the fix, last successful post, card
// types. A broken channel shows a banner with the count. The flow URL is a secret: pasted once, never shown again
// (only its last 6 characters). Also: TeamsAddressPanel / OwnTeamsAddress for team page, profile.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, api } from "../api.ts";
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
  Pill,
  Select,
  TextInput,
  useAnnounce,
  useLoad,
} from "../ui.tsx";

export const CARD_TYPES = ["top_lead", "help", "handover", "key_account", "digest"] as const;
type CardType = (typeof CARD_TYPES)[number];

export interface TeamsChannel {
  id: string;
  name: string;
  eventId: string | null;
  urlTail: string;
  cardTypes: CardType[];
  language: "de" | "en";
  mentions: boolean;
  digestTime: string;
  status: "working" | "broken";
  brokenCode: string | null;
  brokenAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  queued: number;
  version: number;
  hideCapturedBy: boolean;
  flowOwner: string | null;
  flowOwnerLeft: boolean;
  flowOwnerIsMember?: boolean;
  confirmedAt: string | null;
  dropped: number;
}
interface TestResult {
  ok: boolean;
  status: number | null;
  reason: string | null;
  mention?: boolean;
  channel: TeamsChannel;
}

const URL_REASONS = new Set([
  "host_not_allowed",
  "office_connector",
  "not_a_workflow",
  "not_https",
  "port_not_allowed",
  "not_public",
  "not_a_url",
  "too_long",
]);
/** an error code of the flow or the network -> a sentence key */
export function reasonKey(code: string | null): Key {
  if (!code) return "teams.why.unknown";
  if (code === "http_401" || code === "http_403") return "teams.why.denied";
  if (code === "http_404" || code === "http_410") return "teams.why.gone";
  if (code === "failures") return "teams.why.failures";
  if (code === "rate_limited" || code === "http_429") return "teams.why.rate";
  if (code === "cooldown") return "teams.why.cooldown";
  if (code === "http_400" || code === "http_413") return "teams.why.refused";
  if (
    code === "timeout" ||
    code === "connection_refused" ||
    code === "connection_reset" ||
    code === "dns_error" ||
    code === "network_error" ||
    code === "tls_error" ||
    /^http_5/.test(code)
  )
    return "teams.why.unreachable";
  return "teams.why.unknown";
}
/** the fix for a broken channel */
const fixKey = (code: string | null): Key =>
  gone(code)
    ? "teams.fix.gone"
    : code === "http_401" || code === "http_403"
      ? "teams.fix.denied"
      : "teams.fix.failures";
/** the flow was deleted: only a new URL helps */
const gone = (code: string | null) => code === "http_404" || code === "http_410";
const urlError = (t: ReturnType<typeof useI18n>["t"], e: unknown): string | null =>
  e instanceof ApiError && e.code === "url_refused" && URL_REASONS.has(String(e.extra?.reason))
    ? t(`teams.url.${String(e.extra!.reason)}` as Key)
    : null;

export function Teams() {
  const { t, dateTime } = useI18n();
  const { can, events, me } = useApp();
  const myEmail = (me?.identity?.email ?? "").toLowerCase();
  const [adding, setAdding] = useState(false);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [trouble, setTrouble] = useState<string | null>(null);
  const [mentionOk, setMentionOk] = useState(true);
  const list = useLoad<{ channels: TeamsChannel[]; broken: number }>(() => api("GET", "/api/teams/channels"), []);
  const [live, say] = useAnnounce();
  const [result, setResult] = useState<Record<string, TestResult>>({});
  const [edit, setEdit] = useState<string | null>(null);
  const [rotate, setRotate] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<TeamsChannel | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const workspaceWide = can("member.manage");
  const scopes = [
    ...(workspaceWide ? [{ value: "", label: t("teams.scope.workspace") }] : []),
    ...events.filter((e) => can("teams.manage", e.id)).map((e) => ({ value: e.id, label: e.name })),
  ];
  const evName = (id: string | null) =>
    id === null ? t("teams.scope.workspace") : (events.find((e) => e.id === id)?.name ?? id.slice(0, 8));

  const test = async (c: Pick<TeamsChannel, "id" | "name">) => {
    setBusy(`t${c.id}`);
    setErr(null);
    try {
      const r = await api<TestResult>("POST", `/api/teams/channels/${c.id}/test`, {});
      setResult((x) => ({ ...x, [c.id]: r }));
      setTrouble(null);
      setMentionOk(true);
      say(
        r.ok
          ? t("teams.test.ok", { name: c.name })
          : t("teams.test.failed", { name: c.name, why: t(reasonKey(r.reason)) }),
        r.ok ? "success" : "danger",
      );
      list.reload();
      // the waiting cards go out right after a successful test; reload once they had time to leave
      if (r.ok && r.channel.queued > 0) for (const ms of [1500, 4000]) setTimeout(() => list.reload(), ms);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const remove = async (c: TeamsChannel) => {
    setBusy(`d${c.id}`);
    setErr(null);
    try {
      await api("DELETE", `/api/teams/channels/${c.id}`);
      say(t("teams.deleted", { name: c.name }), "success");
      setConfirm(null);
      list.reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const confirm2 = async (c: TeamsChannel, mention: boolean | undefined) => {
    setBusy(`v${c.id}`);
    setErr(null);
    try {
      await api("POST", `/api/teams/channels/${c.id}/confirm`, {
        visible: true,
        ...(mention !== undefined ? { mentionWorks: mention } : {}),
      });
      setResult((x) => {
        const { [c.id]: _, ...rest } = x;
        return rest;
      });
      say(t("teams.verify.done", { name: c.name }), "success");
      list.reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };
  const channels = list.data?.channels ?? [];
  const broken = list.data?.broken ?? 0;
  // after "Save and send test card" the new channel comes into view, highlighted
  const rows = useRef<Record<string, HTMLLIElement | null>>({});
  useEffect(() => {
    if (!highlight || !rows.current[highlight]) return;
    rows.current[highlight]!.scrollIntoView({ block: "center", behavior: "smooth" });
    const h = setTimeout(() => setHighlight(null), 4000);
    return () => clearTimeout(h);
  }, [highlight, channels.length]);
  const personal = (c: TeamsChannel) =>
    !c.flowOwner || !!c.flowOwnerIsMember || (!!myEmail && c.flowOwner.toLowerCase().includes(myEmail));
  return (
    <>
      {live}
      <PageHeader title={t("teams.title")} sub={t("teams.sub")} />
      {broken > 0 && (
        <div data-testid="teams-broken-banner">
          <Notice tone="warning">{t("teams.brokenBanner", { n: broken })}</Notice>
        </div>
      )}
      <ErrorNotice error={err || list.error} onRetry={list.error ? list.reload : undefined} />
      <Card title={t("teams.list")}>
        {list.loading && !list.data ? (
          <Loading />
        ) : !channels.length ? (
          <Empty>{t("teams.empty")}</Empty>
        ) : (
          <ul className="plain stack" data-testid="teams-channels">
            {channels.map((c) => {
              const r = result[c.id];
              return (
                <li
                  key={c.id}
                  ref={(el) => void (rows.current[c.id] = el)}
                  className="stack tight"
                  style={
                    highlight === c.id
                      ? {
                          outline: "var(--lc-border-width-focus) solid var(--lc-color-focus)",
                          outlineOffset: "var(--lc-space-2)",
                        }
                      : undefined
                  }
                  data-testid={`teams-channel-${c.name}`}
                  data-status={c.status}
                  data-confirmed={c.confirmedAt ? "yes" : "no"}
                >
                  <div className="row">
                    <strong>{c.name}</strong>
                    {/* "Delivered to Microsoft" (the flow said 2xx) is not "visible in Teams" until an admin confirms it */}
                    <Pill
                      tone={c.status === "broken" ? "danger" : c.confirmedAt ? "success" : "info"}
                      icon={c.status === "broken" ? "warn" : c.confirmedAt ? "check" : "arrow"}
                    >
                      {t(
                        c.status === "broken"
                          ? "teams.status.broken"
                          : c.confirmedAt
                            ? "teams.status.confirmed"
                            : "teams.status.working",
                      )}
                    </Pill>
                    <span className="hint">{t("teams.scopeOf", { scope: evName(c.eventId), tail: c.urlTail })}</span>
                  </div>
                  {c.status === "working" && !c.confirmedAt && <p className="hint">{t("teams.status.workingHint")}</p>}
                  <p className="muted" data-testid={`teams-owner-${c.name}`}>
                    {c.flowOwner ? t("teams.owner", { owner: c.flowOwner }) : t("teams.owner.unknown")}
                  </p>
                  {c.flowOwnerLeft && (
                    <div data-testid={`teams-owner-left-${c.name}`}>
                      <Notice tone="warning">{t("teams.owner.left", { owner: c.flowOwner ?? "" })}</Notice>
                    </div>
                  )}
                  {c.status === "broken" && (
                    <div data-testid={`teams-why-${c.name}`}>
                      <Notice tone="danger">
                        {t(reasonKey(c.brokenCode))} {t(fixKey(c.brokenCode))}
                      </Notice>
                    </div>
                  )}
                  <p className="muted">
                    {c.lastSuccessAt ? t("teams.lastPost", { at: dateTime(c.lastSuccessAt) }) : t("teams.noPostYet")}
                    {" · "}
                    {t("teams.cardsFor", { list: c.cardTypes.map((x) => t(`teams.type.${x}` as Key)).join(", ") })}
                    {c.cardTypes.includes("digest") ? ` · ${t("teams.digestAt", { time: c.digestTime })}` : ""}
                    {c.queued > 0 ? ` · ${t("teams.queued", { n: c.queued })}` : ""}
                  </p>
                  {c.dropped > 0 && (
                    <p className="hint" data-testid={`teams-dropped-${c.name}`}>
                      {t("teams.dropped", { n: c.dropped })}
                    </p>
                  )}
                  {r && (
                    <p className={r.ok ? "" : "error-text"} data-testid={`teams-test-result-${c.name}`} role="status">
                      {r.ok
                        ? t("teams.test.ok", { name: c.name })
                        : t("teams.test.failed", { name: c.name, why: t(reasonKey(r.reason)) })}
                    </p>
                  )}
                  {r?.ok && c.status === "working" && !c.confirmedAt && (
                    <div className="stack tight" data-testid={`teams-verify-${c.name}`}>
                      <strong>{t("teams.verify.ask")}</strong>
                      {r.mention && (
                        <Check
                          label={t("teams.verify.mention")}
                          checked={mentionOk}
                          onChange={(e) => setMentionOk(e.target.checked)}
                          data-testid={`teams-verify-mention-${c.name}`}
                        />
                      )}
                      <div className="row">
                        <Button
                          variant="primary"
                          icon="check"
                          busy={busy === `v${c.id}`}
                          onClick={() => confirm2(c, r.mention ? mentionOk : undefined)}
                          data-testid={`teams-verify-yes-${c.name}`}
                        >
                          {t("teams.verify.yes")}
                        </Button>
                        <Button
                          variant="ghost"
                          onClick={() => setTrouble(trouble === c.id ? null : c.id)}
                          aria-expanded={trouble === c.id}
                          data-testid={`teams-verify-no-${c.name}`}
                        >
                          {t("teams.verify.no")}
                        </Button>
                      </div>
                      {trouble === c.id && <Notice tone="info">{t("teams.verify.trouble")}</Notice>}
                      {personal(c) && <p className="hint">{t("teams.owner.personal")}</p>}
                    </div>
                  )}
                  <div className="row">
                    {c.status === "broken" && gone(c.brokenCode) ? (
                      <Button
                        variant="primary"
                        onClick={() => setRotate(c.id)}
                        aria-expanded={rotate === c.id}
                        data-testid={`teams-rotate-primary-${c.name}`}
                      >
                        {t("teams.rotate")}
                      </Button>
                    ) : null}
                    <Button
                      variant={c.status === "broken" && !gone(c.brokenCode) ? "primary" : "secondary"}
                      icon="sync"
                      busy={busy === `t${c.id}`}
                      onClick={() => test(c)}
                      data-testid={`teams-test-${c.name}`}
                      aria-label={`${t("teams.test")} ${c.name}`}
                    >
                      {t("teams.test")}
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => setEdit(edit === c.id ? null : c.id)}
                      aria-expanded={edit === c.id}
                      aria-label={`${t("teams.edit")} ${c.name}`}
                      data-testid={`teams-edit-${c.name}`}
                    >
                      {t("teams.edit")}
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => setRotate(rotate === c.id ? null : c.id)}
                      aria-expanded={rotate === c.id}
                      aria-label={`${t("teams.rotate")} ${c.name}`}
                      data-testid={`teams-rotate-${c.name}`}
                    >
                      {t("teams.rotate")}
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => setConfirm(c)}
                      aria-label={`${t("teams.delete")} ${c.name}`}
                      data-testid={`teams-delete-${c.name}`}
                    >
                      {t("teams.delete")}
                    </Button>
                  </div>
                  {edit === c.id && (
                    <EditChannel
                      c={c}
                      onDone={() => (setEdit(null), list.reload(), say(t("teams.saved"), "success"))}
                    />
                  )}
                  {rotate === c.id && <RotateUrl c={c} onDone={async () => (setRotate(null), await test(c))} />}
                  {confirm?.id === c.id && (
                    <Notice tone="warning">
                      <div
                        className="stack"
                        role="alertdialog"
                        aria-labelledby={`del-${c.id}`}
                        data-testid="teams-delete-confirm"
                      >
                        <strong id={`del-${c.id}`}>{t("teams.deleteTitle", { name: c.name })}</strong>
                        <p>{t("teams.deleteBody")}</p>
                        <div className="row">
                          <Button variant="danger" busy={busy === `d${c.id}`} onClick={() => remove(c)}>
                            {t("teams.deleteConfirm")}
                          </Button>
                          <Button variant="ghost" onClick={() => setConfirm(null)}>
                            {t("teams.cancel")}
                          </Button>
                        </div>
                      </div>
                    </Notice>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      {/* once a channel exists, guide and add form fold away behind "Add another channel" */}
      {channels.length > 0 && !adding ? (
        scopes.length > 0 && (
          <div className="row">
            <Button variant="secondary" icon="plus" onClick={() => setAdding(true)} data-testid="teams-add-another">
              {t("teams.addAnother")}
            </Button>
          </div>
        )
      ) : (
        <>
          <Guide />
          {scopes.length > 0 && (
            <AddChannel
              scopes={scopes}
              onAdded={async (c) => (setAdding(false), setHighlight(c.id), list.reload(), await test(c))}
            />
          )}
        </>
      )}
    </>
  );
}

function CardTypeChecks({
  value,
  onChange,
  prefix,
}: {
  value: CardType[];
  onChange: (v: CardType[]) => void;
  prefix: string;
}) {
  const { t } = useI18n();
  return (
    <fieldset className="stack tight">
      <legend>{t("teams.cardTypes")}</legend>
      {CARD_TYPES.map((x) => (
        <Check
          key={x}
          label={t(`teams.type.${x}` as Key)}
          checked={value.includes(x)}
          data-testid={`${prefix}-type-${x}`}
          onChange={(e) => onChange(e.target.checked ? [...value, x] : value.filter((v) => v !== x))}
        />
      ))}
    </fieldset>
  );
}

function AddChannel({
  scopes,
  onAdded,
}: {
  scopes: { value: string; label: string }[];
  onAdded: (c: TeamsChannel) => Promise<void>;
}) {
  const { t, lang } = useI18n();
  const [name, setName] = useState("");
  const [scope, setScope] = useState(scopes[0]!.value);
  const [url, setUrl] = useState("");
  const [types, setTypes] = useState<CardType[]>([...CARD_TYPES]);
  const [language, setLanguage] = useState<"de" | "en">(lang === "de" ? "de" : "en");
  const [digestTime, setDigestTime] = useState("18:00");
  const [owner, setOwner] = useState("");
  const [hide, setHide] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const c = await api<TeamsChannel>("POST", "/api/teams/channels", {
        name,
        eventId: scope || null,
        url,
        cardTypes: types,
        language,
        digestTime,
        flowOwner: owner.trim() || null,
        hideCapturedBy: hide,
      });
      setName("");
      setUrl("");
      await onAdded(c);
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  const uErr = urlError(t, err);
  return (
    <Card title={t("teams.add")}>
      <form className="stack" onSubmit={submit} data-testid="teams-add">
        {!uErr && <ErrorNotice error={err} />}
        <TextInput
          label={t("teams.name")}
          hint={t("teams.nameHint")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          maxLength={80}
          data-testid="teams-name"
        />
        <Select
          label={t("teams.scope")}
          value={scope}
          onChange={(e) => setScope(e.target.value)}
          options={scopes}
          data-testid="teams-scope"
        />
        <TextInput
          label={t("teams.url")}
          hint={t("teams.urlHint")}
          error={uErr}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          required
          autoComplete="off"
          spellCheck={false}
          data-testid="teams-url"
        />
        <TextInput
          label={t("teams.owner.label")}
          hint={t("teams.owner.hint")}
          value={owner}
          onChange={(e) => setOwner(e.target.value)}
          maxLength={200}
          autoComplete="off"
          data-testid="teams-owner"
        />
        <CardTypeChecks value={types} onChange={setTypes} prefix="teams-add" />
        <Check
          label={t("teams.hideCapturedBy")}
          checked={hide}
          onChange={(e) => setHide(e.target.checked)}
          data-testid="teams-add-hide"
        />
        <p className="hint">{t("teams.hideCapturedByHint")}</p>
        <Select
          label={t("teams.language")}
          value={language}
          onChange={(e) => setLanguage(e.target.value as "de" | "en")}
          options={[
            { value: "de", label: "Deutsch" },
            { value: "en", label: "English" },
          ]}
        />
        {types.includes("digest") && (
          <TextInput
            type="time"
            label={t("teams.digestTime")}
            hint={t("teams.digestTimeHint")}
            value={digestTime}
            onChange={(e) => setDigestTime(e.target.value)}
            required
          />
        )}
        <div className="row">
          <Button
            variant="primary"
            type="submit"
            busy={busy}
            disabled={!name.trim() || !url.trim() || !types.length}
            data-testid="teams-save"
          >
            {t("teams.saveAndTest")}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function EditChannel({ c, onDone }: { c: TeamsChannel; onDone: () => void }) {
  const { t } = useI18n();
  const [types, setTypes] = useState<CardType[]>(c.cardTypes);
  const [language, setLanguage] = useState(c.language);
  const [digestTime, setDigestTime] = useState(c.digestTime);
  const [mentions, setMentions] = useState(c.mentions);
  const [owner, setOwner] = useState(c.flowOwner ?? "");
  const [hide, setHide] = useState(c.hideCapturedBy);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api("PATCH", `/api/teams/channels/${c.id}`, {
        cardTypes: types,
        language,
        digestTime,
        mentions,
        flowOwner: owner.trim() || null,
        hideCapturedBy: hide,
        version: c.version,
      });
      onDone();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="stack" onSubmit={save} data-testid="teams-edit-form">
      <ErrorNotice error={err} />
      <CardTypeChecks value={types} onChange={setTypes} prefix="teams-edit" />
      <Select
        label={t("teams.language")}
        value={language}
        onChange={(e) => setLanguage(e.target.value as "de" | "en")}
        options={[
          { value: "de", label: "Deutsch" },
          { value: "en", label: "English" },
        ]}
      />
      <TextInput
        type="time"
        label={t("teams.digestTime")}
        hint={t("teams.digestTimeHint")}
        value={digestTime}
        onChange={(e) => setDigestTime(e.target.value)}
      />
      <Check label={t("teams.mentions")} checked={mentions} onChange={(e) => setMentions(e.target.checked)} />
      <Check
        label={t("teams.hideCapturedBy")}
        checked={hide}
        onChange={(e) => setHide(e.target.checked)}
        data-testid="teams-edit-hide"
      />
      <TextInput
        label={t("teams.owner.label")}
        hint={t("teams.owner.hint")}
        value={owner}
        onChange={(e) => setOwner(e.target.value)}
        maxLength={200}
        autoComplete="off"
        data-testid="teams-edit-owner"
      />
      <div className="row">
        <Button variant="secondary" type="submit" busy={busy} disabled={!types.length} data-testid="teams-edit-save">
          {t("teams.save")}
        </Button>
      </div>
    </form>
  );
}

function RotateUrl({ c, onDone }: { c: TeamsChannel; onDone: () => Promise<void> }) {
  const { t } = useI18n();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api("PUT", `/api/teams/channels/${c.id}/url`, { url });
      await onDone();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  const uErr = urlError(t, err);
  return (
    <form className="stack" onSubmit={save} data-testid="teams-rotate-form">
      {!uErr && <ErrorNotice error={err} />}
      <TextInput
        label={t("teams.newUrl")}
        hint={t("teams.rotateHint", { tail: c.urlTail })}
        error={uErr}
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        required
        autoComplete="off"
        spellCheck={false}
        data-testid="teams-rotate-url"
      />
      <div className="row">
        <Button variant="secondary" type="submit" busy={busy} disabled={!url.trim()} data-testid="teams-rotate-save">
          {t("teams.rotateSave")}
        </Button>
      </div>
    </form>
  );
}

// @relation(US-261-AC1, scope=range_start)
/** The setup guide (UX "setup in <= 5 minutes"): the Workflows steps and the account warning. */
function Guide() {
  const { t } = useI18n();
  return (
    <Card title={t("teams.guide")}>
      <div className="stack" data-testid="teams-guide">
        <div data-testid="teams-guide-account">
          <Notice tone="warning">{t("teams.guide.account")}</Notice>
        </div>
        {/* step 0 makes the account warning doable; step 6 is the co-owner alternative */}
        <ol className="stack tight" start={0}>
          {(["0", "1", "2", "3", "4", "5"] as const).map((n) => (
            <li key={n} data-testid={`teams-guide-step${n}`}>
              {t(`teams.guide.step${n}` as Key)}
            </li>
          ))}
        </ol>
        <p data-testid="teams-guide-coowner">{t("teams.guide.step6")}</p>
        <p className="hint">{t("teams.guide.private")}</p>
        <p className="hint">{t("teams.guide.note")}</p>
      </div>
    </Card>
  );
}
// @relation(US-261-AC1, scope=range_end)

// @relation(US-248-AC4, scope=range_start)
// ----------------------------------------------------------------: Teams addresses
export interface TeamsAddress {
  userId: string;
  mode: "default" | "custom" | "off";
  teamsAddress: string | null;
  signInEmail: string | null;
}
// @relation(US-248-AC4, scope=range_end)

/** The address as one short line: "jonas@x.de (sign-in e-mail)" / "none". */
export function TeamsAddressText({ a }: { a: TeamsAddress | undefined }) {
  const { t } = useI18n();
  if (!a) return <>–</>;
  if (a.mode === "off" || !a.teamsAddress) return <span className="muted">{t("teams.addr.none")}</span>;
  return (
    <>
      {a.teamsAddress}
      {/* the default is the sign-in e-mail; nobody checked that Teams knows it */}
      {a.mode === "default" ? <span className="sub">{t("teams.addr.notChecked")}</span> : null}
    </>
  );
}

/** Set / correct an address: admin on the team page (userId) or the member on the profile (me). */
const ADDRESS_RE = /^[^\s@<>"(),;:\\]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const addressError = (t: ReturnType<typeof useI18n>["t"], e: unknown): string | null =>
  e instanceof ApiError && e.code === "teams_address_needs_admin"
    ? t("teams.addr.needsAdmin")
    : e instanceof ApiError && e.code === "teams_address_taken"
      ? t("teams.addr.taken")
      : null;

export function TeamsAddressForm({
  current,
  path,
  name,
  onSaved,
  onCancel,
  autoFocus,
}: {
  current: TeamsAddress | null;
  path: string;
  name?: string;
  onSaved: (a: TeamsAddress) => void;
  onCancel?: () => void;
  autoFocus?: boolean;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<TeamsAddress["mode"]>(current?.mode ?? "default");
  const [value, setValue] = useState(current?.mode === "custom" ? (current.teamsAddress ?? "") : "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [invalid, setInvalid] = useState(false);
  const select = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (autoFocus) select.current?.querySelector("select")?.focus();
  }, [autoFocus]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    // the app's own sentence, not the browser's tooltip
    if (mode === "custom" && !ADDRESS_RE.test(value.trim())) return setInvalid(true);
    setInvalid(false);
    setBusy(true);
    setErr(null);
    try {
      const a = await api<TeamsAddress>("PUT", path, {
        teamsAddress: mode === "custom" ? value.trim() : mode === "off" ? false : null,
      });
      onSaved(a);
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="stack" onSubmit={save} noValidate data-testid="teams-address-form">
      {!addressError(t, err) && <ErrorNotice error={err} />}
      <div ref={select}>
        <Select
          label={name ? t("teams.addr.labelOf", { name }) : t("teams.addr.label")}
          value={mode}
          onChange={(e) => setMode(e.target.value as TeamsAddress["mode"])}
          options={[
            { value: "default", label: t("teams.addr.modeDefault", { email: current?.signInEmail ?? "" }) },
            { value: "custom", label: t("teams.addr.modeCustom") },
            { value: "off", label: t("teams.addr.modeOff") },
          ]}
          data-testid="teams-address-mode"
        />
      </div>
      {mode === "custom" && (
        <TextInput
          type="email"
          label={t("teams.addr.input")}
          hint={t("teams.addr.hint")}
          error={invalid ? t("teams.addr.invalid") : addressError(t, err)}
          value={value}
          onChange={(e) => (setValue(e.target.value), setInvalid(false))}
          required
          autoComplete="off"
          data-testid="teams-address-input"
        />
      )}
      {mode !== "custom" && addressError(t, err) && <p className="error-text">{addressError(t, err)}</p>}
      <div className="row">
        <Button
          variant="secondary"
          type="submit"
          busy={busy}
          disabled={mode === "custom" && !value.trim()}
          data-testid="teams-address-save"
        >
          {t("teams.addr.save")}
        </Button>
        {onCancel && (
          <Button variant="ghost" onClick={onCancel} data-testid="teams-address-cancel">
            {t("teams.addr.close")}
          </Button>
        )}
      </div>
    </form>
  );
}

/** Profile: the member's own Teams address. */
export function OwnTeamsAddress() {
  const { t } = useI18n();
  const me = useLoad<TeamsAddress>(() => api("GET", "/api/teams/address/me"), []);
  const [live, say] = useAnnounce();
  return (
    <Card title={t("teams.addr.own")}>
      {live}
      <p className="muted">{t("teams.addr.ownSub")}</p>
      <ErrorNotice error={me.error} onRetry={me.reload} />
      {me.loading && !me.data ? (
        <Loading />
      ) : me.data ? (
        <div className="stack">
          <p data-testid="teams-address-current">
            <TeamsAddressText a={me.data} />
          </p>
          <TeamsAddressForm
            key={`${me.data.mode}:${me.data.teamsAddress}`}
            current={me.data}
            path="/api/teams/address/me"
            onSaved={(a) => (me.setData(a), say(t("teams.addr.saved"), "success"))}
          />
        </div>
      ) : null}
    </Card>
  );
}

/** (team page, admins): defaults of one sign-in domain -> the same name in the Teams (UPN) domain. */
export function ReplaceTeamsDomain({ domains, onDone }: { domains: string[]; onDone: () => void }) {
  const { t } = useI18n();
  const [from, setFrom] = useState(domains[0] ?? "");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [live, say] = useAnnounce();
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ changed: number }>("POST", "/api/teams/addresses/replace-domain", { from, to: to.trim() });
      say(t("teams.dom.done", { n: r.changed }), "success");
      setTo("");
      onDone();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  if (!domains.length) return null;
  return (
    <details className="stack tight" data-testid="teams-domain">
      {live}
      <summary>{t("teams.dom.title")}</summary>
      <p className="hint">{t("teams.dom.sub")}</p>
      <form className="row" onSubmit={save}>
        <ErrorNotice error={err} />
        <Select
          label={t("teams.dom.from")}
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          options={domains.map((d) => ({ value: d, label: d }))}
          data-testid="teams-domain-from"
        />
        <TextInput
          label={t("teams.dom.to")}
          value={to}
          onChange={(e) => setTo(e.target.value)}
          placeholder="kessler.onmicrosoft.com"
          autoComplete="off"
          data-testid="teams-domain-to"
        />
        <Button
          variant="secondary"
          type="submit"
          busy={busy}
          disabled={!from || !to.trim()}
          data-testid="teams-domain-apply"
        >
          {t("teams.dom.apply")}
        </Button>
      </form>
    </details>
  );
}
