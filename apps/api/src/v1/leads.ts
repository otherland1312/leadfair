// @relation(REQ-F-080, scope=file)
// /v1 leads (SPEC-17): list with cursor pagination and filters, get (ETag), create
// (Idempotency-Key), update (If-Match, complement semantics by default), consent, CRM sync state.
// The write rules are the ones of the device and console write paths: event scope and RLS, ownership (booth
// staff and API keys change only leads they captured; managers and reviewers change all leads of
// their events), field clocks stamped above the row (a delayed device upload cannot undo an
// API write), completion validates required answers, and the CRM pipeline runs as for the
// device path (completed -> push; edit after sync -> push again; edit in the error queue -> retry).
import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import { canonical, sha256hex, type Queryable } from "@leadfair/db";
import { CONTACT_FIELD_KEYS, Lead, type AnswerValue, type ContactFields, type Questionnaire } from "@leadfair/domain";
import * as api from "@leadfair/domain/api";
import { can, inEventScope, ownsOrManages, visibleEvents } from "@leadfair/policy";
import { validate } from "@leadfair/questionnaire-engine";
import type { Principal } from "../auth/principal.ts";
import { enqueueSync, requeueAfterEdit } from "../jobs/pipeline.ts";
import * as repo from "../repo.ts";
import { stampServerWrite } from "../sync/server-writes.ts";
import { claimIdempotency, completeIdempotency, IdempotencyKey, requestHash } from "./idempotency.ts";
import { problem } from "./problem.ts";
import { defineOp, type AnyOp } from "./registry.ts";
import { decodeCursor, encodeCursor, type V1Deps } from "./shared.ts";

const LeadParams = z.object({ leadId: api.ApiId }).strict();
const GENERIC_CRM_ERROR = "the CRM did not accept this lead yet; an admin can see the details";

/**
 * the ETag (and `version`) is the representation revision: greatest(lead.rev, lead_sync.rev),
 * one sequence bumped by triggers on every write that changes the lead or its CRM state.
 */
export const etagOf = (rev: number | string) => `"v${rev}"`;

/** change key of a lead (the last writing transaction of the lead or its CRM state) */
const CHANGE_KEY = "greatest(coalesce(l.change_xid, '0'::xid8), coalesce(s.change_xid, '0'::xid8))";

const LEAD_SELECT = `select l.*, l.created_at::text as created_k, l.captured_at::text as captured_k, l.updated_at::text as updated_k,
    greatest(l.rev, coalesce(s.rev, 0)) as rep_rev, ${CHANGE_KEY}::text as change_k,
    s.status as sync_status, s.crm_id, s.action as sync_action, s.reason as sync_reason, s.attempts as sync_attempts, s.updated_at as sync_at,
    lead_marketing_permission(l.tenant_id, l.id) as mkt_ok
  from lead l left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm'`;

/** API leads: capture times within this window around now */
export const CAPTURE_WINDOW = { pastMs: 90 * 86_400_000, futureMs: 5 * 60_000 };
function checkCaptureTime(path: string, v: string | undefined) {
  if (v === undefined) return;
  const t = Date.parse(v);
  const now = Date.now();
  if (!(t >= now - CAPTURE_WINDOW.pastMs && t <= now + CAPTURE_WINDOW.futureMs)) {
    problem(422, "timestamp_out_of_range", `${path} must lie within the last 90 days (and at most 5 minutes ahead)`, {
      errors: [{ path, message: "out of range" }],
    });
  }
}

const FEED_SCOPE = "leads:feed";
const FEED_START = "0";
function decodeFeedCursor(c: string): { k: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    if (
      Array.isArray(v) &&
      v.length === 3 &&
      v[0] === FEED_SCOPE &&
      typeof v[1] === "string" &&
      /^\d{1,20}$/.test(v[1]) &&
      typeof v[2] === "string" &&
      /^[0-9a-f-]{36}$/i.test(v[2])
    )
      return { k: v[1], id: v[2] };
  } catch {
    /* fall through */
  }
  return problem(422, "invalid_cursor", "the cursor is not valid for this list (or for these filters)");
}

/** Booth staff read only their own leads, like their devices sync them. */
const ownOnly = (p: Principal) => (p.kind === "user" && p.role === "booth_staff" ? p.ref : null);

export function canSee(p: Principal, row: { event_id: string; captured_by_principal: string }) {
  if (!inEventScope(p, row.event_id)) return false;
  const own = ownOnly(p);
  return !own || row.captured_by_principal === own;
}

function crmState(p: Principal, r: any): api.LeadCrmState {
  const status = (r.sync_status ?? "pending") as api.LeadCrmState["status"];
  const mayReadReason = can(p, "sync.read", { eventId: r.event_id }).allow;
  return {
    status,
    crmId: r.crm_id ?? null,
    action: r.sync_action ?? null,
    // CRM error text is for the error queue (sync.read); everyone else gets a generic reason
    reason: mayReadReason ? (r.sync_reason ?? null) : status === "error" ? GENERIC_CRM_ERROR : null,
    attempts: Number(r.sync_attempts ?? 0),
    updatedAt: r.sync_at ? new Date(r.sync_at).toISOString() : null,
  };
}

// marketingEmail is the derived permission (booth consent + DOI confirmed for the current
// address, not withdrawn or suppressed), never the raw booth flag
function consentView(c: any, permitted: boolean): Omit<api.ConsentResource, "leadId"> | null {
  if (!c) return null;
  return {
    given: true,
    marketingEmail: typeof c.marketingEmail === "boolean" ? c.marketingEmail === true && permitted : null,
    partnerShare: typeof c.partnerShare === "boolean" ? c.partnerShare : null,
    capturedAt:
      typeof c.capturedAt === "string" && Number.isFinite(Date.parse(c.capturedAt))
        ? new Date(c.capturedAt).toISOString()
        : null,
    noticeVersion: typeof c.noticeVersion === "string" ? c.noticeVersion : null,
    language: typeof c.language === "string" ? c.language : null,
    hasSignature: typeof c.signature === "string" && c.signature.length > 0,
  };
}

export function renderLead(p: Principal, r: any): api.LeadResource {
  const contact = Object.fromEntries(
    CONTACT_FIELD_KEYS.filter((k) => typeof r.contact?.[k] === "string").map((k) => [k, r.contact[k]]),
  ) as ContactFields;
  return {
    id: r.id,
    eventId: r.event_id,
    source: r.source,
    status: r.status,
    contact,
    answers: r.answers ?? {},
    consent: consentView(r.consent, r.mkt_ok === true),
    notes: r.notes ?? null,
    capturedBy: r.captured_by,
    capturedAt: new Date(r.captured_at).toISOString(),
    completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
    score: r.score ?? null,
    reviewReasons: r.review_reasons ?? [],
    crm: crmState(p, r),
    version: Number(r.rep_rev),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function loadLead(q: Queryable, p: Principal, leadId: string): Promise<any | null> {
  const r = (
    await q.query(`${LEAD_SELECT} where l.tenant_id = $1 and l.id = $2 and l.deleted_at is null`, [p.tenantId, leadId])
  ).rows[0];
  return r && canSee(p, r) ? r : null;
}

/** Answers must name questions of the event's questionnaire and fit their type. */
function checkAnswers(q: Questionnaire, answers: Record<string, AnswerValue | null>) {
  const byId = new Map(q.questions.map((x) => [x.id, x]));
  const errors: { path: string; message: string }[] = [];
  for (const [id, v] of Object.entries(answers)) {
    const qq = byId.get(id);
    if (!qq) {
      errors.push({ path: `answers.${id}`, message: "no such question in the event's questionnaire" });
      continue;
    }
    if (v === null) continue;
    const opts = qq.options;
    const ok =
      qq.type === "text"
        ? typeof v === "string"
        : qq.type === "boolean"
          ? typeof v === "boolean"
          : qq.type === "number"
            ? typeof v === "number" && Number.isFinite(v)
            : qq.type === "single"
              ? typeof v === "string" && (!opts || opts.includes(v))
              : Array.isArray(v) && (!opts || v.every((x) => opts.includes(x)));
    if (!ok)
      errors.push({
        path: `answers.${id}`,
        message: `not a valid ${qq.type} answer${opts ? ` (options: ${opts.join(", ")})` : ""}`,
      });
  }
  if (errors.length) problem(422, "invalid_answers", "answers do not fit the questionnaire", { errors });
}

const isEmpty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
const same = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);

/** Apply a patch with the field policy; returns the new lead and the applied / skipped paths. */
export function mergePatch(cur: Lead, patch: api.LeadPatch): { next: Lead; applied: string[]; skipped: string[] } {
  const fill = patch.policy === "fill_empty";
  const applied: string[] = [];
  const skipped: string[] = [];
  const next: Lead = { ...cur, contact: { ...cur.contact }, answers: { ...cur.answers } };
  const field = (path: string, current: unknown, v: unknown, set: (x: unknown) => void) => {
    if (v === undefined || same(current, v)) return;
    if (v === null) {
      if (fill) skipped.push(path);
      else if (!isEmpty(current)) {
        set(undefined);
        applied.push(path);
      }
      return;
    }
    if (fill && !isEmpty(current)) {
      skipped.push(path);
      return;
    }
    set(v);
    applied.push(path);
  };
  for (const [k, v] of Object.entries(patch.contact ?? {})) {
    const key = k as keyof ContactFields;
    field(`contact.${k}`, cur.contact[key], v, (x) => {
      if (x === undefined) delete next.contact[key];
      else next.contact[key] = x as string;
    });
  }
  for (const [k, v] of Object.entries(patch.answers ?? {})) {
    field(`answers.${k}`, cur.answers[k], v, (x) => {
      if (x === undefined) delete next.answers[k];
      else next.answers[k] = x as AnswerValue;
    });
  }
  field("notes", cur.notes, patch.notes, (x) => {
    if (x === undefined) delete next.notes;
    else next.notes = x as string;
  });
  // consent is not writable through /v1: it is the booth's evidence, read-only here
  return { next, applied, skipped };
}

function idemHeader(c: Context, required: boolean): string | null {
  const raw = c.req.header("idempotency-key");
  if (raw === undefined) {
    if (required)
      problem(400, "idempotency_key_required", "send an Idempotency-Key header (a UUID per logical request)");
    return null;
  }
  const r = IdempotencyKey.safeParse(raw);
  if (!r.success)
    problem(400, "validation_failed", "invalid Idempotency-Key header", {
      errors: [{ path: "header.Idempotency-Key", message: r.error.issues[0]!.message }],
    });
  return r.data!;
}

const ListQuery = api.LeadListQuery;

export function leadOps(d: V1Deps): AnyOp[] {
  const { db, jobs } = d;

  async function renderOrGone(p: Principal, leadId: string) {
    const row = await db.read(p.tenantId, (q) => loadLead(q, p, leadId));
    if (!row) problem(404, "not_found", "no such lead");
    return row;
  }

  return [
    defineOp({
      method: "get",
      path: "/v1/leads",
      operationId: "listLeads",
      summary: "List leads (cursor pagination, filters)",
      description:
        "Default order: newest capture first. `sort=updatedAt` is a change feed in commit order: every change to a lead or its CRM state moves the lead to the end; the feed only shows changes of finished transactions, so a cursor never skips a late commit. On the feed `nextCursor` is always set: keep it and poll with it for later changes (an empty page means you are up to date).",
      tags: ["leads"],
      action: "lead.read",
      query: ListQuery,
      responses: { 200: { description: "a page of leads", schema: api.LeadPage } },
      async handler({ p, query, json }) {
        const byUpdate = query.sort === "updatedAt";
        const scope = `leads:${query.sort}`;
        const cur = query.cursor
          ? byUpdate
            ? decodeFeedCursor(query.cursor)
            : decodeCursor(query.cursor, scope)
          : null;
        const feedCursor = (k: string, id: string) => encodeCursor(FEED_SCOPE, k, id);
        const empty = byUpdate
          ? (query.cursor ?? feedCursor(FEED_START, "00000000-0000-0000-0000-000000000000"))
          : null;
        if (query.eventId && !inEventScope(p, query.eventId))
          return json(200, api.LeadPage, { data: [], nextCursor: empty });
        // keyset on (change xid, id), only below the oldest running transaction (pg_snapshot_xmin)
        const keyed = byUpdate
          ? `and ${CHANGE_KEY} < pg_snapshot_xmin(pg_current_snapshot()) and ($11::text is null or (${CHANGE_KEY}, l.id) > ($11::text::xid8, $12::uuid))`
          : "and ($11::text is null or (l.captured_at, l.id) < ($11::timestamptz, $12::uuid))";
        const order = byUpdate ? `${CHANGE_KEY} asc, l.id asc` : "l.captured_at desc, l.id desc";
        const rows = await db.read(p.tenantId, (q) =>
          q.query(
            `${LEAD_SELECT}
             where l.tenant_id = $1 and l.deleted_at is null
               and ($2::uuid[] is null or l.event_id = any($2))
               and ($3::uuid is null or l.event_id = $3)
               and ($4::text is null or l.status = $4)
               and ($5::text is null or coalesce(s.status, 'pending') = $5)
               and ($6::text is null or l.source = $6)
               and ($7::timestamptz is null or l.updated_at >= $7)
               and ($8::timestamptz is null or l.captured_at >= $8)
               and ($9::timestamptz is null or l.captured_at < $9)
               and ($10::text is null or l.captured_by_principal = $10)
               ${keyed}
             order by ${order}
             limit $13`,
            [
              p.tenantId,
              visibleEvents(p),
              query.eventId ?? null,
              query.status ?? null,
              query.crmStatus ?? null,
              query.source ?? null,
              query.updatedSince ?? null,
              query.capturedFrom ?? null,
              query.capturedTo ?? null,
              ownOnly(p),
              cur?.k ?? null,
              cur?.id ?? null,
              query.limit + 1,
            ],
          ),
        );
        const more = rows.rows.length > query.limit;
        const page = rows.rows.slice(0, query.limit);
        const last = page[page.length - 1];
        const next = byUpdate
          ? last
            ? feedCursor(last.change_k, last.id)
            : empty
          : more && last
            ? encodeCursor(scope, last.captured_k, last.id)
            : null;
        return json(200, api.LeadPage, { data: page.map((r) => renderLead(p, r)), nextCursor: next });
      },
    }),

    defineOp({
      method: "post",
      path: "/v1/leads",
      operationId: "createLead",
      summary: "Create a lead",
      description:
        "Requires an `Idempotency-Key` header. Retrying with the same key and body returns the same lead (`Idempotent-Replayed: true`); the same key with another body is refused (422). With `completedAt` the lead is complete at once: required questions must be answered, and it goes to the CRM pipeline. `capturedAt` / `completedAt` lie within the last 90 days. Consent is captured at the booth only (read it at /consent); `capturedBy` is the calling key or user.",
      tags: ["leads"],
      action: "lead.capture",
      body: api.LeadCreate,
      headers: [
        {
          name: "Idempotency-Key",
          required: true,
          description: "unique per logical create (e.g. a UUID); kept 24 h",
          schema: IdempotencyKey,
        },
      ],
      responses: {
        201: {
          description: "the lead",
          schema: api.LeadResource,
          headers: ["Location", "ETag", "Idempotent-Replayed"],
        },
        409: { description: "a lead with this id exists" },
        422: {
          description:
            "unknown event, answers that do not fit the questionnaire, required answers missing, a capture time out of range, or an Idempotency-Key reused for another request",
        },
      },
      links: {
        201: {
          getLead: { operationId: "getLead", parameters: { leadId: "$response.body#/id" } },
          updateLead: {
            operationId: "updateLead",
            parameters: { leadId: "$response.body#/id", "header.If-Match": "$response.header.ETag" },
          },
          getLeadSync: { operationId: "getLeadSync", parameters: { leadId: "$response.body#/id" } },
          getLeadConsent: { operationId: "getLeadConsent", parameters: { leadId: "$response.body#/id" } },
        },
      },
      async handler({ c, p, body, json, requestId }) {
        const key = idemHeader(c, true)!;
        const scope = { principal: p.ref, operation: "createLead", key, requestHash: requestHash(body) };
        const traceId = c.get("traceId") as string;
        const out = await db.command({ tenantId: p.tenantId, actor: p.actor, requestId }, async (tx) => {
          const claim = await claimIdempotency(tx, scope);
          if (claim.kind === "replay") return { id: claim.resourceId, replayed: true };
          // Unknown and out-of-scope events look the same (no oracle across event scopes).
          const ev = can(p, "lead.capture", { eventId: body.eventId }).allow
            ? await repo.getEvent(tx.client, p.tenantId, body.eventId)
            : null;
          if (!ev)
            problem(422, "unknown_event", "no such event for this caller", {
              errors: [{ path: "body.eventId", message: "unknown event" }],
            });
          checkAnswers(ev!.questionnaire, body.answers);
          checkCaptureTime("body.capturedAt", body.capturedAt);
          checkCaptureTime("body.completedAt", body.completedAt);
          const now = new Date().toISOString();
          const parsed = Lead.safeParse({
            id: body.id ?? randomUUID(),
            eventId: body.eventId,
            source: body.source,
            contact: Object.fromEntries(Object.entries(body.contact).filter(([, v]) => v !== undefined)),
            answers: body.answers,
            ...(body.notes !== undefined ? { notes: body.notes } : {}),
            // attribution is the caller (like the device path), never a client-chosen name
            capturedBy: p.label,
            capturedAt: body.capturedAt ?? now,
            ...(body.completedAt ? { completedAt: body.completedAt } : {}),
          });
          if (!parsed.success)
            problem(400, "validation_failed", "invalid lead", {
              errors: parsed.error!.issues.map((i) => ({ path: `body.${i.path.join(".")}`, message: i.message })),
            });
          const lead = parsed.data!;
          if (lead.completedAt) {
            const v = validate(ev!.questionnaire, lead.answers);
            if (!v.canComplete)
              problem(
                422,
                "required_answers_missing",
                `required questions not answered: ${v.missingRequired.join(", ")}`,
                { errors: v.missingRequired.map((q) => ({ path: `body.answers.${q}`, message: "required" })) },
              );
          }
          const exists = (
            await tx.q("select 1 from lead where tenant_id = $1 and id = $2 for update", [p.tenantId, lead.id])
          ).rowCount;
          if (exists) problem(409, "lead_exists", "a lead with this id exists; use PATCH to change it");
          await repo.writeLead(tx, lead, {
            status: lead.completedAt ? "captured" : "draft",
            traceId,
            contentHash: sha256hex(canonical(lead)),
            principalRef: p.ref,
          });
          await stampServerWrite(tx, lead, undefined, ev!);
          await repo.setSync(tx, lead.id, { status: "pending" });
          await tx.audit("lead.captured", "lead", lead.id, {
            via: "api",
            eventId: lead.eventId,
            source: lead.source,
            completed: Boolean(lead.completedAt),
            fields: Object.keys(lead).sort(),
          });
          if (lead.completedAt) await enqueueSync(jobs, tx, lead, traceId);
          await completeIdempotency(tx, scope, lead.id, 201);
          return { id: lead.id, replayed: false };
        });
        const row = await renderOrGone(p, out.id);
        return json(201, api.LeadResource, renderLead(p, row), {
          location: `/v1/leads/${out.id}`,
          etag: etagOf(row.rep_rev),
          ...(out.replayed ? { "idempotent-replayed": "true" } : {}),
        });
      },
    }),

    defineOp({
      method: "get",
      path: "/v1/leads/{leadId}",
      operationId: "getLead",
      summary: "Get a lead",
      description:
        "Returns an ETag (the representation revision: content, status and CRM state); `If-None-Match` with it answers 304 while nothing changed.",
      tags: ["leads"],
      action: "lead.read",
      params: LeadParams,
      headers: [
        {
          name: "If-None-Match",
          required: false,
          description: "ETag from an earlier read",
          schema: z.string().max(200),
        },
      ],
      responses: {
        200: { description: "the lead", schema: api.LeadResource, headers: ["ETag"] },
        304: { description: "not modified" },
        404: { description: "no such lead (or not visible to the caller)" },
      },
      links: {
        200: {
          updateLead: {
            operationId: "updateLead",
            parameters: { leadId: "$request.path.leadId", "header.If-Match": "$response.header.ETag" },
          },
        },
      },
      async handler({ c, p, params, json }) {
        const row = await renderOrGone(p, params.leadId);
        const etag = etagOf(row.rep_rev);
        const inm = c.req.header("if-none-match");
        if (
          inm &&
          inm
            .split(",")
            .map((s) => s.trim().replace(/^W\//, ""))
            .some((t) => t === etag || t === "*")
        )
          return new Response(null, { status: 304, headers: { etag, "cache-control": "no-store" } });
        return json(200, api.LeadResource, renderLead(p, row), { etag });
      },
    }),

    defineOp({
      method: "patch",
      path: "/v1/leads/{leadId}",
      operationId: "updateLead",
      summary: "Update a lead (complement semantics by default)",
      description:
        "Requires `If-Match` with the lead's ETag (412 when the lead, its status or its CRM state changed since). Consent cannot be changed here. `policy: fill_empty` (default) writes only fields that are empty and reports the others in `skipped`; `overwrite` replaces values and lets null clear them. `complete: true` completes a draft (required questions must be answered). Booth staff and API keys change only leads they captured. Permission: lead.update (owners, admins, event managers, reviewers), or lead.capture for a lead the caller captured (x-alternative-scopes).",
      tags: ["leads"],
      // the write rule, not lead.read (the handler narrows lead.capture to own leads)
      action: "lead.update",
      alternatives: ["lead.capture"],
      params: LeadParams,
      body: api.LeadPatch,
      headers: [
        {
          name: "If-Match",
          required: true,
          description: "the ETag of the version you read (or *)",
          schema: z.string().min(1).max(200),
        },
      ],
      responses: {
        200: {
          description: "the updated lead with applied and skipped fields",
          schema: api.LeadUpdateResult,
          headers: ["ETag"],
        },
        404: { description: "no such lead" },
        409: { description: "the lead is discarded" },
        412: { description: "the lead changed since the ETag was read", headers: ["ETag"] },
        422: { description: "answers do not fit the questionnaire, or required answers missing" },
        428: { description: "If-Match missing" },
      },
      async handler({ c, p, params, body, json, requestId }) {
        const ifMatch = c.req.header("if-match");
        if (!ifMatch) problem(428, "precondition_required", "send If-Match with the lead's ETag");
        const traceFallback = c.get("traceId") as string;
        const out = await db.command({ tenantId: p.tenantId, actor: p.actor, requestId }, async (tx) => {
          await tx.q("select 1 from lead where tenant_id = $1 and id = $2 for update", [p.tenantId, params.leadId]);
          const row = await loadLead(tx.client, p, params.leadId);
          if (!row) problem(404, "not_found", "no such lead");
          // Write rule: lead.update (managers, reviewers) or lead.capture on a lead one captured
          const mayUpdate = can(p, "lead.update", { eventId: row.event_id }).allow;
          const mayCapture =
            can(p, "lead.capture", { eventId: row.event_id }).allow &&
            ownsOrManages(p, p.ref, row.captured_by_principal);
          if (!mayUpdate && !mayCapture)
            problem(403, "forbidden", "this lead was captured by someone else, or the caller may not change leads");
          const etag = etagOf(row.rep_rev);
          const tags = ifMatch!.split(",").map((s) => s.trim());
          if (!tags.includes("*") && !tags.includes(etag))
            problem(412, "precondition_failed", "the lead changed since this ETag was read", { headers: { etag } });
          if (row.status === "discarded") problem(409, "lead_discarded", "the lead is discarded");
          const current = repo.toLead(row);
          const ev = (await repo.getEvent(tx.client, p.tenantId, row.event_id))!;
          if (body.answers) checkAnswers(ev.questionnaire, body.answers);
          const { next, applied, skipped } = mergePatch(current.lead, body);
          const completing = body.complete === true && !current.lead.completedAt;
          if (completing) {
            next.completedAt = new Date().toISOString();
            applied.push("completedAt");
          }
          if (next.completedAt) {
            const v = validate(ev.questionnaire, next.answers);
            if (!v.canComplete)
              problem(
                422,
                "required_answers_missing",
                `required questions not answered: ${v.missingRequired.join(", ")}`,
                { errors: v.missingRequired.map((q) => ({ path: `answers.${q}`, message: "required" })) },
              );
          }
          if (!applied.length) return { applied, skipped, row };
          const status = completing && row.status === "draft" ? "captured" : row.status;
          const traceId = current.traceId ?? traceFallback;
          await repo.writeLead(tx, next, {
            status,
            traceId,
            contentHash: sha256hex(canonical(next)),
            principalRef: row.captured_by_principal,
          });
          await stampServerWrite(tx, next, current.lead, ev);
          await tx.audit("lead.updated", "lead", next.id, {
            via: "api",
            eventId: next.eventId,
            policy: body.policy,
            fields: applied.sort(),
            skipped: skipped.sort(),
          });
          // CRM pipeline, as for a device upload (sync/apply.ts)
          const changedContact = applied.filter((x) => x.startsWith("contact.")).map((x) => x.slice(8));
          const sync = row.sync_status as string | null;
          // a badge lead waits for its badge lookup (that job pushes), and a lead in dedupe
          // review waits for the decision; neither is pushed past
          const badgePending =
            next.source === "badge" &&
            ((
              await tx.q("select 1 from badge_scan where tenant_id = $1 and lead_id = $2 and status = 'pending'", [
                p.tenantId,
                next.id,
              ])
            ).rowCount ?? 0) > 0;
          if (completing) {
            await repo.setSync(tx, next.id, { status: "pending" });
            if (!badgePending) await enqueueSync(jobs, tx, next, traceId);
          } else if (
            next.completedAt &&
            sync !== "review" &&
            !badgePending &&
            (row.status === "synced" || sync === "synced")
          ) {
            await requeueAfterEdit(jobs, tx, next, traceId, changedContact);
          } else if (next.completedAt && sync === "error" && !badgePending) {
            await repo.setSync(tx, next.id, { status: "pending" });
            await enqueueSync(jobs, tx, next, traceId);
          }
          // the body and ETag are read in the same transaction as applied / skipped
          return { applied, skipped, row: await loadLead(tx.client, p, params.leadId) };
        });
        const row = out.row;
        if (!row) problem(404, "not_found", "no such lead");
        return json(
          200,
          api.LeadUpdateResult,
          { ...renderLead(p, row), applied: out.applied, skipped: out.skipped },
          { etag: etagOf(row.rep_rev) },
        );
      },
    }),

    defineOp({
      method: "get",
      path: "/v1/leads/{leadId}/consent",
      operationId: "getLeadConsent",
      summary: "Get the consent record of a lead",
      tags: ["leads"],
      action: "lead.read",
      params: LeadParams,
      responses: {
        200: { description: "the consent record (given: false when none was captured)", schema: api.ConsentResource },
        404: { description: "no such lead" },
      },
      async handler({ p, params, json }) {
        const row = await renderOrGone(p, params.leadId);
        const v = consentView(row.consent, row.mkt_ok === true) ?? {
          given: false,
          marketingEmail: null,
          partnerShare: null,
          capturedAt: null,
          noticeVersion: null,
          language: null,
          hasSignature: false,
        };
        return json(200, api.ConsentResource, { leadId: row.id, ...v });
      },
    }),

    defineOp({
      method: "get",
      path: "/v1/leads/{leadId}/sync",
      operationId: "getLeadSync",
      summary: "Get the CRM sync state of a lead",
      tags: ["leads"],
      action: "lead.read",
      params: LeadParams,
      responses: {
        200: { description: "lead status, review reasons and CRM state", schema: api.LeadSyncResource },
        404: { description: "no such lead" },
      },
      async handler({ p, params, json }) {
        const row = await renderOrGone(p, params.leadId);
        return json(200, api.LeadSyncResource, {
          leadId: row.id,
          leadStatus: row.status,
          reviewReasons: row.review_reasons ?? [],
          crm: crmState(p, row),
        });
      },
    }),
  ];
}
