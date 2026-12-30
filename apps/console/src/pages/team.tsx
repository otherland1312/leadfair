// @relation(US-121, US-413, REQ-F-097, US-411, scope=file)
// Team: invite by e-mail (language per person), the join QR for the briefing, and the
// readiness table "who is ready?": invited / signed in / last sync / unsent per person. Operational only: no lead
// counts (XG-TR-6). Remove states what happens to the phone. Owners and admins also see the devices.
import { Fragment, useEffect, useState, type FormEvent } from "react";
import { MEMBER_ROLES } from "@leadfair/policy";
import { api } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { useApp } from "../state.tsx";
import {
  Button,
  Card,
  Check,
  ErrorNotice,
  Loading,
  MemberAvatar,
  Notice,
  PageHeader,
  Pill,
  Select,
  TextArea,
  useAnnounce,
  useLoad,
} from "../ui.tsx";
import { Devices } from "./devices.tsx";
import { HandoverPanel, type HandoverFrom } from "./handover.tsx";

const OWNER_ROLES = new Set(["owner", "admin", "event_manager", "booth_staff", "expert"]);
import { MemberPhotoPanel } from "./profile.tsx";
import { ReplaceTeamsDomain, TeamsAddressForm, TeamsAddressText, type TeamsAddress } from "./teams.tsx";

interface Ready {
  userId: string;
  email: string | null;
  name: string | null;
  role: string;
  eventScopes: string[] | null;
  accessUntil: string | null;
  joinedByQr: boolean;
  invitedAt: string | null;
  signedInAt: string | null;
  lastSync: string | null;
  pending: number;
  pendingReportedAt: string | null;
  pendingApproval: boolean;
  /** signed photo URL + sha, or null (initials) */
  photo: { url: string; sha: string } | null;
}

// @relation(US-121-AC1, scope=range_start)
/** "anna@x.de de" -> { email, language } (per-person language) */
export function parseInvitees(text: string): { email: string; language?: "de" | "en" }[] {
  const out: { email: string; language?: "de" | "en" }[] = [];
  for (const raw of text.split(/[\n,;]+/)) {
    const m = /^\s*<?([^\s<>]+@[^\s<>]+?)>?\s*(?:[(\s]\s*(de|en)\)?)?\s*$/i.exec(raw);
    if (m) out.push({ email: m[1]!.toLowerCase(), ...(m[2] ? { language: m[2].toLowerCase() as "de" | "en" } : {}) });
  }
  return out;
}
// @relation(US-121-AC1, scope=range_end)

export function Team() {
  const { t, dateTime, date } = useI18n();
  const { can, events, eventId, me } = useApp();
  const [ev, setEv] = useState(eventId ?? "");
  const list = useLoad<Ready[]>(() => api("GET", `/api/auth/readiness${ev ? `?event=${ev}` : ""}`), [ev]);
  const [live, say] = useAnnounce();
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Ready | null>(null);
  // @relation(US-417, scope=range_start)
  // Hand over all of a member's conversations (also of people who already left)
  const [handFrom, setHandFrom] = useState<HandoverFrom | null>(null);
  // @relation(US-417, scope=range_end)
  const handOverHere = ev ? can("event.update", ev) : can("event.update");
  const former = useLoad<{ userId: string; label: string | null; count: number }[]>(
    () => (handOverHere ? api("GET", `/api/handover/former-owners${ev ? `?event=${ev}` : ""}`) : Promise.resolve([])),
    [ev, handOverHere],
  );
  const [photoOf, setPhotoOf] = useState<string | null>(null);
  // the row whose "…" actions are open
  const [menuOf, setMenuOf] = useState<string | null>(null);
  useEffect(() => {
    if (menuOf)
      document.getElementById(`member-menu-${menuOf}`)?.querySelector("button")?.focus({ preventScroll: true });
  }, [menuOf]);
  // @relation(US-248-AC4, scope=range_start)
  // Each member's Teams address (default the sign-in e-mail); admins set or correct it
  const addresses = useLoad<TeamsAddress[]>(() => api("GET", "/api/teams/addresses"), []);
  // @relation(US-248-AC4, scope=range_end)
  const [teamsOf, setTeamsOf] = useState<string | null>(null);
  const manage = can("member.manage");
  const inviteHere = manage || (!!ev && can("event.update", ev));
  const myEmail = me?.identity?.email;
  const evName = (ids: string[] | null) =>
    ids === null
      ? t("team.allEvents")
      : ids.map((id) => events.find((e) => e.id === id)?.name ?? id.slice(0, 8)).join(", ");
  const who = (m: Ready) => m.name ?? m.email ?? m.userId.slice(0, 8);

  const remove = async (m: Ready) => {
    setBusy(m.userId);
    setErr(null);
    try {
      await api("DELETE", `/api/members/${m.userId}`);
      say(t("team.removed"));
      setConfirm(null);
      list.reload();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const approve = async (m: Ready) => {
    setBusy(`a${m.userId}`);
    setErr(null);
    try {
      await api("POST", `/api/auth/members/${m.userId}/approve`, {});
      say(t("team.approved"));
      list.reload();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };
  const resend = async (m: Ready) => {
    setBusy(`r${m.userId}`);
    setErr(null);
    try {
      await api("POST", `/api/auth/invites/${m.userId}/resend`, { eventId: ev || null });
      say(t("team.resent"));
      list.reload();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(null);
    }
  };

  // @relation(US-248-AC4, scope=range_start)
  return (
    <>
      {live}
      <PageHeader title={t("team.title")} />
      <ErrorNotice error={err || list.error} />
      <Select
        label={t("team.forEvent")}
        value={ev}
        onChange={(e) => setEv(e.target.value)}
        options={[{ value: "", label: t("team.allEvents") }, ...events.map((e) => ({ value: e.id, label: e.name }))]}
      />
      {inviteHere && <Invite eventId={ev || null} manage={manage} onDone={list.reload} />}
      {inviteHere && <JoinQr eventId={ev || null} />}
      <Card title={t("team.readyTitle")}>
        {list.loading && !list.data ? (
          <Loading />
        ) : (
          <div className="table-wrap">
            <table className="table" data-testid="readiness">
              <caption className="sr-only">{t("team.readyTitle")}</caption>
              <thead>
                <tr>
                  <th scope="col">{t("team.colPerson")}</th>
                  <th scope="col">{t("team.colInvited")}</th>
                  <th scope="col">{t("team.colSignedIn")}</th>
                  <th scope="col">{t("team.colLastSync")}</th>
                  <th scope="col">{t("team.colUnsent")}</th>
                  <th scope="col">
                    <span className="sr-only">{t("team.remove")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.data?.map((m) => (
                  <Fragment key={m.userId}>
                    <tr data-testid={`member-${m.email ?? m.name}`}>
                      <td>
                        <div className="person-cell">
                          <MemberAvatar name={who(m)} photo={m.photo} size="sm" testId={`member-avatar-${m.userId}`} />
                          <div>
                            {who(m)} {m.email === myEmail && <span className="sub">({t("team.you")})</span>}
                            <div className="sub">
                              {t(`role.${m.role}` as Key)} · {evName(m.eventScopes)}
                              {m.joinedByQr ? ` · ${t("team.viaQr")}` : ""}
                              {m.accessUntil ? ` · ${t("team.until", { date: date(m.accessUntil) })}` : ""}
                            </div>
                            {/* the Teams address as a sub-line (cut with an ellipsis), not a column */}
                            <div
                              className="sub sub-clip"
                              data-testid={`member-teams-${m.userId}`}
                              title={addresses.data?.find((a) => a.userId === m.userId)?.teamsAddress ?? undefined}
                            >
                              {t("teams.addr.col")}:{" "}
                              <TeamsAddressText a={addresses.data?.find((a) => a.userId === m.userId)} />
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        {m.invitedAt ? (
                          <Pill tone="neutral" icon="check">
                            {date(m.invitedAt)}
                          </Pill>
                        ) : m.joinedByQr ? (
                          t("team.viaQr")
                        ) : (
                          "–"
                        )}
                      </td>
                      <td>
                        {m.pendingApproval ? (
                          <Pill tone="warning">{t("team.pendingApproval")}</Pill>
                        ) : m.signedInAt ? (
                          <Pill tone="success" icon="check">
                            {t("team.yes")}
                          </Pill>
                        ) : (
                          <Pill tone="warning">{t("team.notYet")}</Pill>
                        )}
                      </td>
                      <td>{m.lastSync ? dateTime(m.lastSync) : t("team.never")}</td>
                      <td>
                        {m.pending > 0 ? (
                          <Pill tone="warning">{t("team.unsentN", { n: m.pending })}</Pill>
                        ) : m.pendingReportedAt ? (
                          t("team.allSentAt", { time: dateTime(m.pendingReportedAt) })
                        ) : (
                          "–"
                        )}
                      </td>
                      <td>
                        {/* "Approve" stays in view; the other row actions sit behind one "…" button
                          (a disclosure, not a floating menu: no clipping in the scrolling table, works at 390 px) */}
                        <div className="btn-wrap">
                          {inviteHere && m.pendingApproval && (
                            <Button
                              variant="primary"
                              busy={busy === `a${m.userId}`}
                              onClick={() => approve(m)}
                              aria-label={`${t("team.approve")} ${who(m)}`}
                            >
                              {t("team.approve")}
                            </Button>
                          )}
                          {(() => {
                            const mayPhoto =
                              manage && m.email !== myEmail && (m.role !== "owner" || can("member.manage_owner"));
                            const items = [
                              inviteHere && m.email && !m.joinedByQr && m.role !== "owner" && (
                                <Button
                                  key="resend"
                                  variant="ghost"
                                  busy={busy === `r${m.userId}`}
                                  onClick={() => (setMenuOf(null), resend(m))}
                                  aria-label={`${t("team.resend")} ${who(m)}`}
                                >
                                  {t("team.resend")}
                                </Button>
                              ),
                              handOverHere && (
                                <Button
                                  key="handover"
                                  variant="ghost"
                                  data-testid={`handover-open-${m.email ?? m.userId}`}
                                  onClick={() => (
                                    setMenuOf(null),
                                    setHandFrom({ userId: m.userId, name: who(m), photo: m.photo })
                                  )}
                                  aria-label={`${t("team.handover")} ${who(m)}`}
                                >
                                  {t("team.handover")}
                                </Button>
                              ),
                              can("member.teams_address") && (
                                <Button
                                  key="teams"
                                  variant="ghost"
                                  onClick={() => (setMenuOf(null), setTeamsOf(teamsOf === m.userId ? null : m.userId))}
                                  aria-expanded={teamsOf === m.userId}
                                  aria-label={`${t("teams.addr.button")} ${who(m)}`}
                                  data-testid={`member-teams-edit-${m.userId}`}
                                >
                                  {t("teams.addr.button")}
                                </Button>
                              ),
                              /* an admin sets (with the person's agreement), imports or removes a member's photo */
                              mayPhoto && (
                                <Button
                                  key="photo"
                                  variant="ghost"
                                  onClick={() => (setMenuOf(null), setPhotoOf(photoOf === m.userId ? null : m.userId))}
                                  aria-expanded={photoOf === m.userId}
                                  aria-label={`${t("photo.admin.button")} ${who(m)}`}
                                  data-testid={`member-photo-${m.userId}`}
                                >
                                  {t("photo.admin.button")}
                                </Button>
                              ),
                              mayPhoto && (
                                <Button
                                  key="remove"
                                  variant="ghost"
                                  onClick={() => (setMenuOf(null), setConfirm(m))}
                                  aria-label={`${t("team.remove")} ${who(m)}`}
                                >
                                  {t("team.remove")}
                                </Button>
                              ),
                            ].filter(Boolean);
                            if (!items.length) return null;
                            const open = menuOf === m.userId;
                            return (
                              <>
                                <Button
                                  variant="ghost"
                                  icon="more"
                                  className="compact"
                                  data-testid="member-menu"
                                  aria-expanded={open}
                                  aria-controls={`member-menu-${m.userId}`}
                                  aria-label={t("team.menu", { name: who(m) })}
                                  onClick={() => setMenuOf(open ? null : m.userId)}
                                >
                                  {""}
                                </Button>
                                {open && (
                                  <div
                                    id={`member-menu-${m.userId}`}
                                    className="btn-wrap"
                                    data-testid={`member-menu-${m.userId}`}
                                    onKeyDown={(e) => {
                                      if (e.key === "Escape") {
                                        setMenuOf(null);
                                        (
                                          e.currentTarget.previousElementSibling?.querySelector(
                                            "button",
                                          ) as HTMLButtonElement | null
                                        )?.focus();
                                      }
                                    }}
                                  >
                                    {items}
                                  </div>
                                )}
                              </>
                            );
                          })()}
                        </div>
                      </td>
                    </tr>
                    {/* the photo panel opens right under its row, not below the whole table */}
                    {photoOf === m.userId && (
                      <tr data-testid="member-photo-row">
                        <td colSpan={6}>
                          <MemberPhotoPanel
                            userId={m.userId}
                            name={who(m)}
                            photo={m.photo}
                            onClose={() => setPhotoOf(null)}
                            onChanged={list.reload}
                          />
                        </td>
                      </tr>
                    )}
                    {/* the Teams-address form opens right under its row, focus on the first field */}
                    {teamsOf === m.userId && (
                      <tr data-testid="member-teams-row">
                        <td colSpan={6}>
                          <div className="stack" data-testid="member-teams-panel">
                            <TeamsAddressForm
                              key={m.userId}
                              autoFocus
                              current={addresses.data?.find((a) => a.userId === m.userId) ?? null}
                              path={`/api/teams/addresses/${m.userId}`}
                              name={who(m)}
                              onCancel={() => setTeamsOf(null)}
                              onSaved={() => (
                                setTeamsOf(null),
                                addresses.reload(),
                                say(t("teams.addr.savedOf", { name: who(m) }))
                              )}
                            />
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {can("member.teams_address") && (
          <ReplaceTeamsDomain
            domains={[
              ...new Set(
                (addresses.data ?? [])
                  .filter((a) => a.mode === "default" && a.signInEmail)
                  .map((a) => a.signInEmail!.split("@")[1]!.toLowerCase()),
              ),
            ]}
            onDone={addresses.reload}
          />
        )}
        {handFrom && (
          <HandoverPanel
            from={handFrom}
            eventId={ev || null}
            candidates={(list.data ?? [])
              .filter((m) => OWNER_ROLES.has(m.role) && !m.pendingApproval)
              .map((m) => ({ userId: m.userId, name: who(m), photo: m.photo }))}
            onClose={() => setHandFrom(null)}
            onDone={(msg) => {
              say(msg);
              setHandFrom(null);
              former.reload();
            }}
          />
        )}
        {confirm && (
          <Notice tone="warning">
            <div className="stack" role="alertdialog" aria-labelledby="rm-title" data-testid="remove-confirm">
              <strong id="rm-title">{t("team.removeTitle", { name: who(confirm) })}</strong>
              <p>{t("team.removeBody")}</p>
              <div className="row">
                <Button variant="danger" busy={busy === confirm.userId} onClick={() => remove(confirm)}>
                  {t("team.removeConfirm")}
                </Button>
                <Button variant="ghost" onClick={() => setConfirm(null)}>
                  {t("team.cancel")}
                </Button>
              </div>
            </div>
          </Notice>
        )}
      </Card>
      {handOverHere && (former.data?.length ?? 0) > 0 && (
        <Card title={t("team.formerTitle")}>
          <p className="muted">{t("team.formerSub")}</p>
          <ul data-testid="former-owners">
            {former.data!.map((f) => (
              <li key={f.userId} className="row">
                <span>{t("team.formerRow", { name: f.label ?? f.userId.slice(0, 8), n: f.count })}</span>
                <Button
                  variant="ghost"
                  data-testid={`handover-former-${f.userId}`}
                  onClick={() => setHandFrom({ userId: f.userId, name: f.label ?? f.userId.slice(0, 8) })}
                >
                  {t("team.handover")}
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {manage && <ContactButtonsCard />}
      {manage && <Devices />}
    </>
  );
  // @relation(US-248-AC4, scope=range_end)
}

function Invite({ eventId, manage, onDone }: { eventId: string | null; manage: boolean; onDone: () => void }) {
  const { t } = useI18n();
  const { can } = useApp();
  const [text, setText] = useState("");
  const [lang, setLang] = useState("");
  const [role, setRole] = useState("booth_staff");
  const [temporary, setTemporary] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [result, setResult] = useState<{ ok: number; failed: string[] } | null>(null);
  const roles = (
    manage ? MEMBER_ROLES.filter((r) => r !== "owner" || can("member.manage_owner")) : ["booth_staff", "expert"]
  ).filter((r) => r !== "owner");
  const people = parseInvitees(text);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    setResult(null);
    try {
      const invitees = people.map((p) => ({
        email: p.email,
        ...(p.language ? { language: p.language } : lang ? { language: lang } : {}),
      }));
      const r = await api<{ results: { email: string; status: string }[] }>("POST", "/api/auth/invites", {
        invitees,
        role,
        eventId,
        ...(eventId ? { temporary } : {}),
      });
      setResult({
        ok: r.results.filter((x) => x.status === "invited").length,
        failed: r.results.filter((x) => x.status === "failed").map((x) => x.email),
      });
      setText("");
      onDone();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={t("team.inviteTitle")}>
      <p className="muted">{t("team.inviteSub")}</p>
      <ErrorNotice error={err} />
      {result && (
        <Notice tone={result.failed.length ? "warning" : "success"}>
          <p>{t("team.invitedN", { n: result.ok })}</p>
          {result.failed.length > 0 && (
            <p>{t("team.failedN", { n: result.failed.length, list: result.failed.join(", ") })}</p>
          )}
        </Notice>
      )}
      <form className="stack" onSubmit={submit}>
        <TextArea
          label={t("team.emails")}
          hint={t("team.langHint")}
          rows={5}
          required
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="grid3">
          <Select
            label={t("team.language")}
            value={lang}
            onChange={(e) => setLang(e.target.value)}
            options={[
              { value: "", label: t("team.langDefault") },
              { value: "de", label: t("team.langDe") },
              { value: "en", label: t("team.langEn") },
            ]}
          />
          <Select
            label={t("team.role")}
            value={role}
            onChange={(e) => setRole(e.target.value)}
            options={roles.map((r) => ({ value: r, label: t(`role.${r}` as Key) }))}
          />
        </div>
        {eventId && (
          <Check label={t("team.temporary")} checked={temporary} onChange={(e) => setTemporary(e.target.checked)} />
        )}
        <div>
          <Button variant="primary" type="submit" busy={busy} disabled={people.length === 0}>
            {t("team.sendInvites")}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function JoinQr({ eventId }: { eventId: string | null }) {
  const { t, dateTime } = useI18n();
  const { events } = useApp();
  const [qr, setQr] = useState<{ svg: string; url: string; validUntil: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [stopped, setStopped] = useState(false);
  const name = events.find((e) => e.id === eventId)?.name ?? "";
  const show = async () => {
    if (!eventId) return;
    setBusy(true);
    setErr(null);
    setStopped(false);
    try {
      setQr(await api("POST", "/api/auth/join-codes", { eventId }));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  const stop = async () => {
    if (!eventId) return;
    setBusy(true);
    try {
      await api("POST", "/api/auth/join-codes/revoke", { eventId });
      setQr(null);
      setStopped(true);
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={t("team.joinTitle")}>
      <ErrorNotice error={err} />
      {!eventId ? (
        <p className="muted">{t("team.joinPickEvent")}</p>
      ) : (
        <div className="stack">
          <p className="muted">{t("team.joinSub", { event: name })}</p>
          <p className="hint">{t("team.joinApproveHint")}</p>
          {stopped && (
            <Notice tone="info">
              <p>{t("team.joinStopped")}</p>
            </Notice>
          )}
          {qr && (
            <figure className="stack" data-testid="join-qr" data-url={qr.url}>
              <img
                alt={t("team.joinTitle")}
                width={320}
                height={320}
                src={`data:image/svg+xml;base64,${btoa(qr.svg)}`}
              />
              <figcaption className="hint">{t("team.joinUntil", { time: dateTime(qr.validUntil) })}</figcaption>
            </figure>
          )}
          <div className="row">
            <Button variant={qr ? "secondary" : "primary"} busy={busy} onClick={show}>
              {qr ? t("team.joinNew") : t("team.joinShow")}
            </Button>
            {qr && (
              <Button variant="ghost" onClick={stop}>
                {t("team.joinStop")}
              </Button>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

// @relation(US-248, scope=range_start)
/** Which contact buttons the phones show next to a colleague (default phone + Teams). */
function ContactButtonsCard() {
  const { t } = useI18n();
  const cur = useLoad<{ buttons: string[] }>(() => api("GET", "/api/workspace/contact-buttons"), []);
  const [live, say] = useAnnounce();
  const [err, setErr] = useState<unknown>(null);
  const toggle = async (b: string, on: boolean) => {
    const now = new Set(cur.data?.buttons ?? []);
    if (on) now.add(b);
    else now.delete(b);
    setErr(null);
    try {
      cur.setData(await api<{ buttons: string[] }>("PUT", "/api/workspace/contact-buttons", { buttons: [...now] }));
      say(t("team.contactSaved"));
    } catch (x) {
      setErr(x);
    }
  };
  return (
    <Card title={t("team.contactTitle")}>
      {live}
      <p className="muted">{t("team.contactSub")}</p>
      <ErrorNotice error={err} />
      <div className="row" data-testid="contact-buttons">
        {(["phone", "teams", "whatsapp"] as const).map((b) => (
          <Check
            key={b}
            label={t(`team.contact.${b}` as Key)}
            checked={cur.data?.buttons.includes(b) ?? false}
            onChange={(e) => void toggle(b, e.target.checked)}
          />
        ))}
      </div>
    </Card>
  );
}
// @relation(US-248, scope=range_end)
