// @relation(US-346, scope=file)
// follow-up mail draft from the conversation. leadfair drafts, the owner sends from their own mailbox:
// no mailbox permission (no Graph Mail.ReadWrite, no Gmail scope), nothing is ever sent by leadfair.
//   GET  /api/leads/:id/drafts                      the conversation's drafts (newest first) + recipient + defaults
//   POST /api/leads/:id/drafts {language?, shorter?, formal?, address?}
//                                                   writes a draft (followup.draft, EU route, tenant budget): grounding
//                                                   check + UWG guard, stored as "AI draft" (model, route, region,
//                                                   prompt version, time), audited; 409 llm_budget when the budget is used up
//   POST /api/leads/:id/drafts/:draftId/sent {lang?, subject?, body?}
//                                                   the user sent it from their own mailbox: a team note entry
//                                                   "Follow-up sent (from own mailbox)", once per draft; the edited
//                                                   subject / body are kept as what was sent
// Consent is re-checked whenever a stored draft is read or marked sent: a draft written
// under confirmed marketing consent is `stale` once the consent is gone (no compose / copy in the console, 409 on sent).
// Cap: 30 drafts per conversation and day, reserved atomically before the model call (followup_draft_quota).
//   GET  /api/workspace/draft-settings              {aiNote}: append an "AI-assisted" line to drafts (default off; the
//   PUT  /api/workspace/draft-settings {aiNote}     AI Act Art. 50(2) lawyer opinion sets it, owners / admins)
// Who: draft.create for the event AND (owner of the conversation, its capturer, or lead.update for the event).
// The compose links (Outlook web, Gmail, mailto, copy) are built by the console from the text the user edited
// (apps/console/src/drafts/compose.ts); the recipient is always the conversation's address, never model output.
import { z } from "zod";
import type { Db, Queryable } from "@leadfair/db";
import { can } from "@leadfair/policy";
import { LLMError, ResidencyError } from "@leadfair/llm-gateway";
import { encodeHlc, uuidv7 } from "@leadfair/sync-core";
import type { Principal } from "../auth/principal.ts";
import * as repo from "../repo.ts";
import { log } from "../obs/log.ts";
import { DraftConfigError, DraftModelError, makeDraftWriter, type DraftWriter } from "./model.ts";
import { loadLead, loadRecord, marketingState } from "./record.ts";
import { DRAFT_LANGUAGES, type DraftLang, type DraftOptions } from "./types.ts";
import type { App, Ctx } from "../http/index.ts";

type Status = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 502 | 503;
export interface DraftHelpers {
  need: (c: Ctx, action: any, resource?: { eventId?: string }) => Principal;
  body: <T extends z.ZodType>(c: Ctx, schema: T) => Promise<z.infer<T>>;
  fail: (status: Status, error: string, extra?: Record<string, unknown>) => never;
  ctxOf: (c: Ctx, p: Principal) => { tenantId: string; actor: Principal["actor"]; requestId: string };
}

export const DraftBody = z
  .object({
    language: z.enum(DRAFT_LANGUAGES).optional(),
    shorter: z.boolean().optional(),
    formal: z.boolean().optional(),
    address: z.enum(["sie", "du"]).nullable().optional(),
  })
  .strict();
export const SentBody = z
  .object({
    lang: z.enum(["de", "en"]).optional(),
    subject: z.string().max(300).optional(),
    body: z.string().max(8000).optional(),
  })
  .strict();
export const DraftSettingsBody = z.object({ aiNote: z.boolean() }).strict();

/** cost guard on top of the tenant budget: drafts per conversation and day */
export const MAX_DRAFTS_PER_LEAD_DAY = 30;

export const SENT_NOTE: Record<"de" | "en", string> = {
  de: "Follow-up gesendet (aus dem eigenen Postfach)",
  en: "Follow-up sent (from own mailbox)",
};
export const AI_NOTE: Record<DraftLang, string> = {
  de: "Diese E-Mail wurde mit KI-Unterstützung entworfen und von mir geprüft.",
  en: "This e-mail was drafted with AI assistance and reviewed by me.",
  fr: "Cet e-mail a été rédigé avec l'aide de l'IA et relu par moi.",
  it: "Questa e-mail è stata redatta con il supporto dell'IA e verificata da me.",
  es: "Este correo se redactó con ayuda de IA y lo he revisado.",
  nl: "Deze e-mail is opgesteld met hulp van AI en door mij gecontroleerd.",
};
export const BUDGET_TEXT =
  "The workspace's AI budget for this month is used up. Drafts are available again next month, or an owner raises the budget.";

const userOf = (p: Principal) => (/^user:[0-9a-f-]{36}$/.test(p.ref) ? p.ref.slice(5) : null);

export async function draftAiNote(q: Queryable, tenantId: string): Promise<boolean> {
  return (
    (
      await q.query("select coalesce((settings ->> 'draftAiNote')::boolean, false) as v from tenant where id = $1", [
        tenantId,
      ])
    ).rows[0]?.v === true
  );
}

function draftOut(r: any, currentMarketing?: "confirmed" | "requested_only") {
  return {
    id: r.id as string,
    createdAt: new Date(r.created_at).toISOString(),
    model: r.model as string,
    route: r.route as string,
    region: r.region as string,
    promptVersion: r.prompt_version as string,
    language: r.language as DraftLang,
    options: r.options,
    marketing: r.marketing as "confirmed" | "requested_only",
    subject: r.subject as string,
    body: r.body as string,
    review: r.segments,
    flagged: r.flagged as number,
    withheld: r.withheld as number,
    sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : null,
    sentSubject: (r.sent_subject as string | null) ?? null,
    sentBody: (r.sent_body as string | null) ?? null,
    // written under confirmed marketing consent that is gone now: may hold an offer the visitor no longer agreed to
    stale: currentMarketing !== undefined && r.marketing === "confirmed" && currentMarketing !== "confirmed",
  };
}

export function registerDraftRoutes(app: App, d: { db: Db; writer?: DraftWriter }, h: DraftHelpers) {
  const { db } = d;
  const { need, body, fail, ctxOf } = h;
  // built when the app starts: a configuration that cannot serve drafts is logged once at startup and every
  // draft request answers 503 drafts_unavailable (the rest of the API keeps running)
  let writer: DraftWriter | null = d.writer ?? null;
  let configError: string | null = null;
  if (!writer) {
    try {
      writer = makeDraftWriter(db);
    } catch (e) {
      if (!(e instanceof DraftConfigError)) throw e;
      configError = e.message;
      log("warn", "follow-up drafts unavailable", { reason: e.message });
    }
  }

  /** the conversation, if this person may draft for it */
  async function access(c: Ctx) {
    const p = need(c, "draft.create");
    const id = c.req.param("id")!;
    if (!repo.isUuid(id)) fail(404, "not found");
    const l = await db.read(p.tenantId, (q) => loadLead(q, p.tenantId, id));
    if (!l || l.erased || l.deleted || !can(p, "draft.create", { eventId: l.eventId }).allow) fail(404, "not found");
    const uid = userOf(p);
    if (!uid) fail(403, "forbidden", { reason: "drafts are written for a person" });
    const mayEdit =
      l!.ownerUserId === uid ||
      l!.capturedByPrincipal === p.ref ||
      can(p, "lead.update", { eventId: l!.eventId }).allow;
    if (!mayEdit)
      fail(403, "forbidden", {
        reason: "only the conversation's owner, its capturer or someone who may edit it drafts a follow-up",
      });
    return { p, l: l!, uid: uid! };
  }

  app.get("/api/leads/:id/drafts", async (c) => {
    const { p, l, uid } = await access(c);
    const out = await db.read(p.tenantId, async (q) => {
      const rec = await loadRecord(q, p.tenantId, l.id, uid, p.label || "");
      const rows = (
        await q.query(
          "select * from followup_draft where tenant_id = $1 and lead_id = $2 order by created_at desc limit 10",
          [p.tenantId, l.id],
        )
      ).rows;
      const lastSent =
        (
          await q.query("select max(sent_at) as t from followup_draft where tenant_id = $1 and lead_id = $2", [
            p.tenantId,
            l.id,
          ])
        ).rows[0]?.t ?? null;
      return {
        rec,
        rows,
        lastSent,
        state: await marketingState(q, p.tenantId, l.id),
        aiNote: await draftAiNote(q, p.tenantId),
      };
    });
    return c.json({
      canCreate: configError === null,
      recipient: l.email,
      language: out.rec.language,
      marketing: out.rec.marketing,
      marketingState: out.state,
      lastSentAt: out.lastSent ? new Date(out.lastSent).toISOString() : null,
      aiNote: out.aiNote,
      drafts: out.rows.map((r) => draftOut(r, out.rec.marketing)),
    });
  });

  app.post("/api/leads/:id/drafts", async (c) => {
    const { p, l, uid } = await access(c);
    const b = await body(c, DraftBody);
    if (!writer)
      fail(503, "drafts_unavailable", { message: "AI drafts are not available right now. Write this mail yourself." });
    // the daily cap, reserved atomically before the model call: parallel requests cannot pass it
    const slot = await db.command(
      ctxOf(c, p),
      async (tx) =>
        (
          await tx.q(
            `insert into followup_draft_quota (tenant_id, lead_id, day, n) values ($1, $2, current_date, 1)
           on conflict (tenant_id, lead_id, day) do update set n = followup_draft_quota.n + 1 where followup_draft_quota.n < $3 returning n`,
            [p.tenantId, l.id, MAX_DRAFTS_PER_LEAD_DAY],
          )
        ).rows[0],
    );
    if (!slot)
      fail(429, "too_many_drafts", { message: `At most ${MAX_DRAFTS_PER_LEAD_DAY} drafts per conversation and day.` });
    const pre = await db.read(p.tenantId, async (q) => ({
      rec: await loadRecord(q, p.tenantId, l.id, uid, p.label || ""),
      tenant: (await repo.getTenant(q, p.tenantId))!,
      aiNote: await draftAiNote(q, p.tenantId),
    }));
    const language = b.language ?? pre.rec.language;
    const o: DraftOptions = {
      language,
      shorter: b.shorter ?? false,
      formal: b.formal ?? false,
      address: language === "de" ? (b.address ?? "sie") : null,
    };
    let res;
    try {
      res = await writer!.write(pre.rec, o, {
        id: p.tenantId,
        residency: pre.tenant.residency,
        nonEuOptIn: pre.tenant.nonEuOptIn,
      });
    } catch (e) {
      if (e instanceof LLMError && e.kind === "budget") fail(409, "llm_budget", { message: BUDGET_TEXT });
      if (e instanceof ResidencyError)
        fail(503, "no_eu_route", { message: "No EU model route is available for drafts right now." });
      if (e instanceof DraftModelError)
        fail(502, "draft_failed", { message: "The draft could not be written. Try again." });
      if (e instanceof LLMError) {
        log("warn", "draft llm error", { kind: e.kind, status: e.status ?? null });
        fail(503, "llm_unavailable", { message: "The AI service is busy. Try again in a moment." });
      }
      throw e;
    }
    const kept = pre.aiNote ? `${res.draft.body}\n\n${AI_NOTE[language]}` : res.draft.body;
    const review = {
      mode: res.draft.mode ?? (pre.rec.marketing === "confirmed" ? "free" : "reply"),
      subjectReplaced: res.draft.subjectReplaced,
      paragraphs: res.draft.paragraphs,
      aiNote: pre.aiNote,
    };
    const row = await db.command(ctxOf(c, p), async (tx) => {
      const r = (
        await tx.q(
          `insert into followup_draft (tenant_id, lead_id, created_by, created_by_user_id, model, route, region, prompt_version, language, options, marketing, subject, body, segments, flagged, withheld)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) returning *`,
          [
            p.tenantId,
            l.id,
            p.ref,
            uid,
            res.model,
            res.route,
            res.region,
            res.promptVersion,
            language,
            o,
            pre.rec.marketing,
            res.draft.subject,
            kept.slice(0, 8000),
            JSON.stringify(review),
            res.draft.flagged,
            res.withheld,
          ],
        )
      ).rows[0];
      // ids, model and counts only: the text stays in followup_draft (deleted with the conversation)
      await tx.audit("draft.created", "lead", l.id, {
        draftId: r.id,
        model: res.model,
        route: res.route,
        region: res.region,
        promptVersion: res.promptVersion,
        language,
        marketing: pre.rec.marketing,
        flagged: res.draft.flagged,
        withheld: res.withheld,
      });
      // race: the consent may have gone while the model wrote; re-read it in the storing transaction, so a draft
      // written under confirmed consent comes back stale (no compose / copy; /sent answers 409)
      const now =
        (await tx.q("select lead_marketing_permission($1, $2) as ok", [p.tenantId, l.id])).rows[0]?.ok === true;
      return { r, now: now ? ("confirmed" as const) : ("requested_only" as const) };
    });
    return c.json(draftOut(row.r, row.now), 201);
  });

  app.post("/api/leads/:id/drafts/:draftId/sent", async (c) => {
    const { p, l, uid } = await access(c);
    const draftId = c.req.param("draftId")!;
    if (!repo.isUuid(draftId)) fail(404, "not found");
    const b = await body(c, SentBody);
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const r = (
        await tx.q("select * from followup_draft where tenant_id = $1 and id = $2 and lead_id = $3 for update", [
          p.tenantId,
          draftId,
          l.id,
        ])
      ).rows[0];
      if (!r) fail(404, "not found");
      if (r.sent_at) return { row: r, noteId: r.sent_note_id as string | null, replay: true };
      // consent re-check: a draft written under confirmed consent cannot be marked sent once it is gone
      const now =
        (await tx.q("select lead_marketing_permission($1, $2) as ok", [p.tenantId, l.id])).rows[0]?.ok === true;
      if (r.marketing === "confirmed" && !now)
        fail(409, "consent_changed", {
          message: "The visitor's marketing consent changed after this draft was written. Write the draft again.",
        });
      const label =
        (await tx.q("select coalesce(display_name, email) as l from app_user where id = $1", [uid])).rows[0]?.l ??
        p.label ??
        "member";
      const noteId = uuidv7();
      const hlc = encodeHlc({ wall: Date.now(), counter: 0, node: "server" });
      await tx.q(
        `insert into note_entry (tenant_id, id, lead_id, author_principal, author_user_id, author_label, body, created_at, hlc, field_hlc, version, visibility)
         values ($1, $2, $3, $4, $5, left($6, 200), $7, now(), $8, $9, 1, 'team')`,
        [
          p.tenantId,
          noteId,
          l.id,
          p.ref,
          uid,
          String(label),
          SENT_NOTE[b.lang ?? "en"],
          hlc,
          { leadId: hlc, createdAt: hlc, body: hlc },
        ],
      );
      const u = (
        await tx.q(
          "update followup_draft set sent_at = now(), sent_by = $3, sent_note_id = $4, sent_subject = $5, sent_body = $6 where tenant_id = $1 and id = $2 returning *",
          [
            p.tenantId,
            draftId,
            p.ref,
            noteId,
            b.subject
              ?.replace(/[\r\n]+/g, " ")
              .trim()
              .slice(0, 300) ?? null,
            b.body ?? null,
          ],
        )
      ).rows[0];
      await tx.audit("draft.marked_sent", "lead", l.id, { draftId, noteId });
      await tx.audit("note.added", "note_entry", noteId, { via: "draft_sent", leadId: l.id });
      return { row: u, noteId, replay: false };
    });
    return c.json({ draft: draftOut(out.row, out.row.marketing), noteId: out.noteId, replayed: out.replay });
  });

  app.get("/api/workspace/draft-settings", async (c) => {
    const p = need(c, "draft.create");
    return c.json({ aiNote: await db.read(p.tenantId, (q) => draftAiNote(q, p.tenantId)) });
  });

  app.put("/api/workspace/draft-settings", async (c) => {
    const p = need(c, "member.manage");
    const b = await body(c, DraftSettingsBody);
    await db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        "update tenant set settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('draftAiNote', $2::boolean) where id = $1",
        [p.tenantId, b.aiNote],
      );
      await tx.audit("workspace.draft_settings", "tenant", p.tenantId, { aiNote: b.aiNote });
    });
    return c.json({ aiNote: b.aiNote });
  });
}
