// @relation(US-344-AC2, scope=file)
// Owners (light routing): the "Needs owner" queue with one-click assignment and the routing
// rules of the selected event as sentences ("PLZ 30000–31999 → M. Schulz"), in their fixed order: key account →
// postcode → country; rules for every event follow; nobody matched → needs owner. Rules are saved as one set
// (PUT /api/routing-rules) and conversations are routed again; a manual assignment is never re-routed.
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Link } from "../router.tsx";
import { useApp } from "../state.tsx";
import {
  Button,
  Card,
  Check,
  Empty,
  ErrorNotice,
  Loading,
  MemberAvatar,
  PageHeader,
  Select,
  TextInput,
  useAnnounce,
  useLoad,
} from "../ui.tsx";
import { countsChanged, memberName, RatingLetter } from "./office.tsx";

interface Member {
  userId: string;
  email: string;
  displayName?: string | null;
  role: string;
  eventScopes: string[] | null;
  /** signed photo URL + sha, or null (initials) */
  photo?: { url: string; sha: string } | null;
}
/** the picked owner's avatar beside a native select (an <option> cannot show a picture) */
function PickedAvatar({ owners, userId }: { owners: Member[]; userId: string }) {
  const m = owners.find((x) => x.userId === userId);
  return m ? <MemberAvatar name={memberName(m)} photo={m.photo} size="md" testId={`owner-avatar-${m.userId}`} /> : null;
}
type Rule =
  | { kind: "key_account"; names: string[]; domains: string[]; ownerUserId: string }
  | { kind: "postcode"; country: string | null; from: string; to: string; ownerUserId: string }
  | { kind: "country"; countries: string[]; ownerUserId: string };
const ORDER = { key_account: 0, postcode: 1, country: 2 } as const;
const OWNER_ROLES = ["owner", "admin", "event_manager", "booth_staff", "expert"];
const BOOTH = ["booth_staff", "expert"];
const PAGE_SIZE = 25;
// position on the event's scale (0 = best), unrated / switched off last
const rank = (l: { index: number } | null | undefined) => l?.index ?? 99;

export function Owners() {
  const { t } = useI18n();
  const { eventId, events } = useApp();
  const members = useLoad<Member[]>(() => api("GET", "/api/members"), []);
  const queue = useLoad<any[]>(
    () => (eventId ? api("GET", `/api/routing/needs-owner?event=${eventId}`) : Promise.resolve([])),
    [eventId],
  );
  const [live, say] = useAnnounce();
  const ev = events.find((e) => e.id === eventId);
  // sales roles first, booth roles last (they rarely own the follow-up)
  const eligible = (members.data ?? [])
    .filter(
      (m) =>
        OWNER_ROLES.includes(m.role) &&
        (m.eventScopes === null ||
          !eventId ||
          m.eventScopes.includes(eventId) ||
          m.role === "owner" ||
          m.role === "admin"),
    )
    .sort(
      (a, b) =>
        Number(BOOTH.includes(a.role)) - Number(BOOTH.includes(b.role)) || memberName(a).localeCompare(memberName(b)),
    );
  // the hot leads first (top level of the event's scale first, unrated last), newest first within a level; 25 at a time
  const rows = [...(queue.data ?? [])].sort(
    (a, b) => rank(a.ratingLevel) - rank(b.ratingLevel) || String(b.capturedAt).localeCompare(String(a.capturedAt)),
  );
  const [shown, setShown] = useState(PAGE_SIZE);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [bulkOwner, setBulkOwner] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const assignSelected = async () => {
    setBusy(true);
    setErr(null);
    try {
      for (const id of picked) await api("POST", `/api/leads/${id}/owner`, { ownerUserId: bulkOwner });
      say(t("own.assignedN", { n: picked.size, owner: label(bulkOwner) }), "success");
      setPicked(new Set());
      queue.reload();
      countsChanged();
    } catch (e) {
      setErr(e);
      queue.reload();
    } finally {
      setBusy(false);
    }
  };
  const label = (userId: string) => {
    const m = members.data?.find((x) => x.userId === userId);
    return m ? memberName(m) : "?";
  };
  return (
    <>
      {live}
      <PageHeader title={t("own.title")} sub={t("own.sub")} />
      {!eventId || !ev ? (
        <Empty>{t("own.pickEvent")}</Empty>
      ) : (
        <div className="split">
          <Card title={t("own.queue")}>
            <ErrorNotice error={queue.error || members.error} onRetry={queue.reload} />
            {queue.loading && !queue.data ? (
              <Loading />
            ) : !queue.data?.length ? (
              <Empty icon="check">{t("own.queueEmpty")}</Empty>
            ) : (
              <>
                <p className="hint">{t("own.queueCount", { n: rows.length })}</p>
                <div className="row owner-bulk">
                  <div className="owner-pick">
                    <Select
                      label={t("own.assignSelected", { n: picked.size })}
                      value={bulkOwner}
                      onChange={(e) => setBulkOwner(e.target.value)}
                      options={[
                        { value: "", label: t("own.pick") },
                        ...eligible.map((m) => ({ value: m.userId, label: memberName(m) })),
                      ]}
                    />
                    <PickedAvatar owners={eligible} userId={bulkOwner} />
                  </div>
                  <Button
                    variant="primary"
                    busy={busy}
                    disabled={!bulkOwner || picked.size === 0}
                    onClick={assignSelected}
                  >
                    {t("own.assign")}
                  </Button>
                </div>
                <ErrorNotice error={err} />
                <ul className="plain owner-queue" data-testid="needs-owner">
                  {rows.slice(0, shown).map((r) => (
                    <QueueRow
                      key={r.id}
                      r={r}
                      owners={eligible}
                      label={label}
                      picked={picked.has(r.id)}
                      onPick={(on) =>
                        setPicked((x) => {
                          const n = new Set(x);
                          if (on) n.add(r.id);
                          else n.delete(r.id);
                          return n;
                        })
                      }
                      onDone={(name, owner) => (
                        say(t("own.assigned", { name, owner }), "success"),
                        queue.reload(),
                        countsChanged()
                      )}
                    />
                  ))}
                </ul>
                {rows.length > shown && (
                  <Button variant="ghost" onClick={() => setShown((n) => n + PAGE_SIZE)}>
                    {t("own.showMore", { n: Math.min(PAGE_SIZE, rows.length - shown) })}
                  </Button>
                )}
              </>
            )}
          </Card>
          <RuleEditor
            eventId={eventId}
            owners={eligible}
            label={label}
            onSaved={(n) => (say(t("own.saved", { n }), "success"), queue.reload())}
          />
        </div>
      )}
    </>
  );
}

function QueueRow({
  r,
  owners,
  label,
  picked,
  onPick,
  onDone,
}: {
  r: any;
  owners: Member[];
  label: (id: string) => string;
  picked: boolean;
  onPick: (on: boolean) => void;
  onDone: (name: string, owner: string) => void;
}) {
  const { t } = useI18n();
  // nobody is pre-picked; the button waits for a choice
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const name = r.name || r.company || r.id.slice(0, 8);
  const assign = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api("POST", `/api/leads/${r.id}/owner`, { ownerUserId: pick });
      onDone(name, label(pick));
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="owner-row" data-rating={r.rating ?? ""}>
      <div className="row">
        <input
          type="checkbox"
          checked={picked}
          aria-label={t("own.select", { name })}
          onChange={(e) => onPick(e.target.checked)}
        />
        <RatingLetter level={r.ratingLevel} /> <Link to={`/leads/${r.id}`}>{name}</Link>
        <span className="sub">
          {[r.company, [r.zip, r.country].filter(Boolean).join(" ") || t("own.noPlace")].filter(Boolean).join(" · ")}
        </span>
      </div>
      <div className="row">
        <div className="owner-pick">
          <Select
            label={t("own.assignTo", { name })}
            value={pick}
            onChange={(e) => setPick(e.target.value)}
            options={[
              { value: "", label: t("own.pick") },
              ...owners.map((m) => ({ value: m.userId, label: memberName(m) })),
            ]}
          />
          <PickedAvatar owners={owners} userId={pick} />
        </div>
        <Button variant="primary" busy={busy} disabled={!pick} onClick={assign}>
          {t("own.assign")}
        </Button>
      </div>
      <ErrorNotice error={err} />
    </li>
  );
}

const splitList = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

function sentence(t: ReturnType<typeof useI18n>["t"], r: Rule, owner: string) {
  if (r.kind === "key_account") {
    const what = [...r.names, ...r.domains];
    return t("own.s.key_account", {
      what: what.slice(0, 5).join(", ") + (what.length > 5 ? ` ${t("own.more", { n: what.length - 5 })}` : ""),
      owner,
    });
  }
  if (r.kind === "postcode")
    return r.country
      ? t("own.s.postcodeIn", { country: r.country, from: r.from, to: r.to, owner })
      : t("own.s.postcode", { from: r.from, to: r.to, owner });
  return t("own.s.country", { what: r.countries.join(", "), owner });
}

function fromApi(x: any): Rule {
  if (x.kind === "key_account")
    return {
      kind: "key_account",
      names: x.match?.names ?? [],
      domains: x.match?.domains ?? [],
      ownerUserId: x.ownerUserId,
    };
  if (x.kind === "postcode")
    return {
      kind: "postcode",
      country: x.match?.country ?? null,
      from: x.match?.from ?? "",
      to: x.match?.to ?? "",
      ownerUserId: x.ownerUserId,
    };
  return { kind: "country", countries: x.match?.countries ?? [], ownerUserId: x.ownerUserId };
}

function RuleEditor({
  eventId,
  owners,
  label,
  onSaved,
}: {
  eventId: string;
  owners: Member[];
  label: (id: string) => string;
  onSaved: (rerouted: number) => void;
}) {
  const { t } = useI18n();
  const d = useLoad<any[]>(() => api("GET", `/api/routing-rules?event=${eventId}`), [eventId]);
  // @relation(US-344, scope=range_start)
  // Per event, "Capturer owns unmatched leads" (default off)
  const st = useLoad<{ capturerOwnsUnmatched: boolean }>(
    () => api("GET", `/api/routing/settings?event=${eventId}`),
    [eventId],
  );
  // @relation(US-344, scope=range_end)
  const [capturer, setCapturer] = useState<boolean | null>(null);
  useEffect(() => {
    if (st.data) setCapturer(st.data.capturerOwnsUnmatched);
  }, [st.data]);
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [dirty, setDirty] = useState(false);
  const [kind, setKind] = useState<Rule["kind"]>("postcode");
  const [names, setNames] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [country, setCountry] = useState("");
  const [owner, setOwner] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => {
    if (d.data) {
      setRules(d.data.filter((x) => !x.inherited).map(fromApi));
      setDirty(false);
    }
  }, [d.data]);
  useEffect(() => {
    if (!owner && owners[0]) setOwner(owners[0].userId);
  }, [owners.length]);
  const inherited = (d.data ?? []).filter((x) => x.inherited);
  const draft: Rule | null = !owner
    ? null
    : kind === "key_account"
      ? splitList(names).length
        ? {
            kind,
            names: splitList(names).filter((x) => !x.includes(".") || x.includes(" ")),
            domains: splitList(names).filter((x) => x.includes(".") && !x.includes(" ")),
            ownerUserId: owner,
          }
        : null
      : kind === "postcode"
        ? from && to
          ? { kind, country: country.trim() || null, from: from.trim(), to: to.trim(), ownerUserId: owner }
          : null
        : splitList(country).length
          ? { kind, countries: splitList(country), ownerUserId: owner }
          : null;
  const add = () => {
    if (!draft || !rules) return;
    setRules([...rules, draft].sort((a, b) => ORDER[a.kind] - ORDER[b.kind]));
    setDirty(true);
    setNames("");
    setFrom("");
    setTo("");
    setCountry("");
  };
  const save = async () => {
    if (!rules) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ rerouted: number }>("PUT", "/api/routing-rules", {
        eventId,
        rules,
        ...(capturer === null ? {} : { capturerOwnsUnmatched: capturer }),
      });
      setDirty(false);
      d.reload();
      st.reload();
      onSaved(r.rerouted);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={t("own.rules")}>
      {d.loading && !d.data ? (
        <Loading />
      ) : (
        <div className="stack">
          <ErrorNotice error={d.error || err} onRetry={d.error ? d.reload : undefined} />
          {rules && rules.length === 0 && inherited.length === 0 && <p className="muted">{t("own.rulesEmpty")}</p>}
          <ol className="rule-list" data-testid="rule-sentences">
            {(rules ?? []).map((r, i) => {
              const s = sentence(t, r, label(r.ownerUserId));
              return (
                <li key={i} className="rule-line">
                  <span>{s}</span>
                  <Button
                    variant="ghost"
                    icon="x"
                    aria-label={t("own.remove", { s })}
                    onClick={() => (setRules(rules!.filter((_, j) => j !== i)), setDirty(true))}
                  >
                    <span className="sr-only">{t("own.remove", { s })}</span>
                  </Button>
                </li>
              );
            })}
            {inherited.map((x) => (
              <li key={x.id} className="rule-line rule-inherited">
                <span>{sentence(t, fromApi(x), label(x.ownerUserId))}</span>
                <span className="muted">{t("own.inherited")}</span>
              </li>
            ))}
            <li className="rule-line rule-fallback" data-testid="rule-fallback">
              <span>{capturer ? t("own.fallback.capturer") : t("own.fallback")}</span>
            </li>
          </ol>
          <Check
            label={t("own.capturer")}
            checked={capturer === true}
            disabled={capturer === null}
            onChange={(e) => {
              setCapturer(e.target.checked);
              setDirty(true);
            }}
          />
          <fieldset className="fieldset rule-add">
            <legend>{t("own.add")}</legend>
            <Select
              label={t("own.kind")}
              value={kind}
              onChange={(e) => setKind(e.target.value as Rule["kind"])}
              options={(["key_account", "postcode", "country"] as const).map((k) => ({
                value: k,
                label: t(`own.kind.${k}` as Key),
              }))}
            />
            {kind === "key_account" && (
              <TextInput label={t("own.f.names")} value={names} onChange={(e) => setNames(e.target.value)} />
            )}
            {kind === "postcode" && (
              <div className="grid3">
                <TextInput
                  label={t("own.f.from")}
                  value={from}
                  inputMode="numeric"
                  onChange={(e) => setFrom(e.target.value)}
                />
                <TextInput
                  label={t("own.f.to")}
                  value={to}
                  inputMode="numeric"
                  onChange={(e) => setTo(e.target.value)}
                />
                <TextInput label={t("own.f.country")} value={country} onChange={(e) => setCountry(e.target.value)} />
              </div>
            )}
            {kind === "country" && (
              <TextInput label={t("own.f.countries")} value={country} onChange={(e) => setCountry(e.target.value)} />
            )}
            <div className="owner-pick">
              <Select
                label={t("own.f.owner")}
                value={owner}
                onChange={(e) => setOwner(e.target.value)}
                options={owners.map((m) => ({ value: m.userId, label: memberName(m) }))}
              />
              <PickedAvatar owners={owners} userId={owner} />
            </div>
            {draft && (
              <p className="rule-preview">{t("own.preview", { s: sentence(t, draft, label(draft.ownerUserId)) })}</p>
            )}
            <Button icon="plus" disabled={!draft} onClick={add}>
              {t("own.addRule")}
            </Button>
          </fieldset>
          <div className="row">
            <Button variant="primary" busy={busy} disabled={!dirty} onClick={save}>
              {t("own.save")}
            </Button>
            {dirty && <span className="hint">{t("own.unsaved")}</span>}
          </div>
        </div>
      )}
    </Card>
  );
}
