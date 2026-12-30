// @relation(US-301, REQ-F-070, REQ-NF-010, US-315, scope=file)
// Leads grid: server-side filter, sort and pagination. Rating, contact type,
// topic (intention), owner and captured-by (a name; only while per-person statistics are on) beside the
// CRM state. After the event ends the grid opens on the A-list: rating A, customers and prospects, best first
// (XG-SP-4: two clicks from the nav at most). Selected rows can be deleted with the case dialog.
import { useEffect, useState } from "react";
import { CONTACT_TYPES } from "@leadfair/design-tokens/vocab";
import { api } from "../api.ts";
import { useI18n, type Key } from "../i18n/index.tsx";
import { Link, useLocation, navigate } from "../router.tsx";
import { useApp } from "../state.tsx";
import {
  Button,
  Empty,
  ErrorNotice,
  Icon,
  Loading,
  Notice,
  PageHeader,
  Pill,
  Select,
  SyncPill,
  TextInput,
  syncWord,
  useAnnounce,
  useLoad,
} from "../ui.tsx";
import { DeleteDialog, memberName, RatingLetter, useTypeWord, type RatingLevelOut } from "./office.tsx";
import { ratingLabel, type RatingConfig } from "@leadfair/design-tokens/vocab";

export interface GridRow {
  id: string;
  eventId: string;
  eventName: string;
  name: string;
  company: string | null;
  email: string | null;
  source: string;
  status: string;
  rating: string | null;
  /** the level on the event's scale */
  ratingLevel: RatingLevelOut | null;
  contactType: string;
  intention: string | null;
  owner: { userId: string; name: string | null; source: string } | null;
  /** the one definition of "Needs owner" (routing found no rule), the same as the Owners queue */
  needsOwner?: boolean;
  capturedBy: { kind: string; name: string | null } | null;
  score: number | null;
  capturedAt: string;
  hasCard: boolean;
  consent?: boolean;
  marketing?: string;
  sync: { status: string; reason: string | null };
  /** grid rows (review page) */
  reviewReasons?: string[];
}
const PAGE = 50;
const FILTERS = ["event", "q", "rating", "type", "owner", "sync", "sort", "dir", "page", "view"] as const;
const today = () => new Date().toISOString().slice(0, 10);

export function Leads() {
  const { t, dateTime, lang } = useI18n();
  const typeWord = useTypeWord();
  const { events, eventId, can } = useApp();
  const { query } = useLocation();
  const [q, setQ] = useState(query.get("q") ?? "");
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [del, setDel] = useState(false);
  const [live, say] = useAnnounce();
  const f = {
    event: query.get("event") ?? eventId ?? "",
    q: query.get("q") ?? "",
    rating: query.get("rating") ?? "",
    type: query.get("type") ?? "",
    owner: query.get("owner") ?? "",
    sync: query.get("sync") ?? "",
    sort: query.get("sort") ?? "capturedAt",
    dir: query.get("dir") ?? "desc",
    page: Number(query.get("page") ?? "1") || 1,
    view: query.get("view") ?? "",
  };
  const setF = (patch: Partial<typeof f>) => {
    const n = { ...f, page: 1, ...patch };
    const p = new URLSearchParams();
    for (const k of FILTERS) {
      const v = n[k];
      if (
        v !== "" &&
        !(k === "page" && v === 1) &&
        !(k === "sort" && v === "capturedAt") &&
        !(k === "dir" && v === "desc")
      )
        p.set(k, String(v));
    }
    navigate(`/leads${p.size ? `?${p}` : ""}`, { replace: true });
  };
  // @relation(US-301, scope=range_start)
  // After the event's last day the grid opens on the A-list (until someone picks "Show all")
  const ev = events.find((e) => e.id === f.event);
  // @relation(US-301, scope=range_end)
  const ended = Boolean(ev?.endsOn && ev.endsOn < today());
  const untouched = !FILTERS.some((k) => k !== "event" && query.get(k));
  useEffect(() => {
    // "top level first": the best level of the event's scale, whatever it is called
    if (ended && untouched) setF({ rating: "top", type: "customer,prospect", sort: "rating", view: "alist" });
  }, [ended, untouched, f.event]);
  useEffect(() => {
    const id = setTimeout(() => q !== f.q && setF({ q }), 300);
    return () => clearTimeout(id);
  }, [q]);
  const params = new URLSearchParams();
  for (const k of ["event", "q", "rating", "type", "owner", "sync", "sort", "dir"] as const)
    if (f[k]) params.set(k, String(f[k]));
  params.set("limit", String(PAGE));
  params.set("offset", String((f.page - 1) * PAGE));
  const data = useLoad<{ total: number; items: GridRow[]; perPerson: boolean; scale: RatingConfig | null }>(
    () => api("GET", `/api/office/leads?${params}`),
    [params.toString()],
  );
  // a selection is only ever what the user sees: a new filter, sort, event or page clears it
  useEffect(() => setSel(new Set()), [params.toString()]);
  const members = useLoad<{ userId: string; email: string; displayName?: string | null }[] | null>(
    () => (can("member.read") ? api("GET", "/api/members") : Promise.resolve(null)),
    [],
  );
  const pages = Math.max(1, Math.ceil((data.data?.total ?? 0) / PAGE));
  const items = data.data?.items ?? [];
  const perPerson = Boolean(data.data?.perPerson);
  const ratings = f.rating ? f.rating.split(",") : [];
  // one chip per level of the scale the shown events share; otherwise only "top level" (and "not rated")
  const scale = data.data?.scale ?? null;
  const ratingChips = scale?.enabled
    ? scale.levels.map((l, i) => ({
        key: i === 0 && ratings.includes("top") ? "top" : l.key,
        label: ratingLabel(l, lang),
      }))
    : [{ key: "top", label: t("leads.chip.top") }];
  const toggleRating = (r: string) =>
    setF({
      rating: (ratings.includes(r) ? ratings.filter((x) => x !== r) : [...ratings, r]).sort().join(","),
      view: "",
    });
  const salesOnly = f.type === "customer,prospect";
  const sortBtn = (col: "rating" | "capturedAt" | "score" | "name", label: string) => (
    <button
      className="th-sort"
      onClick={() => setF({ sort: col, dir: f.sort === col && f.dir === "desc" ? "asc" : "desc", view: "" })}
      aria-label={t("leads.sort", { col: label })}
    >
      {label} {f.sort === col && <Icon name={f.dir === "desc" ? "down" : "up"} size="xs" />}
    </button>
  );
  const ariaSort = (col: string) => (f.sort === col ? (f.dir === "desc" ? "descending" : "ascending") : undefined);
  const toggle = (id: string) =>
    setSel((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const allOn = items.length > 0 && items.every((r) => sel.has(r.id));
  const canDelete = items.some((r) => can("lead.update", r.eventId));
  const capturer = (r: GridRow) =>
    !r.capturedBy
      ? null
      : r.capturedBy.kind === "device"
        ? r.capturedBy.name
          ? t("leads.sharedPhone", { name: r.capturedBy.name })
          : t("leads.sharedPhoneNoName")
        : (r.capturedBy.name ?? t("leads.teamMember"));
  return (
    <>
      {live}
      <PageHeader
        title={t("leads.title")}
        sub={data.data ? t("leads.countOf", { n: data.data.total }) : undefined}
        actions={
          sel.size > 0 && canDelete ? (
            <span className="row">
              <span aria-live="polite">{t("leads.selected", { n: sel.size })}</span>
              <Button variant="danger" icon="x" onClick={() => setDel(true)}>
                {t("leads.deleteSelected")}
              </Button>
            </span>
          ) : null
        }
      />
      {f.view === "alist" && (
        <Notice tone="info">
          {t("leads.aList")}{" "}
          <button className="link-btn" onClick={() => setF({ rating: "", type: "", sort: "capturedAt", view: "all" })}>
            {t("leads.showAll")}
          </button>
        </Notice>
      )}
      <section className="filters" aria-label={t("leads.filters")}>
        <TextInput label={t("leads.search")} type="search" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select
          label={t("app.event")}
          value={f.event}
          onChange={(e) => setF({ event: e.target.value, view: "" })}
          options={[{ value: "", label: t("app.allEvents") }, ...events.map((e) => ({ value: e.id, label: e.name }))]}
        />
        <Select
          label={t("leads.type")}
          value={f.type}
          onChange={(e) => setF({ type: e.target.value, view: "" })}
          options={[
            { value: "", label: t("leads.any") },
            { value: "customer,prospect", label: t("leads.chip.salesTypes") },
            ...CONTACT_TYPES.map((c) => ({ value: c, label: typeWord(c) })),
          ]}
        />
        <Select
          label={t("leads.owner")}
          value={f.owner}
          onChange={(e) => setF({ owner: e.target.value, view: "" })}
          options={[
            { value: "", label: t("leads.any") },
            { value: "none", label: t("leads.ownerNone") },
            ...(members.data ?? []).map((m) => ({ value: m.userId, label: memberName(m) })),
          ]}
        />
        <Select
          label={t("leads.sync")}
          value={f.sync}
          onChange={(e) => setF({ sync: e.target.value, view: "" })}
          options={[
            { value: "", label: t("leads.any") },
            ...["pending", "synced", "review", "error", "paused"].map((s) => ({ value: s, label: syncWord(s, lang) })),
          ]}
        />
      </section>
      <div className="chips" role="group" aria-label={t("leads.chipGroup.rating")}>
        {ratingChips.map((r) => (
          <button
            key={r.key}
            className={`chip ${ratings.includes(r.key) ? "chip-on" : ""}`}
            aria-pressed={ratings.includes(r.key)}
            onClick={() => toggleRating(r.key)}
            data-rating-chip={r.key}
          >
            {r.label}
          </button>
        ))}
        <button
          className={`chip ${ratings.includes("none") ? "chip-on" : ""}`}
          aria-pressed={ratings.includes("none")}
          onClick={() => toggleRating("none")}
        >
          {t("leads.notRated")}
        </button>
        <button
          className={`chip ${salesOnly ? "chip-on" : ""}`}
          aria-pressed={salesOnly}
          onClick={() => setF({ type: salesOnly ? "" : "customer,prospect", view: "" })}
        >
          {t("leads.chip.salesTypes")}
        </button>
      </div>
      <ErrorNotice error={data.error} onRetry={data.reload} />
      {data.loading && !data.data ? (
        <Loading />
      ) : data.data && items.length === 0 ? (
        <Empty>{t("leads.empty")}</Empty>
      ) : (
        <div className="table-wrap card">
          <table className="table office-grid">
            <caption className="sr-only">{t("leads.title")}</caption>
            <thead>
              <tr>
                {canDelete && (
                  <th scope="col" className="col-check">
                    <input
                      type="checkbox"
                      aria-label={t("leads.selectAll")}
                      checked={allOn}
                      onChange={() => setSel(allOn ? new Set() : new Set(items.map((r) => r.id)))}
                    />
                  </th>
                )}
                <th scope="col" aria-sort={ariaSort("name")}>
                  {sortBtn("name", t("leads.col.name"))}
                </th>
                <th scope="col" aria-sort={ariaSort("rating")}>
                  {sortBtn("rating", t("leads.col.rating"))}
                  <span className="sr-only"> </span>
                  {sortBtn("score", t("leads.col.score"))}
                </th>
                <th scope="col">{t("leads.col.type")}</th>
                <th scope="col">{t("leads.col.intention")}</th>
                <th scope="col">{t("leads.col.owner")}</th>
                {perPerson && <th scope="col">{t("leads.col.capturedBy")}</th>}
                <th scope="col">{t("leads.col.sync")}</th>
                <th scope="col">{t("leads.col.consent")}</th>
                <th scope="col" aria-sort={ariaSort("capturedAt")}>
                  {sortBtn("capturedAt", t("leads.col.captured"))}
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => {
                const label = r.name || r.email || r.company || r.id.slice(0, 8);
                // @relation(US-219-AC5, scope=range_start)
                return (
                  <tr key={r.id} className={sel.has(r.id) ? "row-selected" : ""} data-testid="grid-row">
                    {canDelete && (
                      <td className="col-check">
                        {can("lead.update", r.eventId) && (
                          <input
                            type="checkbox"
                            aria-label={t("leads.selectRow", { name: label })}
                            checked={sel.has(r.id)}
                            onChange={() => toggle(r.id)}
                          />
                        )}
                      </td>
                    )}
                    <td>
                      <Link to={`/leads/${r.id}`} className="row-link">
                        <strong>{label}</strong>
                      </Link>
                      <span className="sub">
                        {[r.company, f.event ? null : r.eventName].filter(Boolean).join(" · ")}
                      </span>
                    </td>
                    <td>
                      <RatingLetter level={r.ratingLevel} />
                      {/* the computed score is a muted hint beside the rating, never instead of it */}
                      {r.score !== null && <span className="score-hint">{t("leads.scoreHint", { n: r.score })}</span>}
                    </td>
                    <td>{typeWord(r.contactType)}</td>
                    <td>{r.intention ?? <span className="muted">{t("leads.noTopic")}</span>}</td>
                    <td>
                      {r.owner?.name ??
                        (r.needsOwner ? (
                          <Pill tone="warning">{t("leads.ownerNone")}</Pill>
                        ) : (
                          <span className="muted">{t("lead.noOwner")}</span>
                        ))}
                    </td>
                    {perPerson && <td>{capturer(r)}</td>}
                    <td>
                      <SyncPill status={r.sync.status} />
                      {r.status === "needs_review" && (
                        <>
                          {" "}
                          <Pill tone="info" icon="eye">
                            {t(`status.${r.status}` as Key)}
                          </Pill>
                        </>
                      )}
                    </td>
                    {/* the derived marketing state, never the raw booth flag */}
                    <td>
                      {r.consent ? (
                        <Pill tone="success" icon="check">
                          {t("pr.mk.confirmed")}
                        </Pill>
                      ) : (
                        <Pill
                          tone={r.marketing === "pending" || r.marketing === "held" ? "warning" : "neutral"}
                          icon={r.marketing === "pending" || r.marketing === "held" ? "clock" : "x"}
                        >
                          {t(`pr.mk.${r.marketing ?? "none"}` as Key)}
                        </Pill>
                      )}
                    </td>
                    <td>{dateTime(r.capturedAt)}</td>
                  </tr>
                );
                // @relation(US-219-AC5, scope=range_end)
              })}
            </tbody>
          </table>
          <div className="pager">
            <Button variant="ghost" icon="back" disabled={f.page <= 1} onClick={() => setF({ page: f.page - 1 })}>
              {t("leads.prev")}
            </Button>
            <span aria-live="polite">{t("leads.page", { p: f.page, n: pages })}</span>
            <Button variant="ghost" icon="arrow" disabled={f.page >= pages} onClick={() => setF({ page: f.page + 1 })}>
              {t("leads.next")}
            </Button>
          </div>
        </div>
      )}
      <DeleteDialog
        ids={[...sel]}
        open={del}
        onClose={() => setDel(false)}
        onDeleted={(n) => {
          setDel(false);
          setSel(new Set());
          say(t("del.done", { n }), "success");
          data.reload();
        }}
      />
    </>
  );
}
