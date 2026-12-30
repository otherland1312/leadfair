// @relation(US-352, scope=file)
// Management report routes. Same policy gate and event scoping as every route; costs need
// event.cost.manage (owners, admins, event managers of the event), the report needs report.read.
//   GET /api/events/:id/report             figures as JSON (the console page)
//   GET /api/events/:id/report.pdf?lang=   the same figures as one A4 page (German default, English on request), audited
//   PUT /api/events/:id/report/cost        enter / change / remove the fair cost (total or lines), audited
import type { Db, Queryable } from "@leadfair/db";
import { can, inEventScope } from "@leadfair/policy";
import { fail, uuidParam, type App, type RouteHelpers, type Ctx } from "../http/index.ts";
import { decodePng, type Image } from "../branding/png.ts";
import { effectiveLogo } from "../branding/routes.ts";
import { perPersonEnabled } from "../privacy/works-council.ts";
import { ratingConfigOf } from "../rating.ts";
import * as repo from "../repo.ts";
import {
  COST_COLUMN,
  COST_ERROR_MESSAGE,
  COST_LINES,
  costOfRow,
  EventCostBody,
  normalizeCost,
  type EventCost,
} from "./cost.ts";
import { computeFigures, type Capturer, type Figures, type PreviousEvent, type ReportRow } from "./figures.ts";
import { eventClosed, renderReportPdf, reportFileName, type ReportLang, type ReportMeta } from "./render.ts";

export { EventCostBody };

/** the conversations a report counts (open: not deleted, not erased, not discarded; completed) */
const SCOPE =
  "l.tenant_id = $1 and l.event_id = $2 and l.deleted_at is null and l.erased_at is null and l.status <> 'discarded' and l.completed_at is not null";

/** One row per conversation of the event, with what the figures need (no booth staff unless per-person is on). */
export async function reportRows(
  q: Queryable,
  tenantId: string,
  eventId: string,
  perPerson: boolean,
): Promise<ReportRow[]> {
  const rows = (
    await q.query(
      // names are cut to TEXT_MAX characters here (no line of page or PDF holds more; capture caps them at 500)
      `select left(l.contact ->> 'firstName', ${TEXT_MAX}) as first_name, left(l.contact ->> 'lastName', ${TEXT_MAX}) as last_name, left(l.contact ->> 'company', ${TEXT_MAX}) as company,
              l.contact_type, l.rating, l.score,
              coalesce(btrim(l.contact ->> 'email'), '') <> '' as has_email,
              exists (select 1 from consent_record cr where cr.tenant_id = l.tenant_id and cr.lead_id = l.id and cr.purpose = 'marketing_email'
                       and cr.doi_status = 'confirmed' and cr.withdrawn_at is null) as doi,
              coalesce(btrim(l.intention), '') <> '' as intention,
              (select count(*) from lead_task t where t.tenant_id = l.tenant_id and t.lead_id = l.id and t.done_at is null)::int as p_open,
              (select count(*) from lead_task t where t.tenant_id = l.tenant_id and t.lead_id = l.id and t.done_at is not null)::int as p_done,
              coalesce(s.status = 'synced', false) as in_crm,
              ${
                perPerson
                  ? `l.captured_by_principal as cap_principal, left(l.captured_by, ${TEXT_MAX}) as cap_by, left(u.display_name, ${TEXT_MAX}) as cap_display,
                     left(u.email, ${TEXT_MAX}) as cap_email, left(k.name, ${TEXT_MAX}) as cap_device`
                  : "null as cap_principal"
              }
         from lead l
         left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm'
         ${
           perPerson
             ? `left join app_user u on l.captured_by_principal = 'user:' || u.id::text
                left join api_key k on k.tenant_id = l.tenant_id and l.captured_by_principal = 'apikey:' || k.id::text`
             : ""
         }
        where ${SCOPE}`,
      [tenantId, eventId],
    )
  ).rows;
  return rows.map((r) => ({
    name: [r.first_name, r.last_name].filter((x: string | null) => x && x.trim()).join(" ") || "—",
    company: r.company && String(r.company).trim() ? String(r.company).trim() : null,
    contactType: r.contact_type ?? null,
    rating: r.rating ?? null,
    score: r.score === null || r.score === undefined ? null : Number(r.score),
    hasEmail: r.has_email,
    doiConfirmed: r.doi,
    intention: r.intention,
    promisesOpen: r.p_open,
    promisesDone: r.p_done,
    inCrm: r.in_crm,
    capturer: perPerson ? capturerOf(r) : null,
  }));
}

/** the capturing principal as key, the label typed (member / device), translated by page and PDF */
function capturerOf(r: Record<string, any>): Capturer {
  const principal: string | null = r.cap_principal ?? null;
  if (principal?.startsWith("user:"))
    return { key: principal, kind: "member", name: r.cap_display || r.cap_email || null, hint: r.cap_email ?? null };
  return { key: principal ?? `device:${r.cap_by ?? ""}`, kind: "device", name: r.cap_device || r.cap_by || null };
}

/** the longest name / company / label the report reads */
export const TEXT_MAX = 200;

/** a CRM counts as connected while an integration is active or failing (not pending / disconnected) */
export async function crmConnected(q: Queryable, tenantId: string): Promise<boolean> {
  return (
    (
      await q.query(
        "select exists (select 1 from integration where tenant_id = $1 and status in ('active', 'error')) as ok",
        [tenantId],
      )
    ).rows[0].ok === true
  );
}

export async function loadCost(q: Queryable, tenantId: string, eventId: string): Promise<EventCost | null> {
  return costOfRow(
    (await q.query("select * from event_cost where tenant_id = $1 and event_id = $2", [tenantId, eventId])).rows[0],
  );
}

/** shrink a logo for the PDF (box average; the page shows it at most 180 x 36 pt; width and height bounded) */
export function downscale(img: Image, maxW = 600, maxH = 120): Image {
  const f = Math.max(Math.ceil(img.width / maxW), Math.ceil(img.height / maxH));
  if (f <= 1) return img;
  const w = Math.floor(img.width / f);
  const h = Math.max(1, Math.floor(img.height / f));
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < 4; c++) {
        let s = 0;
        for (let dy = 0; dy < f; dy++)
          for (let dx = 0; dx < f; dx++) s += img.rgba[((y * f + dy) * img.width + (x * f + dx)) * 4 + c]!;
        out[(y * w + x) * 4 + c] = Math.round(s / (f * f));
      }
  return { width: w, height: h, rgba: out };
}

async function pdfLogo(q: Queryable, tenantId: string, eventId: string): Promise<Image | null> {
  const logo = await effectiveLogo(q, tenantId, eventId);
  const sha = logo?.light.png.url.match(/([0-9a-f]{64})\.png$/)?.[1];
  if (!sha) return null;
  const r = (
    await q.query("select bytes from brand_asset where tenant_id = $1 and sha256 = $2 and content_type = 'image/png'", [
      tenantId,
      sha,
    ])
  ).rows[0];
  if (!r) return null;
  try {
    return downscale(decodePng(r.bytes));
  } catch {
    return null; // a stored logo that does not decode: the PDF shows the workspace name instead
  }
}

/**
 * the workspace's previous closed event with a cost entered (last day before today and before this event's
 * first day), among the events the reader may see costs of; its cost per lead and per top lead.
 */
export async function previousEvent(
  q: Queryable,
  tenantId: string,
  eventId: string,
  before: string,
  allowed: (id: string) => boolean,
): Promise<PreviousEvent | null> {
  const cands = (
    await q.query(
      `select e.id, e.name, e.rating, coalesce(e.ends_on, e.starts_on)::text as last_day
         from event e join event_cost c on c.tenant_id = e.tenant_id and c.event_id = e.id
        where e.tenant_id = $1 and e.id <> $2 and e.deleted_at is null and coalesce(e.ends_on, e.starts_on) < $3::date
        order by coalesce(e.ends_on, e.starts_on) desc, e.id limit 20`,
      [tenantId, eventId, before],
    )
  ).rows;
  const r = cands.find((x) => allowed(x.id));
  if (!r) return null;
  const cost = await loadCost(q, tenantId, r.id);
  const f = computeFigures({
    rows: await reportRows(q, tenantId, r.id, false),
    rating: ratingConfigOf(r.rating),
    crmConnected: false,
    perPerson: false,
    costCents: cost?.totalCents ?? null,
  });
  return {
    name: r.name,
    endsOn: r.last_day,
    perLeadCents: f.cost?.perLeadCents ?? null,
    perTopLeadCents: f.cost?.perTopLeadCents ?? null,
  };
}

export interface ReportOut {
  event: {
    id: string;
    name: string;
    startsOn: string | null;
    endsOn: string | null;
    closed: boolean | null;
    timeZone: string;
  };
  generatedAt: string;
  figures: Figures;
  costVisible: boolean;
  cost: EventCost | null;
  perPerson: boolean;
  crmConnected: boolean;
  /** null when there is none or the reader does not see costs */
  previous: PreviousEvent | null;
}

const isoDate = (v: unknown): string | null =>
  v === null || v === undefined ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);

export function registerReportRoutes(app: App, d: { db: Db; now?: () => Date }, h: RouteHelpers) {
  const { db } = d;
  const now = d.now ?? (() => new Date());
  const { need, body, ctxOf } = h;

  /** the event in the caller's scope (404 otherwise: no hint that it exists) */
  const scoped = (c: Ctx, action: "report.read" | "event.cost.manage") => {
    const p = need(c, action);
    const id = uuidParam(c, "id");
    if (!inEventScope(p, id)) fail(404, "not found");
    return { p, id };
  };

  async function build(
    c: Ctx,
    withLogo: boolean,
  ): Promise<{ out: ReportOut; logo: Image | null; company: string; p: ReturnType<typeof need>; id: string }> {
    const { p, id } = scoped(c, "report.read");
    const costVisible = can(p, "event.cost.manage", { eventId: id }).allow;
    const at = now();
    const r = await db.read(p.tenantId, async (q) => {
      const ev = await repo.getEvent(q, p.tenantId, id);
      if (!ev) return null;
      const meta = (
        await q.query(
          "select e.rating, e.time_zone, e.starts_on::text as starts_on, e.ends_on::text as ends_on, t.name as tenant_name from event e join tenant t on t.id = e.tenant_id where e.tenant_id = $1 and e.id = $2",
          [p.tenantId, id],
        )
      ).rows[0];
      const perPerson = await perPersonEnabled(q, p.tenantId);
      const rows = await reportRows(q, p.tenantId, id, perPerson);
      const crm = await crmConnected(q, p.tenantId);
      const cost = costVisible ? await loadCost(q, p.tenantId, id) : null;
      const logo = withLogo ? await pdfLogo(q, p.tenantId, id) : null;
      const tz0 = meta.time_zone ?? "Europe/Berlin";
      const today0 = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz0,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(at);
      const first = isoDate(meta.starts_on) ?? isoDate(meta.ends_on) ?? today0;
      const previous = costVisible
        ? await previousEvent(
            q,
            p.tenantId,
            id,
            first < today0 ? first : today0,
            (eid) => inEventScope(p, eid) && can(p, "event.cost.manage", { eventId: eid }).allow,
          )
        : null;
      return { ev, meta, perPerson, rows, crm, cost, logo, previous };
    });
    if (!r) fail(404, "not found");
    const { ev, meta, perPerson, rows, crm, cost, logo, previous } = r!;
    const tz = meta.time_zone ?? "Europe/Berlin";
    const endsOn = isoDate(meta.ends_on);
    const startsOn = isoDate(meta.starts_on);
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(at);
    const figures = computeFigures({
      rows,
      rating: ratingConfigOf(meta.rating),
      crmConnected: crm,
      perPerson,
      costCents: cost ? cost.totalCents : null,
    });
    return {
      out: {
        event: { id, name: ev.name, startsOn, endsOn, closed: eventClosed(startsOn, endsOn, today), timeZone: tz },
        generatedAt: at.toISOString(),
        figures,
        costVisible,
        cost,
        perPerson,
        crmConnected: crm,
        previous,
      },
      logo,
      company: meta.tenant_name ?? "",
      p,
      id,
    };
  }

  app.get("/api/events/:id/report", async (c) => {
    const { out } = await build(c, false);
    c.header("cache-control", "no-store");
    return c.json(out);
  });

  app.get("/api/events/:id/report.pdf", async (c) => {
    const lang: ReportLang = c.req.query("lang") === "en" ? "en" : "de";
    const { out, logo, company, p, id } = await build(c, true);
    const meta: ReportMeta = {
      eventName: out.event.name,
      startsOn: out.event.startsOn,
      endsOn: out.event.endsOn,
      closed: out.event.closed,
      timeZone: out.event.timeZone,
      generatedAt: out.generatedAt,
      company,
      logo,
      previous: out.previous,
    };
    const pdf = renderReportPdf(out.figures, out.cost, out.costVisible, meta, lang);
    // @relation(US-356, scope=range_start)
    // the PDF names the top conversations (visitor data leaving the system): audited like an export
    // with on, per-person rows (member names) leave the system too: the audit says so
    await db.command(ctxOf(c, p), (tx) =>
      tx.audit("report.pdf", "event", id, {
        lang,
        conversations: out.figures.conversations,
        topNamed: out.figures.top.length,
        perPerson: out.perPerson,
        perPersonRows: out.figures.perPerson?.length ?? 0,
      }),
    );
    // @relation(US-356, scope=range_end)
    c.header("content-type", "application/pdf");
    c.header("content-disposition", `attachment; filename="${reportFileName(out.event.name, lang)}"`);
    c.header("cache-control", "no-store");
    return c.body(new Uint8Array(pdf));
  });

  app.put("/api/events/:id/report/cost", async (c) => {
    const { p, id } = scoped(c, "event.cost.manage");
    if (!can(p, "event.cost.manage", { eventId: id }).allow) fail(404, "not found");
    const b = await body(c, EventCostBody);
    const n = normalizeCost(b);
    if (!n.ok) fail(422, n.error, { message: COST_ERROR_MESSAGE[n.error] });
    const next = (n as Extract<typeof n, { ok: true }>).cost;
    const brief = (x: EventCost | null) => (x ? { totalCents: x.totalCents, lines: x.lines } : null);
    const out = await db.command(ctxOf(c, p), async (tx) => {
      if (!(await repo.getEvent(tx.client, p.tenantId, id))) return null;
      // read under a row lock so the audited 'before' is the state this change replaces
      const before = costOfRow(
        (
          await tx.client.query("select * from event_cost where tenant_id = $1 and event_id = $2 for update", [
            p.tenantId,
            id,
          ])
        ).rows[0],
      );
      if (b.version !== undefined && (before?.version ?? 0) !== b.version)
        return { conflict: true as const, cost: before };
      // nothing changes (e.g. removing a cost that is not there): no write, no audit row
      if (
        JSON.stringify(brief(before)) ===
        JSON.stringify(next ? { totalCents: next.totalCents, lines: next.lines } : null)
      )
        return { cost: before };
      if (!next) {
        await tx.q("delete from event_cost where tenant_id = $1 and event_id = $2", [p.tenantId, id]);
      } else {
        const cols = COST_LINES.map((k) => COST_COLUMN[k]);
        const vals = COST_LINES.map((k) => next.lines?.[k] ?? null);
        await tx.q(
          `insert into event_cost (tenant_id, event_id, total_cents, ${cols.join(", ")}, updated_by)
           values ($1, $2, $3, ${cols.map((_, i) => `$${i + 4}`).join(", ")}, $${cols.length + 4})
           on conflict (tenant_id, event_id) do update set total_cents = excluded.total_cents, ${cols.map((k) => `${k} = excluded.${k}`).join(", ")},
             updated_by = excluded.updated_by, updated_at = now(), version = event_cost.version + 1`,
          [p.tenantId, id, next.totalCents, ...vals, p.ref],
        );
      }
      const after = await loadCost(tx.client, p.tenantId, id);
      await tx.audit("event.cost_set", "event", id, { before: brief(before), after: brief(after) });
      return { cost: after };
    });
    if (!out) fail(404, "not found");
    if ("conflict" in out!)
      fail(409, "cost_conflict", { message: "someone else changed the cost in the meantime; reload and try again" });
    return c.json(out);
  });
}
