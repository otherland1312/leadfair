// @relation(REQ-F-050, REQ-F-052, scope=file)
// Follow-up API + job (SPEC-23 MVP). A send is blocked without a valid marketing
// consent (409), before the visitor confirmed the double opt-in (409 `doi_pending`),
// for suppressed (erased / unsubscribed / bounced) addresses, without a paid licence or from a
// brand-new workspace (403), without a verified sending domain (409 `domain_unverified`), and over
// the caps (429); everything is re-checked when the job sends. Messages go through the MailProvider
// seam from the tenant's domain (DKIM); each send is idempotent per client key.
import { createHash, randomUUID } from "node:crypto";
import { redactText } from "@leadfair/connector-sdk";
import { visibleEvents } from "@leadfair/policy";
import { DEFAULT_NOTICE_VERSION } from "../privacy/notices.ts";
import { z } from "zod";
import type { Db, Queryable } from "@leadfair/db";
import type { JobPayload, JobRunner } from "@leadfair/jobs";
import { can, ownsOrManages } from "@leadfair/policy";
import { als, log } from "../obs/log.ts";
import * as repo from "../repo.ts";
import { fail, uuidParam, type App, type RouteHelpers, type Ctx } from "../http/index.ts";
import { subjectHash } from "../privacy/erasure.ts";
import { MailProviderError, type MailProvider } from "./mail.ts";
import { registerMailJobs, registerMailRoutes } from "../mail/index.ts";
import { activeSender, mailDomainConfig } from "../mail/domains.ts";
import { BLOCK_STATUS, capBlock, newWorkspaceDays, workspaceBlock, type MailLimits } from "../mail/gate.ts";
import { queueCrmConsent } from "../mail/doi.ts";
import {
  acceptLang,
  esc,
  maskEmail,
  parseUnsubscribe,
  PUBLIC_HEADERS,
  publicPage,
  unsubscribeToken,
} from "../mail/tokens.ts";
import type { CrmResolver } from "../crm/resolver.ts";
import { defaultTemplate, FollowUpTemplate, PLACEHOLDER_KEYS, render, selectVariant } from "./template.ts";
import { brandHeader, mailHeaderImg, pageHeaderImg, type BrandHeader } from "../branding/routes.ts";

export const JOB_EMAIL_SEND = "email.send";
const MAX_ASSET = 2 * 1024 * 1024;
export interface FollowUpLimits {
  dailyCapPerTenant: number;
  perRecipientPer24h: number;
  // @relation(US-343, scope=range_start)
  /** No mail from a workspace younger than this (default: newWorkspaceDays() of mail/gate.ts) */
  newWorkspaceDays?: number;
  // @relation(US-343, scope=range_end)
  /** hosted edition: mail only for events with a paid licence (default true) */
  requirePaidLicence?: boolean;
}

export interface FollowUpDeps {
  db: Db;
  jobs: JobRunner;
  hashSecret: string;
  /** seals the DKIM keys of sending domains (the `dkim` subkey of keys.ts) */
  dkimKey: Buffer;
  mail: MailProvider;
  /** envelope sender (MAIL_FROM_ADDRESS); the template sets the display name and reply-to */
  fromAddress: string;
  /** public origin for the unsubscribe links, e.g. https://app.leadfair.example */
  publicUrl: string;
  /** (catalogue.followUp) */
  limits: FollowUpLimits;
  /** CRM consent field updates (set by registerServiceJobs) */
  crm?: CrmResolver;
}
const mailLimits = (l: FollowUpLimits): MailLimits => {
  const requirePaidLicence = l.requirePaidLicence ?? true;
  return {
    dailyCapPerTenant: l.dailyCapPerTenant,
    perRecipientPer24h: l.perRecipientPer24h,
    requirePaidLicence,
    newWorkspaceDays: l.newWorkspaceDays ?? newWorkspaceDays(requirePaidLicence),
  };
};
const mailDeps = (d: FollowUpDeps) => ({
  db: d.db,
  jobs: d.jobs,
  hashSecret: d.hashSecret,
  dkimKey: d.dkimKey,
  mail: d.mail,
  publicUrl: d.publicUrl,
  limits: mailLimits(d.limits),
  ...(d.crm ? { crm: d.crm } : {}),
  domains: mailDomainConfig(),
});

export type BlockReason =
  | "no_email"
  | "no_consent"
  | "consent_withdrawn"
  | "suppressed"
  | "unknown_notice"
  | "consent_not_at_capture"
  | "doi_pending"
  | "no_paid_licence"
  | "workspace_too_new"
  | "domain_unverified";

// @relation(REQ-F-052, US-343, US-119, scope=range_start)
/**
 * (+ SPEC-23 "sends only with a valid legal basis": prior consent for marketing e-mail).
 * Only consent with evidence counts: given in the booth while the lead was being
 * captured (not added by a later edit), on a notice version that exists; and the event has a paid
 * licence (no free tenant sends marketing mail through the platform).
 * The evidence is the booth consent (spoken or on the
 * visitor screen; a signature is optional extra evidence) PLUS the visitor's double opt-in click.
 * no mail from a brand-new workspace or without a verified sending domain.
 */
export async function followUpBlock(
  q: Queryable,
  tenantId: string,
  leadId: string,
  lead: { eventId?: string; contact: { email?: string }; consent?: { marketingEmail?: boolean } },
  hashKey: string,
  limits: Pick<MailLimits, "newWorkspaceDays" | "requirePaidLicence"> = mailLimits({
    dailyCapPerTenant: 0,
    perRecipientPer24h: 0,
  }),
): Promise<BlockReason | null> {
  const email = lead.contact.email?.trim();
  if (!email || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) return "no_email";
  const rec = (
    await q.query(
      "select withdrawn_at, method, notice_id, notice_version, at_capture, doi_status, doi_recipient_hash from consent_record where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'",
      [tenantId, leadId],
    )
  ).rows[0];
  if (rec?.withdrawn_at) return "consent_withdrawn";
  if (lead.consent?.marketingEmail !== true || !rec) return "no_consent";
  const sup = await q.query("select 1 from suppression where tenant_id = $1 and subject_hash = $2", [
    tenantId,
    subjectHash(hashKey, "email", email),
  ]);
  if (sup.rowCount) return "suppressed";
  if (!rec.notice_id && rec.notice_version !== DEFAULT_NOTICE_VERSION) return "unknown_notice";
  if (!rec.at_capture) return "consent_not_at_capture";
  // the workspace gate first: an unpaid / new / domain-less workspace cannot even send the DOI
  const ev = (await q.query("select event_id from lead where tenant_id = $1 and id = $2", [tenantId, leadId])).rows[0];
  const wb = ev ? await workspaceBlock(q, tenantId, ev.event_id, limits) : "no_paid_licence";
  if (wb) return wb;
  // the confirmation counts for the address it was sent to and confirmed from, nothing else
  if (rec.doi_status !== "confirmed" || rec.doi_recipient_hash !== subjectHash(hashKey, "email", email))
    return "doi_pending";
  return null;
}
// @relation(REQ-F-052, US-343, US-119, scope=range_end)

const BLOCK_TEXT: Record<BlockReason, string> = {
  no_email: "the lead has no valid e-mail address",
  no_consent: "a follow-up needs the visitor's marketing consent",
  consent_withdrawn: "the visitor withdrew the marketing consent",
  suppressed: "this address unsubscribed, bounced or was erased",
  unknown_notice: "the consent names a notice version that does not exist",
  consent_not_at_capture: "the consent was added after the capture; only consent given in the booth counts",
  doi_pending: "the visitor has not confirmed the double opt-in e-mail yet",
  no_paid_licence: "follow-up e-mail needs a paid licence for this event",
  workspace_too_new: "a new workspace can send e-mail after its first days",
  domain_unverified: "set up and verify the sending domain first (Privacy > Sending domain)",
};

/** provider texts often echo the recipient: addresses and secrets never reach the audit log or job errors */
export const redactMailError = (s: string) =>
  redactText(s.replace(/[^\s<>()"',;:]+@[^\s<>()"',;:]+/g, "<address>")).slice(0, 300);

export { unsubscribeToken };

const MAGIC: Record<string, (b: Buffer) => boolean> = {
  "application/pdf": (b) => b.subarray(0, 5).toString("latin1") === "%PDF-",
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
};

export function registerFollowUpRoutes(app: App, d: FollowUpDeps, h: RouteHelpers) {
  const { db, jobs } = d;
  const { need, body, ctxOf } = h;
  const hashKey = (t: string) => repo.tenantHashKey(d.hashSecret, t);
  registerMailRoutes(app, mailDeps(d), h);

  async function eventFor(c: Ctx, action: "followup.manage") {
    const p = need(c, action);
    const id = uuidParam(c, "id");
    if (!can(p, action, { eventId: id }).allow) fail(404, "not found");
    const ev = await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, id));
    if (!ev) fail(404, "not found");
    return { p, ev: ev! };
  }

  app.get("/api/events/:id/follow-up-template", async (c) => {
    const { p, ev } = await eventFor(c, "followup.manage");
    const r = (
      await db.read(p.tenantId, (q) =>
        q.query("select doc, version, updated_at from email_template where tenant_id = $1 and event_id = $2", [
          p.tenantId,
          ev.id,
        ]),
      )
    ).rows[0];
    const company = (await db.read(p.tenantId, (q) => q.query("select name from tenant where id = $1", [p.tenantId])))
      .rows[0]?.name as string;
    return c.json({
      template: r?.doc ?? null,
      defaultTemplate: defaultTemplate(company, ev.name),
      version: r?.version ?? 0,
      updatedAt: r?.updated_at ?? null,
      placeholders: PLACEHOLDER_KEYS,
      questions: ev.questionnaire.questions.map((q) => ({
        id: q.id,
        label: q.label,
        type: q.type,
        options: q.options ?? [],
      })),
    });
  });

  app.put("/api/events/:id/follow-up-template", async (c) => {
    const { p, ev } = await eventFor(c, "followup.manage");
    const b = await body(c, FollowUpTemplateBody);
    const qids = new Set(ev.questionnaire.questions.map((q) => q.id));
    const unknown = [
      ...b.template.variants.flatMap((v) => v.when ?? []),
      ...b.template.attachments.flatMap((a) => a.when ?? []),
    ]
      .map((c2) => c2.question)
      .filter((x) => !qids.has(x));
    if (unknown.length)
      fail(422, "conditions name questions this event does not have", { questions: [...new Set(unknown)] });
    // visitors must see the company as the sender, not the fair (looks like the organiser or phishing)
    if (b.template.fromName.trim().toLowerCase() === ev.name.trim().toLowerCase())
      fail(422, "from_name_is_event", { message: "Use your company name as the sender name, not the event name" });
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const ids = b.template.attachments.map((a) => a.assetId);
      if (ids.length) {
        const n = (
          await tx.q(
            "select count(*)::int as n from email_asset where tenant_id = $1 and id = any($2::uuid[]) and ($3::text is null or created_by = $3)",
            [p.tenantId, [...new Set(ids)], ownAssetsOnly(p)],
          )
        ).rows[0].n;
        if (n !== new Set(ids).size) fail(422, "unknown attachment asset");
      }
      // replies go to a person of this workspace, never to an arbitrary address
      if (b.template.replyTo) {
        const m = (
          await tx.q(
            "select 1 from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and lower(u.email) = lower($2)",
            [p.tenantId, b.template.replyTo],
          )
        ).rowCount;
        if (!m) fail(422, "replyTo must be the e-mail address of a member of this workspace");
      }
      const cur = (
        await tx.q("select version from email_template where tenant_id = $1 and event_id = $2 for update", [
          p.tenantId,
          ev.id,
        ])
      ).rows[0];
      if ((cur?.version ?? 0) !== b.version)
        fail(409, "the template changed meanwhile; reload", { version: cur?.version ?? 0 });
      const version = (cur?.version ?? 0) + 1;
      await tx.q(
        `insert into email_template (tenant_id, event_id, doc, version, updated_by) values ($1, $2, $3, $4, $5)
         on conflict (tenant_id, event_id) do update set doc = excluded.doc, version = excluded.version, updated_by = excluded.updated_by, updated_at = now()`,
        [p.tenantId, ev.id, b.template, version, p.ref],
      );
      await tx.audit("followup.template_saved", "event", ev.id, {
        version,
        variants: b.template.variants.map((v) => `${v.key}:${v.language}`),
        attachments: ids.length,
      });
      return { version };
    });
    return c.json(out);
  });

  // an event-scoped manager works with the attachments they uploaded; owners/admins see all
  const ownAssetsOnly = (p: ReturnType<typeof need>) => (visibleEvents(p) === null ? null : p.ref);
  app.get("/api/email-assets", async (c) => {
    const p = need(c, "followup.manage");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select id, filename, content_type, size, created_at from email_asset where tenant_id = $1 and ($2::text is null or created_by = $2) order by created_at desc limit 200",
        [p.tenantId, ownAssetsOnly(p)],
      ),
    );
    return c.json(
      r.rows.map((x) => ({
        id: x.id,
        filename: x.filename,
        contentType: x.content_type,
        size: x.size,
        createdAt: x.created_at,
      })),
    );
  });

  app.post("/api/email-assets", async (c) => {
    const p = need(c, "followup.manage");
    const b = await body(c, EmailAssetBody);
    const bytes = Buffer.from(b.dataBase64, "base64");
    if (!bytes.length || bytes.length > MAX_ASSET) fail(413, "attachments are limited to 2 MB");
    if (!MAGIC[b.contentType]!(bytes)) fail(400, "file content does not match its type");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const id = await db.command(ctxOf(c, p), async (tx) => {
      const row = (
        await tx.q(
          "insert into email_asset (tenant_id, filename, content_type, bytes, size, sha256, created_by) values ($1, $2, $3, $4, $5, $6, $7) returning id",
          [p.tenantId, b.filename, b.contentType, bytes, bytes.length, sha, p.ref],
        )
      ).rows[0];
      await tx.audit("followup.asset_uploaded", "email_asset", row.id, {
        filename: b.filename,
        size: bytes.length,
        sha256: sha,
      });
      return row.id as string;
    });
    return c.json({ id, filename: b.filename, contentType: b.contentType, size: bytes.length }, 201);
  });

  app.delete("/api/email-assets/:id", async (c) => {
    const p = need(c, "followup.manage");
    const id = uuidParam(c, "id");
    const n = await db.command(ctxOf(c, p), async (tx) => {
      if (
        !(
          await tx.q(
            "select 1 from email_asset where tenant_id = $1 and id = $2 and ($3::text is null or created_by = $3)",
            [p.tenantId, id, ownAssetsOnly(p)],
          )
        ).rowCount
      )
        fail(404, "not found");
      const used = (
        await tx.q(
          "select event_id from email_template where tenant_id = $1 and doc -> 'attachments' @> $2::jsonb limit 1",
          [p.tenantId, JSON.stringify([{ assetId: id }])],
        )
      ).rows[0];
      if (used) fail(409, "the attachment is used by a template", { eventId: used.event_id });
      const r = await tx.q("delete from email_asset where tenant_id = $1 and id = $2", [p.tenantId, id]);
      if (r.rowCount) await tx.audit("followup.asset_deleted", "email_asset", id, {});
      return r.rowCount ?? 0;
    });
    if (!n) fail(404, "not found");
    return c.json({ id, deleted: true });
  });

  // @relation(US-404, scope=range_start)
  // ---------- one-click unsubscribe (RFC 8058), public, outside /api; ----------
  // The page speaks the language of the mail (switchable), names the sender and the masked address;
  // one click withdraws the marketing consent, suppresses the address, blocks every further send and
  // queues the CRM consent field update. It works from mail_ref, so retention of the mail copy
  // (email_message) does not disable it.
  const U = {
    de: {
      invalidT: "Link ungültig",
      invalid: "Dieser Abmeldelink ist unvollständig oder verändert. Bitte öffnen Sie den Link direkt aus der E-Mail.",
      askT: "Abmelden",
      ask: (co: string, a: string) => `Keine E-Mails mehr von ${co} an ${a}?`,
      button: "Abmelden",
      doneT: "Abgemeldet",
      done: (co: string, a: string) =>
        `Sie erhalten keine E-Mails mehr von ${co} an ${a}. Ihre Einwilligung ist widerrufen.`,
      already: (co: string, a: string, d: string) =>
        `Sie sind bereits abgemeldet (seit ${d}). ${co} sendet keine E-Mails mehr an ${a}.`,
      other: "English",
      fmt: "de-DE",
    },
    en: {
      invalidT: "Link not valid",
      invalid: "This unsubscribe link is incomplete or changed. Please open the link directly from the e-mail.",
      askT: "Unsubscribe",
      ask: (co: string, a: string) => `No more e-mails from ${co} to ${a}?`,
      button: "Unsubscribe",
      doneT: "Unsubscribed",
      done: (co: string, a: string) =>
        `You will not get further e-mails from ${co} to ${a}. Your consent is withdrawn.`,
      already: (co: string, a: string, d: string) =>
        `You already unsubscribed (since ${d}). ${co} sends no more e-mails to ${a}.`,
      other: "Deutsch",
      fmt: "en-GB",
    },
  } as const;
  // @relation(US-404, scope=range_end)
  const uLoad = async (t: { tenantId: string; messageId: string }) =>
    db.read(t.tenantId, async (x) => {
      const ref = (
        await x.query(
          "select lead_id, recipient_hash, language from mail_ref where tenant_id = $1 and message_id = $2",
          [t.tenantId, t.messageId],
        )
      ).rows[0];
      const company = (await x.query("select name from tenant where id = $1", [t.tenantId])).rows[0]?.name as string;
      const pol = (
        await x.query("select privacy_url, contact_email from mail_policy where tenant_id = $1", [t.tenantId])
      ).rows[0];
      // the company's logo heads the page (the conversation's event logo first, else the workspace logo)
      const ev = ref
        ? ((await x.query("select event_id from lead where tenant_id = $1 and id = $2", [t.tenantId, ref.lead_id]))
            .rows[0]?.event_id ?? null)
        : null;
      const logo = await brandHeader(x, t.tenantId, ev, company);
      if (!ref) return { ref: null, company, pol, logo, address: null as string | null, since: null as Date | null };
      const lead = (
        await x.query("select contact ->> 'email' as email from lead where tenant_id = $1 and id = $2", [
          t.tenantId,
          ref.lead_id,
        ])
      ).rows[0];
      const sup = (
        await x.query(
          "select created_at from suppression where tenant_id = $1 and subject_hash = $2 and reason = 'unsubscribed'",
          [t.tenantId, ref.recipient_hash],
        )
      ).rows[0];
      const email =
        lead?.email && subjectHash(hashKey(t.tenantId), "email", lead.email) === ref.recipient_hash
          ? (lead.email as string)
          : null;
      return {
        ref,
        company,
        pol,
        logo,
        address: email ? maskEmail(email) : null,
        since: (sup?.created_at as Date | undefined) ?? null,
      };
    });
  const uLang = (c: Ctx, ref: { language?: string | null } | null): "de" | "en" => {
    const q = c.req.query("lang");
    if (q === "de" || q === "en") return q;
    if (ref?.language === "de" || ref?.language === "en") return ref.language;
    return acceptLang(c.req.header("accept-language"));
  };
  const uFoot = (x: Awaited<ReturnType<typeof uLoad>>) => ({
    company: x.company,
    contactEmail: x.pol?.contact_email ?? null,
    privacyUrl: x.pol?.privacy_url ?? null,
    logoHtml: x.logo ? pageHeaderImg(x.logo) : null,
  });
  const uInvalid = (l: "de" | "en") => publicPage(l, U[l].invalidT, `<p>${U[l].invalid}</p>`);
  app.get("/u/:token", async (c) => {
    const tok = c.req.param("token");
    const t = parseUnsubscribe(tok, hashKey);
    if (!t) return c.body(uInvalid(uLang(c, null)), 404, PUBLIC_HEADERS);
    const x = await uLoad(t);
    const l = uLang(c, x.ref);
    const a = x.address ?? (l === "de" ? "diese Adresse" : "this address");
    if (x.since)
      return c.body(
        publicPage(
          l,
          U[l].doneT,
          `<p>${esc(U[l].already(x.company, a, x.since.toLocaleDateString(U[l].fmt, { timeZone: "Europe/Berlin" })))}</p>`,
          uFoot(x),
        ),
        200,
        PUBLIC_HEADERS,
      );
    return c.body(
      publicPage(
        l,
        U[l].askT,
        `<p>${esc(U[l].ask(x.company, a))}</p><form method="post" action="/u/${esc(tok)}?lang=${l}"><input type="hidden" name="List-Unsubscribe" value="One-Click"><button type="submit" class="primary">${U[l].button}</button></form><p class="sub" style="margin-top:2rem"><a href="/u/${esc(tok)}?lang=${l === "de" ? "en" : "de"}">${U[l].other}</a></p>`,
        uFoot(x),
      ),
      200,
      PUBLIC_HEADERS,
    );
  });
  app.post("/u/:token", async (c) => {
    const tok = c.req.param("token");
    const t = parseUnsubscribe(tok, hashKey);
    if (!t) return c.body(uInvalid(uLang(c, null)), 404, PUBLIC_HEADERS);
    const x = await uLoad(t);
    const l = uLang(c, x.ref);
    if (x.ref) {
      const ref = x.ref;
      await db.command({ tenantId: t.tenantId, actor: { type: "system", id: "unsubscribe" } }, async (tx) => {
        await tx.q(
          "insert into suppression (tenant_id, subject_hash, reason) values ($1, $2, 'unsubscribed') on conflict do nothing",
          [t.tenantId, ref.recipient_hash],
        );
        const w = await tx.q(
          "update consent_record set withdrawn_at = now(), updated_at = now() where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email' and withdrawn_at is null",
          [t.tenantId, ref.lead_id],
        );
        if (w.rowCount) {
          await tx.q(
            "insert into consent_history (tenant_id, lead_id, purpose, change, method, language, message_id, recipient_hash) values ($1, $2, 'marketing_email', 'withdrawn', 'unsubscribe_link', $3, $4, $5)",
            [t.tenantId, ref.lead_id, l, t.messageId, ref.recipient_hash],
          );
          await queueCrmConsent(tx, jobs, t.tenantId, ref.lead_id, "withdrawn");
        }
        await tx.q(
          "update email_message set unsubscribed_at = coalesce(unsubscribed_at, now()) where tenant_id = $1 and id = $2",
          [t.tenantId, t.messageId],
        );
        await tx.audit("followup.unsubscribed", "lead", ref.lead_id, { messageId: t.messageId });
      });
    }
    // the erased-lead case (reference gone with the lead; the erasure suppressed the address) still answers success
    const a = x.address ?? (l === "de" ? "diese Adresse" : "this address");
    return c.body(publicPage(l, U[l].doneT, `<p>${esc(U[l].done(x.company, a))}</p>`, uFoot(x)), 200, PUBLIC_HEADERS);
  });

  // ---------- per lead ----------
  async function leadFor(c: Ctx) {
    const p = need(c, "followup.send");
    const id = c.req.param("id")!;
    const row = await db.read(p.tenantId, (q) => repo.getLead(q, p.tenantId, id));
    if (!row || !can(p, "followup.send", { eventId: row.eventId }).allow) fail(404, "not found");
    // booth staff send for the leads they captured (ownership rule)
    if (!ownsOrManages(p, p.ref, row!.capturedByPrincipal)) fail(403, "this lead was captured by someone else");
    return { p, row: row! };
  }

  async function prepare(tenantId: string, row: repo.LeadRow) {
    return db.read(tenantId, async (q) => {
      const ev = (await repo.getEvent(q, tenantId, row.eventId))!;
      const t = (
        await q.query("select doc, version from email_template where tenant_id = $1 and event_id = $2", [
          tenantId,
          row.eventId,
        ])
      ).rows[0];
      const blocked = await followUpBlock(q, tenantId, row.lead.id, row.lead, hashKey(tenantId), mailLimits(d.limits));
      // @relation(US-341-AC3, scope=range_start)
      // Without a saved template the event's default template applies (version 0)
      const company = (await q.query("select name from tenant where id = $1", [tenantId])).rows[0]?.name as string;
      // @relation(US-341-AC3, scope=range_end)
      const tpl = t ? FollowUpTemplate.parse(t.doc) : defaultTemplate(company, ev.name);
      const sel = selectVariant(tpl, ev.questionnaire, row.lead);
      const assets = sel.attachments.length
        ? (
            await q.query(
              "select id, filename, content_type, size from email_asset where tenant_id = $1 and id = any($2::uuid[])",
              [tenantId, sel.attachments],
            )
          ).rows
        : [];
      const x = { contact: row.lead.contact, eventName: ev.name, senderName: tpl.fromName };
      return {
        ev,
        blocked,
        template: {
          tpl,
          isDefault: !t,
          version: (t?.version as number | undefined) ?? 0,
          sel,
          subject: render(sel.variant.subject, x, { subject: true }),
          body: render(sel.variant.body, x),
          assets: assets.map((a) => ({
            id: a.id as string,
            filename: a.filename as string,
            contentType: a.content_type as string,
            size: a.size as number,
          })),
        },
      };
    });
  }

  app.post("/api/leads/:id/follow-up/preview", async (c) => {
    const { p, row } = await leadFor(c);
    const r = await prepare(p.tenantId, row);
    if (!r.template) return c.json({ allowed: false, blocked: "no_template", template: false });
    return c.json({
      allowed: !r.blocked,
      blocked: r.blocked,
      defaultTemplate: r.template.isDefault,
      language: r.template.sel.language,
      variant: r.template.sel.variant.key,
      subject: r.template.subject,
      body: r.template.body,
      attachments: r.template.assets,
      templateVersion: r.template.version,
    });
  });

  app.post("/api/leads/:id/follow-up", async (c) => {
    const { p, row } = await leadFor(c);
    const b = await body(c, FollowUpSendBody);
    const prev = (
      await db.read(p.tenantId, (q) =>
        q.query("select id, status from email_message where tenant_id = $1 and lead_id = $2 and idempotency_key = $3", [
          p.tenantId,
          row.lead.id,
          b.idempotencyKey,
        ]),
      )
    ).rows[0];
    if (prev) return c.json({ messageId: prev.id, status: prev.status, replayed: true }, 202);
    const r = await prepare(p.tenantId, row);
    if (!r.template) fail(404, "no follow-up template for this event");
    if (r.blocked) fail(BLOCK_STATUS[r.blocked] ?? 409, BLOCK_TEXT[r.blocked], { reason: r.blocked });
    const t = r.template!;
    const recipient = subjectHash(hashKey(p.tenantId), "email", row.lead.contact.email!);
    const out = await db.command(ctxOf(c, p), async (tx) => {
      // both caps are checked and the row inserted under advisory locks (tenant, then recipient),
      // so parallel requests cannot pass the count together; the recipient cap counts the address,
      // whichever lead it was captured on
      const replay = (
        await tx.q("select id from email_message where tenant_id = $1 and lead_id = $2 and idempotency_key = $3", [
          p.tenantId,
          row.lead.id,
          b.idempotencyKey,
        ])
      ).rows[0];
      if (replay) return { id: replay.id as string, replayed: true };
      const cap = await capBlock(tx.client, p.tenantId, recipient, d.limits);
      if (cap === "recipient_cap")
        fail(429, "recipient_cap", {
          reason: cap,
          message: "this visitor already got the maximum number of follow-ups in the last 24 hours",
          limit: d.limits.perRecipientPer24h,
        });
      if (cap === "tenant_daily_cap")
        fail(429, "tenant_daily_cap", {
          reason: cap,
          message: "this workspace reached its e-mail limit for the last 24 hours",
          limit: d.limits.dailyCapPerTenant,
        });
      // a parallel request with the same key: the unique index decides, the loser replays
      const ins = await tx.q(
        `insert into email_message (tenant_id, lead_id, event_id, template_version, variant, language, recipient_hash, subject, body, attachments, status, idempotency_key, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', $11, $12) on conflict (tenant_id, lead_id, idempotency_key) do nothing returning id`,
        [
          p.tenantId,
          row.lead.id,
          row.eventId,
          t.version,
          t.sel.variant.key,
          t.sel.language,
          recipient,
          t.subject,
          t.body,
          JSON.stringify(t.assets.map((a) => ({ assetId: a.id, filename: a.filename }))),
          b.idempotencyKey,
          p.ref,
        ],
      );
      if (!ins.rows[0])
        return {
          id: (
            await tx.q("select id from email_message where tenant_id = $1 and lead_id = $2 and idempotency_key = $3", [
              p.tenantId,
              row.lead.id,
              b.idempotencyKey,
            ])
          ).rows[0].id as string,
          replayed: true,
        };
      const id = ins.rows[0].id as string;
      await jobs.enqueue(
        tx.client,
        JOB_EMAIL_SEND,
        { tenantId: p.tenantId, messageId: id },
        { jobKey: `email:${id}`, maxAttempts: 5 },
      );
      await tx.audit("followup.queued", "lead", row.lead.id, {
        messageId: id,
        variant: t.sel.variant.key,
        language: t.sel.language,
        attachments: t.assets.length,
      });
      return { id, replayed: false };
    });
    return c.json(
      {
        messageId: out.id,
        status: "queued",
        replayed: out.replayed,
        variant: t.sel.variant.key,
        language: t.sel.language,
      },
      202,
    );
  });

  app.get("/api/leads/:id/follow-up", async (c) => {
    const p = need(c, "lead.read");
    const id = c.req.param("id")!;
    const row = await db.read(p.tenantId, (q) => repo.getLead(q, p.tenantId, id));
    if (!row || !can(p, "lead.read", { eventId: row.eventId }).allow) fail(404, "not found");
    if (p.kind === "user" && p.role === "booth_staff" && row!.capturedByPrincipal !== p.ref) fail(404, "not found");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select id, variant, language, subject, attachments, status, error, attempts, created_at, sent_at from email_message where tenant_id = $1 and lead_id = $2 order by created_at desc",
        [p.tenantId, row!.lead.id],
      ),
    );
    return c.json(
      r.rows.map((x) => ({
        id: x.id,
        variant: x.variant,
        language: x.language,
        subject: x.subject,
        attachments: x.attachments,
        status: x.status,
        error: x.error,
        attempts: x.attempts,
        createdAt: x.created_at,
        sentAt: x.sent_at,
      })),
    );
  });
}

export function registerFollowUpJobs(d: FollowUpDeps) {
  registerMailJobs(mailDeps(d));
  d.jobs.register(JOB_EMAIL_SEND, (p, ctx) =>
    als.run({ tenantId: p.tenantId, jobId: ctx.jobId }, async () => {
      const { tenantId, messageId } = p as Required<JobPayload>;
      const sys = { tenantId, actor: { type: "system" as const, id: JOB_EMAIL_SEND } };
      const loaded = await d.db.read(tenantId, async (q) => {
        const m = (await q.query("select * from email_message where tenant_id = $1 and id = $2", [tenantId, messageId]))
          .rows[0];
        if (!m || m.status !== "queued") return null;
        const row = await repo.getLead(q, tenantId, m.lead_id);
        const blocked = row
          ? await followUpBlock(
              q,
              tenantId,
              row.lead.id,
              row.lead,
              repo.tenantHashKey(d.hashSecret, tenantId),
              mailLimits(d.limits),
            )
          : "no_email";
        const sender = await activeSender(q, tenantId, d.dkimKey, mailDomainConfig());
        const t = (
          await q.query("select doc from email_template where tenant_id = $1 and event_id = $2", [tenantId, m.event_id])
        ).rows[0];
        const ids = (m.attachments as { assetId: string }[]).map((a) => a.assetId);
        const assets = ids.length
          ? (
              await q.query(
                "select id, filename, content_type, bytes from email_asset where tenant_id = $1 and id = any($2::uuid[])",
                [tenantId, ids],
              )
            ).rows
          : [];
        const company = (await q.query("select name from tenant where id = $1", [tenantId])).rows[0]?.name as string;
        // with a customer logo the mail gets an HTML part headed by it (the text part stays the template's)
        const logo = await brandHeader(q, tenantId, m.event_id, company ?? "");
        return {
          m,
          row,
          blocked,
          sender,
          tpl: t ? FollowUpTemplate.safeParse(t.doc) : { success: true as const, data: defaultTemplate(company ?? "") },
          assets,
          logo,
        };
      });
      if (!loaded) return;
      const { m, row, blocked, sender, tpl, assets, logo } = loaded;
      const finish = (
        status: "sent" | "failed",
        fields: { provider?: string; providerMessageId?: string; error?: string; code?: string },
      ) =>
        d.db.command(sys, async (tx) => {
          const error = fields.error ? redactMailError(fields.error) : null;
          await tx.q(
            "update email_message set status = $3, provider = $4, provider_message_id = $5, error = $6, attempts = attempts + 1, sent_at = case when $3 = 'sent' then now() else null end where tenant_id = $1 and id = $2 and status = 'queued'",
            [tenantId, messageId, status, fields.provider ?? null, fields.providerMessageId ?? null, error],
          );
          if (status === "sent")
            await tx.q(
              "insert into usage_event (tenant_id, meter, event_id, source_id) values ($1, 'email.sent', $2, $3) on conflict do nothing",
              [tenantId, m.event_id, messageId],
            );
          // the append-only audit log gets an error class only, never provider text
          await tx.audit(status === "sent" ? "followup.sent" : "followup.failed", "lead", m.lead_id, {
            messageId,
            provider: fields.provider ?? null,
            ...(fields.code ? { error: fields.code } : {}),
          });
        });
      // consent may have been withdrawn (or the lead erased) after the message was queued
      if (blocked || !row || !sender)
        return void (await finish("failed", {
          error: `blocked at send time: ${blocked ?? (row ? "domain_unverified" : "lead gone")}`,
          code: `blocked:${blocked ?? (row ? "domain_unverified" : "lead_gone")}`,
        }));
      // the recipient address of the queued copy must still be the lead's (an edit after queueing changes nothing)
      if (
        m.recipient_hash !== subjectHash(repo.tenantHashKey(d.hashSecret, tenantId), "email", row.lead.contact.email!)
      )
        return void (await finish("failed", {
          error: "the visitor's address changed after the message was queued",
          code: "recipient_changed",
        }));
      if (assets.length !== (m.attachments as unknown[]).length)
        return void (await finish("failed", {
          error: "an attachment was deleted after the message was queued",
          code: "attachment_deleted",
        }));
      // every mail carries the one-click unsubscribe link (header + a footer no template can remove)
      const url = `${d.publicUrl}/u/${unsubscribeToken(repo.tenantHashKey(d.hashSecret, tenantId), tenantId, messageId)}`;
      const footer =
        m.language === "de"
          ? `Sie möchten keine weiteren E-Mails von uns? Abmelden: ${url}`
          : `Don't want further e-mails from us? Unsubscribe: ${url}`;
      try {
        const r = await d.mail.send({
          from: { name: tpl?.success ? tpl.data.fromName : "leadfair", address: sender!.address },
          to: row.lead.contact.email!.trim(),
          ...(tpl?.success && tpl.data.replyTo ? { replyTo: tpl.data.replyTo } : {}),
          subject: m.subject,
          text: `${m.body}\n\n-- \n${footer}\n`,
          ...(logo ? { html: followUpHtml(m.body, footer, logo, m.language) } : {}),
          attachments: assets.map((a) => ({ filename: a.filename, contentType: a.content_type, content: a.bytes })),
          messageId: `${messageId}@${sender!.domain}`,
          listUnsubscribe: url,
          returnPath: sender!.returnPath,
          dkim: sender!.dkim,
          tags: { tenant: tenantId, message: messageId, kind: "followup" },
        });
        await finish("sent", { provider: d.mail.name, providerMessageId: r.providerMessageId });
        log("info", "follow-up sent", { messageId, provider: d.mail.name });
      } catch (e) {
        const retryable = e instanceof MailProviderError ? e.retryable : true;
        const text = redactMailError(String((e as Error).message));
        // the job error (graphile last_error) gets the redacted text only
        if (retryable && !ctx.lastAttempt) throw new Error(text);
        await finish("failed", {
          provider: d.mail.name,
          error: text,
          code: retryable ? "provider_unavailable" : "provider_rejected",
        });
      }
    }),
  );
}

export const newIdempotencyKey = () => randomUUID().replace(/-/g, "");

// @relation(US-124, scope=range_start)
/**
 * The HTML part of a follow-up with a customer logo: the logo as the header (absolute URL, alt = the
 * company name), the template's plain text as paragraphs (escaped; https links clickable), the unsubscribe footer.
 * The mail goes out in the company's name: no leadfair mark (brand.md).
 */
export function followUpHtml(body: string, footer: string, logo: BrandHeader, lang: string): string {
  const link = (s: string) => esc(s).replace(/(https:\/\/[^\s<]+)/g, '<a href="$1" style="color:#0b57d0">$1</a>');
  const paras = body
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px">${link(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
  return `<!doctype html><html lang="${lang === "de" ? "de" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1a1a1a;background:#ffffff"><div style="max-width:560px"><div style="margin:0 0 20px">${mailHeaderImg(logo)}</div>${paras}<div style="margin-top:24px;padding-top:12px;border-top:1px solid #dddddd;font-size:13px;color:#555555">${link(footer)}</div></div></body></html>`;
}
// @relation(US-124, scope=range_end)

// Request bodies, named so the public API (/v1) validates and documents the same schema
/** POST /api/email-assets */
export const EmailAssetBody = z
  .object({
    filename: z.string().regex(/^[A-Za-z0-9 ._()-]{1,120}$/),
    contentType: z.enum(["application/pdf", "image/png", "image/jpeg"]),
    dataBase64: z
      .string()
      .regex(/^[A-Za-z0-9+/]+={0,2}$/)
      .max(Math.ceil((MAX_ASSET * 4) / 3) + 4),
  })
  .strict();
/** PUT /api/events/:id/follow-up-template */
export const FollowUpTemplateBody = z.object({ template: FollowUpTemplate, version: z.number().int().min(0) }).strict();
/** POST /api/leads/:id/follow-up */
export const FollowUpSendBody = z.object({ idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/) }).strict();
