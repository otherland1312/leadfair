// Capture API (SPEC-06, SPEC-08): card extraction, QR parsing, the lead upsert of the web and API
// clients, the lead list, its sync log, the review of held leads, extraction provenance and retries.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { canonical, sha256hex, type Db } from "@leadfair/db";
import { ContactFields, Lead } from "@leadfair/domain";
import { score, validate } from "@leadfair/questionnaire-engine";
import { FakeCrm } from "@leadfair/connector-sdk";
import { ExtractionQueuedError, needsAuthoritativeRerun, parseQr, type Extractor } from "@leadfair/extraction";
import { LLMError, errorCode } from "@leadfair/llm-gateway";
import type { JobRunner } from "@leadfair/jobs";
import { can, inEventScope, ownsOrManages, visibleEvents, type Action } from "@leadfair/policy";
import type { CrmResolver } from "../crm/resolver.ts";
import type { App, Ctx, RouteHelpers } from "../http/index.ts";
import type { RateLimiter } from "../http/ratelimit.ts";
import { enqueueSync, needsExtraction } from "../jobs/pipeline.ts";
import { log } from "../obs/log.ts";
import * as repo from "../repo.ts";
import { stampAbove } from "../sync/clock.ts";
import { stampServerWrite } from "../sync/server-writes.ts";
import { BODY_LIMIT_IMAGE, checkImage } from "./image.ts";

export interface LeadRouteDeps {
  db: Db;
  jobs: JobRunner;
  crm: CrmResolver;
  extractor: Extractor;
  hashSecret: string;
  /** POST /api/extract per principal and tenant */
  extractRate: RateLimiter;
  // @relation(REQ-NF-004, scope=range_start)
  /** total latency budget of POST /api/extract in ms (authoritative 8 s minus margin) */
  extractBudgetMs?: number;
  // @relation(REQ-NF-004, scope=range_end)
  /** max image-only leads waiting for backfill extraction per tenant */
  backfillCap?: number;
}

/** Server-Timing header (W3C) from stage durations; undefined stages are left out. */
export const serverTiming = (t: Record<string, number | undefined>) =>
  Object.entries(t)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k};dur=${v}`)
    .join(", ");

export function registerLeadRoutes(app: App, d: LeadRouteDeps, h: RouteHelpers) {
  const { db, jobs, crm, extractor, hashSecret } = d;
  const { need, body, ctxOf, fail } = h;

  // @relation(REQ-NF-004, scope=range_start)
  // ---------- capture ----------
  // Card photo -> fields: the synchronous fast path (SPEC-08). Haiku within 2.5 s, Sonnet
  // escalation inside the 7.5 s total budget. 202 {status:"queued"} when the fast path times out, is
  // rate-limited or the process is saturated: the client keeps the image on the lead and the backfill
  // job extracts it. Server-Timing carries the stage timings.
  app.post("/api/extract", async (c) => {
    const p = need(c, "extract.run");
    // Per-principal and per-tenant rate limits; the tenant budget is enforced in the gateway.
    const limited = d.extractRate.take(p.tenantId, p.ref);
    if (limited) {
      c.header("retry-after", String(limited));
      return c.json({ error: "rate limited", retryAfterSec: limited }, 429);
    }
    const t0 = performance.now();
    const b = await body(
      c,
      z
        .object({
          image: z.string().max(BODY_LIMIT_IMAGE).optional(),
          ocrText: z.string().max(10_000).optional(),
          ocrConfidence: z.number().min(0).max(1).optional(),
          locale: z.string().max(35).optional(),
          qrText: z.string().max(10_000).optional(),
          leadId: z.uuid().optional(),
        })
        .refine((x) => x.image || x.ocrText?.trim() || x.qrText?.trim(), "image, ocrText or qrText is required"),
    );
    const img = b.image ? checkImage(b.image) : undefined;
    if (typeof img === "string") fail(400, img);
    const { tenant, existing } = await db.read(p.tenantId, async (q) => ({
      tenant: (await repo.getTenant(q, p.tenantId))!,
      existing: b.leadId ? await repo.getLead(q, p.tenantId, b.leadId) : null,
    }));
    // A run may only be attached to a lead the caller can work on.
    if (existing && !can(p, "extract.run", { eventId: existing.eventId }).allow) fail(404, "not found");
    const input = {
      ...(img ? { image: img as { mediaType: "image/jpeg"; base64: string } } : {}),
      ocrText: b.ocrText,
      ocrConfidence: b.ocrConfidence,
      locale: b.locale,
      qrText: b.qrText,
    };
    const hashKey = repo.tenantHashKey(hashSecret, p.tenantId);
    try {
      const r = await extractor.extract(
        input,
        { tenant: { id: p.tenantId, residency: tenant.residency, nonEuOptIn: tenant.nonEuOptIn }, hashKey },
        { sync: true, totalDeadlineMs: d.extractBudgetMs ?? 7_500 },
      );
      const runId = randomUUID();
      await db.command(ctxOf(c, p), (tx) =>
        repo.insertExtractionRun(tx, {
          id: runId,
          leadId: b.leadId,
          trigger: "api",
          result: r,
          hashKey,
          createdBy: p.ref,
        }),
      );
      const total = Math.round(performance.now() - t0);
      c.header(
        "server-timing",
        serverTiming({ fast: r.timings.fastMs, slow: r.timings.slowMs, extract: r.timings.totalMs, total }),
      );
      log("info", "extraction", {
        trigger: "api",
        model: r.model,
        fallback: r.fallbackUsed,
        authoritative: r.authoritative,
        firstUsableMs: r.timings.firstUsableMs,
        extractMs: r.timings.totalMs,
        totalMs: total,
        needsReview: r.needsReview.length,
        costUsd: r.costUsd,
      });
      // keepImage: the slow path did not finish; send the image with the lead so the server re-extracts.
      return c.json({ ...r, runId, status: "done", keepImage: needsAuthoritativeRerun(r) });
    } catch (e) {
      if (e instanceof ExtractionQueuedError) {
        const total = Math.round(performance.now() - t0);
        c.header("server-timing", serverTiming({ total }));
        log("warn", "extraction queued", { trigger: "api", reason: e.reason, totalMs: total });
        return c.json({ status: "queued", reason: e.reason }, 202);
      }
      if (e instanceof LLMError && e.kind === "budget")
        return c.json({ error: "LLM budget of this workspace is used up", requestId: c.get("requestId") }, 429);
      // Generic answer: provider text, route lists and hashes stay in the log.
      log("warn", "extraction failed", { err: errorCode(e) });
      return c.json({ error: "extraction failed", requestId: c.get("requestId") }, 502);
    }
  });
  // @relation(REQ-NF-004, scope=range_end)

  app.post("/api/qr", async (c) => {
    need(c, "extract.run");
    const { text } = await body(c, z.object({ text: z.string().max(10_000).optional() }));
    return c.json(parseQr(text ?? ""));
  });

  // Upsert a lead (idempotent by client UUID). Completed leads are queued for CRM sync.
  app.put("/api/leads/:id", async (c) => {
    const raw = await c.req.json().catch(() => fail(400, "body must be JSON"));
    const parsed = Lead.safeParse({ ...(raw as object), id: c.req.param("id") });
    if (!parsed.success) fail(400, "invalid lead", { issues: parsed.error!.issues });
    const lead = parsed.data!;
    const p = need(c, "lead.capture", { eventId: lead.eventId });
    if (lead.cardImage && typeof checkImage(lead.cardImage) === "string")
      fail(400, "invalid cardImage", { reason: checkImage(lead.cardImage) });
    const contentHash = sha256hex(canonical(lead));
    const traceId = c.get("traceId");
    const result = await db.command(ctxOf(c, p), async (tx) => {
      const ev = await repo.getEvent(tx.client, p.tenantId, lead.eventId);
      if (!ev) fail(400, "unknown event");
      if (lead.completedAt) {
        const v = validate(ev!.questionnaire, lead.answers);
        if (!v.canComplete) fail(422, "required answers missing", { missing: v.missingRequired });
      }
      const lock = await tx.q("select erased_at from lead where tenant_id = $1 and id = $2 for update", [
        p.tenantId,
        lead.id,
      ]);
      // SPEC-24: an erased lead is never written again; the client drops its copy
      if (lock.rows[0]?.erased_at) fail(410, "this lead was erased (data-subject request or retention)");
      const existing = await repo.getLead(tx.client, p.tenantId, lead.id);
      if (existing && !inEventScope(p, existing.eventId)) fail(404, "not found");
      // same ownership rule as the sync write path
      if (existing && !ownsOrManages(p, p.ref, existing.capturedByPrincipal))
        fail(403, "this lead was captured by someone else");
      if (existing && existing.eventId !== lead.eventId) fail(409, "lead belongs to another event");
      const sync = await repo.getSync(tx.client, p.tenantId, lead.id);
      if (sync.status === "synced") return { sync, note: "already synced; edits after sync are not pushed yet" };
      if (existing && existing.contentHash === contentHash) return { sync, note: "unchanged" };
      if (!existing && lead.completedAt && needsExtraction(lead)) {
        // Per-tenant cap on queued backfill extractions.
        const waiting = (
          await tx.q(
            "select count(*)::int as n from lead where tenant_id = $1 and card_image is not null and extraction_attempts = 0 and deleted_at is null and status not in ('synced', 'discarded')",
            [p.tenantId],
          )
        ).rows[0].n as number;
        if (waiting >= (d.backfillCap ?? 500)) fail(429, "too many cards waiting for extraction", { waiting });
      }
      const { created } = await repo.writeLead(tx, lead, {
        status: lead.completedAt ? "captured" : "draft",
        traceId: existing?.traceId ?? traceId,
        contentHash,
        principalRef: p.ref,
      });
      await stampServerWrite(tx, lead, existing?.lead, ev!);
      await repo.setSync(tx, lead.id, { status: "pending" });
      const changed = existing
        ? Object.keys({ ...existing.lead, ...lead }).filter(
            (k) => canonical((existing.lead as any)[k]) !== canonical((lead as any)[k]),
          )
        : Object.keys(lead);
      await tx.audit(created ? "lead.captured" : "lead.updated", "lead", lead.id, {
        eventId: lead.eventId,
        source: lead.source,
        completed: Boolean(lead.completedAt),
        fields: changed.sort(),
      });
      if (lead.completedAt) await enqueueSync(jobs, tx, lead, existing?.traceId ?? traceId);
      return { sync: { status: "pending" } as const, created };
    });
    return c.json({ id: lead.id, ...result });
  });

  app.get("/api/leads", async (c) => {
    const p = need(c, "lead.read");
    const eventId = c.req.query("event");
    if (eventId && (!repo.isUuid(eventId) || !inEventScope(p, eventId))) return c.json([]);
    const { leads, events } = await db.read(p.tenantId, async (q) => ({
      leads: await repo.listLeads(q, p.tenantId, { visible: visibleEvents(p), eventId }),
      events: new Map((await repo.listEvents(q, p.tenantId, visibleEvents(p))).map((e) => [e.id, e])),
    }));
    // booth staff read their own leads, like their devices sync them
    const mine =
      p.kind === "user" && p.role === "booth_staff" ? leads.filter((l) => l.capturedByPrincipal === p.ref) : leads;
    return c.json(
      mine.map((l) => ({
        ...l.lead,
        cardImage: l.lead.cardImage ? "(pending extraction)" : undefined,
        status: l.status,
        traceId: l.traceId,
        score: events.get(l.eventId) ? score(events.get(l.eventId)!.questionnaire, l.lead) : null,
        // CRM error text is for the error queue (sync.read); everyone else gets a generic reason
        sync:
          l.sync.status === "error" && !can(p, "sync.read", { eventId: l.eventId }).allow
            ? { ...l.sync, reason: "the CRM did not accept this lead yet; an admin can see the details" }
            : l.sync,
      })),
    );
  });

  // Lead lookup for log/retry: 404 when invisible (other tenant via RLS, or outside event scope).
  async function visibleLead(c: Ctx, action: Action) {
    const p = need(c, action);
    const id = c.req.param("id") ?? "";
    const row = await db.read(p.tenantId, (q) => repo.getLead(q, p.tenantId, id));
    if (!row || !can(p, action, { eventId: row.eventId }).allow) fail(404, "not found");
    return { p, row: row! };
  }

  app.get("/api/leads/:id/log", async (c) => {
    const { p, row } = await visibleLead(c, "lead.read");
    return c.json(await db.read(p.tenantId, (q) => repo.attempts(q, p.tenantId, row.lead.id)));
  });

  // @relation(REQ-F-071, scope=range_start)
  // minimal: a reviewer releases a held lead to the CRM, optionally with corrected
  // contact fields, or discards it. Held leads have status needs_review and their reasons.
  app.post("/api/leads/:id/review", async (c) => {
    // Same roles as the review queue (review.decide: owner, admin, event_manager, reviewer).
    const { p, row } = await visibleLead(c, "review.decide");
    const b = await body(c, LeadReviewBody);
    if (row.status !== "needs_review") fail(409, "lead is not held for review");
    const out = await db.command(ctxOf(c, p), async (tx) => {
      if (b.action === "discard") {
        await tx.q(
          "update lead set status = 'discarded', review_reasons = '{}', card_image = null, card_image_sealed = null, ocr_text = null, updated_at = now() where tenant_id = $1 and id = $2",
          [p.tenantId, row.lead.id],
        );
        await tx.audit("lead.review_discarded", "lead", row.lead.id, { reasons: row.reviewReasons });
        return { status: "discarded" };
      }
      const contact = b.contact ?? row.lead.contact;
      // A reviewer's correction is a person's write: its field clocks order after every clock on
      // the row, so a delayed device upload of an older value cannot undo it (ADR-003, device clocks).
      const cur = (
        await tx.q("select contact, field_hlc from lead where tenant_id = $1 and id = $2 for update", [
          p.tenantId,
          row.lead.id,
        ])
      ).rows[0];
      const corrected = Object.keys({ ...(cur?.contact ?? {}), ...contact }).filter(
        (k) => ((cur?.contact ?? {})[k] ?? "") !== ((contact as Record<string, string | undefined>)[k] ?? ""),
      );
      const stamp = stampAbove(cur?.field_hlc ?? {});
      const stamps = Object.fromEntries(corrected.map((k) => [`contact.${k}`, stamp]));
      await tx.q(
        "update lead set status = 'reviewed', contact = $3, field_hlc = field_hlc || $4::jsonb, review_reasons = '{}', updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
        [p.tenantId, row.lead.id, contact, JSON.stringify(stamps)],
      );
      await tx.audit("lead.review_approved", "lead", row.lead.id, {
        reasons: row.reviewReasons,
        corrected: Object.keys(b.contact ?? {}).sort(),
      });
      await enqueueSync(jobs, tx, { ...row.lead, contact }, row.traceId, { reviewed: true });
      return { status: "reviewed" };
    });
    return c.json(out);
  });
  // @relation(REQ-F-071, scope=range_end)

  // @relation(REQ-NF-060, scope=range_start)
  // Provenance + confidence of every AI-filled field (model, provider route, region,
  // prompt version, confidence), per extraction run. No field values are stored here.
  app.get("/api/leads/:id/extraction", async (c) => {
    const { p, row } = await visibleLead(c, "lead.read");
    return c.json(await db.read(p.tenantId, (q) => repo.extractionRuns(q, p.tenantId, row.lead.id)));
  });
  // @relation(REQ-NF-060, scope=range_end)

  app.post("/api/leads/:id/retry", async (c) => {
    const { p, row } = await visibleLead(c, "lead.sync_retry");
    const sync = await db.command(ctxOf(c, p), async (tx) => {
      const s = await repo.getSync(tx.client, p.tenantId, row.lead.id);
      if (s.status === "synced") return s;
      if (!row.lead.completedAt) fail(409, "lead is not completed");
      await repo.setSync(tx, row.lead.id, { status: "pending" });
      await tx.audit("lead.sync_retried", "lead", row.lead.id, { previous: s.status });
      await enqueueSync(jobs, tx, row.lead, row.traceId);
      return { status: "pending" as const };
    });
    return c.json({ id: row.lead.id, sync });
  });

  // Demo only: inspect this tenant's fake CRM
  app.get("/api/crm", (c) => {
    const p = need(c, "crm.inspect");
    const conn = crm.forTenant(p.tenantId);
    return conn instanceof FakeCrm
      ? c.json({
          contacts: Object.fromEntries(conn.contacts),
          companies: Object.fromEntries(conn.companies),
          notes: conn.notes,
        })
      : c.json({ error: "real CRM connected; look in the CRM" }, 404);
  });
}

/** POST /api/leads/:id/review; also validates and documents the /v1 review endpoint */
export const LeadReviewBody = z.object({ action: z.enum(["approve", "discard"]), contact: ContactFields.optional() });
