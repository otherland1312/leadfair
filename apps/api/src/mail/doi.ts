// @relation(US-235, US-230-AC3, US-233-AC2, US-404, scope=file)
// Double opt-in: after a booth consent for marketing
// e-mail (spoken or on the visitor screen) the visitor gets ONE confirmation mail in the language the
// consent text was shown in, citing the wording version, with one confirm and one "no thanks" link
// (signed, expiring). Marketing follow-ups unlock only after the confirm click (followup/routes.ts
// `doi_pending`). At most one reminder; after the expiry the consent stays unconfirmed. The confirm
// event is consent evidence: time, IP, language of the page, the version shown (consent_history).
// Badge leads without an address hold the DOI ("waiting for address") until an address arrives.
import { z } from "zod";
import { EmailAddress } from "../email-address.ts";
import { can } from "@leadfair/policy";
import type { Db, Queryable } from "@leadfair/db";
import type { JobPayload, JobRunner } from "@leadfair/jobs";
import { fail, uuidParam, type App, type RouteHelpers } from "../http/index.ts";
import type { CrmResolver } from "../crm/resolver.ts";
import { als, log } from "../obs/log.ts";
import * as repo from "../repo.ts";
import { subjectHash } from "../privacy/erasure.ts";
import { DEFAULT_NOTICES, DEFAULT_NOTICE_VERSION } from "../privacy/notices.ts";
import { activeSender, domainRecords, mailDomainConfig, verifyRecords, type MailDomainConfig } from "./domains.ts";
import { dns } from "./dns.ts";
import { capBlock, DEFAULT_MAIL_POLICY, isSuppressed, mailPolicy, workspaceBlock, type MailLimits } from "./gate.ts";
import { MailProviderError, type MailProvider } from "./provider.ts";
import { doiMail, noticeMail, PAGE, type Lang } from "./texts.ts";
import { brandHeader, mailHeaderImg, pageHeaderImg } from "../branding/routes.ts";
import {
  acceptLang,
  clientIp,
  doiToken,
  esc,
  parseDoi,
  PUBLIC_HEADERS,
  publicPage,
  unsubscribeToken,
} from "./tokens.ts";

export const JOB_DOI_SEND = "doi.send";
export const JOB_DOI_REMIND = "doi.remind";
export const JOB_NOTICE_SEND = "mail.notice";
export const JOB_MAIL_SWEEP_FANOUT = "mail.sweep_fanout";
export const JOB_MAIL_SWEEP = "mail.sweep";
export const JOB_CRM_CONSENT = "crm.consent_update";
/** every 10 minutes: due DOIs (day-end timing, released holds, unblocked tenants), reminders, expiry */
export const MAIL_SWEEP_CRON = "*/10 * * * *";

export interface MailDeps {
  db: Db;
  jobs: JobRunner;
  hashSecret: string;
  /** seals the DKIM keys of sending domains (the `dkim` subkey of keys.ts) */
  dkimKey: Buffer;
  mail: MailProvider;
  /** public origin for links (DOI, unsubscribe) */
  publicUrl: string;
  limits: MailLimits;
  crm?: CrmResolver;
  domains?: MailDomainConfig;
}

const sys = (tenantId: string, id: string) => ({ tenantId, actor: { type: "system" as const, id } });
const asLang = (...c: (string | null | undefined)[]): Lang =>
  (c.map((x) => x?.slice(0, 2).toLowerCase()).find((x) => x === "de" || x === "en") as Lang | undefined) ?? "de";
const redactLinks = (s: string) => s.replace(/https?:\/\/\S+\/(doi|u)\/\S+/g, "<link>");

export type DoiState = "not_required" | "held" | "pending" | "confirmed" | "declined" | "expired";
// @relation(US-235-AC4, scope=range_start)
/** what the console shows for a DOI state */
export const DOI_LABEL: Record<DoiState, string> = {
  not_required: "no confirmation needed",
  held: "waiting for address",
  pending: "waiting for confirmation",
  confirmed: "confirmed",
  declined: "declined",
  expired: "not confirmed (expired)",
};
// @relation(US-235-AC4, scope=range_end)

async function loadContext(q: Queryable, tenantId: string, consentId: string) {
  const rec = (
    await q.query("select * from consent_record where tenant_id = $1 and id = $2 and purpose = 'marketing_email'", [
      tenantId,
      consentId,
    ])
  ).rows[0];
  if (!rec) return null;
  const row = await repo.getLead(q, tenantId, rec.lead_id);
  if (!row) return null;
  const ev = await repo.getEvent(q, tenantId, row.eventId);
  const tenant = (await q.query("select name, created_at from tenant where id = $1", [tenantId])).rows[0];
  const lang = asLang(rec.doi_language, rec.language, (row.lead as { locale?: string }).locale);
  const text = rec.notice_id
    ? (
        await q.query("select body, version, valid_from from consent_notice where tenant_id = $1 and id = $2", [
          tenantId,
          rec.notice_id,
        ])
      ).rows[0]
    : null;
  const notice = (
    await q.query(
      "select body, version from consent_text_current where tenant_id = $1 and purpose = 'capture_notice' and language = $2",
      [tenantId, lang],
    )
  ).rows[0];
  return {
    rec,
    row,
    ev,
    // the company's logo heads the mail (the event's own logo first)
    logo: await brandHeader(q, tenantId, row.eventId, tenant?.name as string),
    company: tenant?.name as string,
    lang,
    consentText:
      (text?.body as string | undefined) ??
      (rec.notice_version === DEFAULT_NOTICE_VERSION ? DEFAULT_NOTICES.marketing_email[lang] : null),
    version: (text?.version as string | undefined) ?? (rec.notice_version as string),
    versionDate: (text?.valid_from as Date | undefined) ?? null,
    notice: (notice?.body as string | undefined) ?? DEFAULT_NOTICES.capture_notice[lang],
    noticeVersion: (notice?.version as string | undefined) ?? DEFAULT_NOTICE_VERSION,
  };
}

/** One visitor mail (DOI, reminder, notice) through the gate, the caps and the provider; idempotent per key. */
async function sendVisitorMail(
  d: MailDeps,
  tenantId: string,
  o: {
    kind: "doi" | "doi_reminder" | "notice";
    leadId: string;
    eventId: string;
    consentId: string | null;
    email: string;
    lang: Lang;
    key: string;
    compose: (unsubscribeUrl: string, messageId: string) => { subject: string; text: string; html?: string };
    fromName: string;
    replyTo?: string | null;
  },
): Promise<{ sent: true; messageId: string; recipient: string } | { sent: false; block: string; retryAt?: Date }> {
  const hashKey = repo.tenantHashKey(d.hashSecret, tenantId);
  const recipient = subjectHash(hashKey, "email", o.email);
  const cfg = d.domains ?? mailDomainConfig();
  const pre = await d.db.read(tenantId, async (q) => {
    if (await isSuppressed(q, tenantId, recipient)) return { block: "suppressed" as const };
    const wb = await workspaceBlock(q, tenantId, o.eventId, d.limits);
    if (wb) return { block: wb };
    return { sender: (await activeSender(q, tenantId, d.dkimKey, cfg))! };
  });
  if ("block" in pre) return { sent: false, block: pre.block as string };
  const queued = await d.db.command(sys(tenantId, `mail.${o.kind}`), async (tx) => {
    const prev = (
      await tx.q(
        "select id, status from email_message where tenant_id = $1 and lead_id = $2 and idempotency_key = $3",
        [tenantId, o.leadId, o.key],
      )
    ).rows[0];
    if (prev) return { id: prev.id as string, status: prev.status as string };
    const cap = await capBlock(tx.client, tenantId, recipient, d.limits, "visitor");
    if (cap) return { cap };
    const id = (await tx.q("select gen_random_uuid() as id")).rows[0].id as string;
    const m = o.compose(`${d.publicUrl}/u/${unsubscribeToken(hashKey, tenantId, id)}`, id);
    // a parallel job or sweep may have queued the same message since the check above (read committed): the
    // idempotency key decides, the loser takes the winner's row instead of failing on the unique constraint
    const ins = await tx.q(
      `insert into email_message (tenant_id, id, lead_id, event_id, template_version, variant, language, recipient_hash, subject, body, status, idempotency_key, created_by, kind, consent_id, from_address)
       values ($1, $2, $3, $4, 0, $5, $6, $7, $8, $9, 'queued', $10, $11, $5, $12, $13)
       on conflict (tenant_id, lead_id, idempotency_key) do nothing returning id`,
      [
        tenantId,
        id,
        o.leadId,
        o.eventId,
        o.kind,
        o.lang,
        recipient,
        m.subject,
        redactLinks(m.text),
        o.key,
        `system:mail.${o.kind}`,
        o.consentId,
        pre.sender.address,
      ],
    );
    if (!ins.rowCount) {
      const won = (
        await tx.q(
          "select id, status from email_message where tenant_id = $1 and lead_id = $2 and idempotency_key = $3",
          [tenantId, o.leadId, o.key],
        )
      ).rows[0];
      return { id: won.id as string, status: won.status as string };
    }
    await tx.audit("mail.queued", "lead", o.leadId, { messageId: id, kind: o.kind, language: o.lang });
    return { id, status: "queued", m };
  });
  if ("cap" in queued) return { sent: false, block: queued.cap!, retryAt: new Date(Date.now() + 3_600_000) };
  if (queued.status === "sent") return { sent: true, messageId: queued.id, recipient };
  if (queued.status === "failed") return { sent: false, block: "provider_rejected" };
  // exactly one sender claims the message (a parallel job or sweep sees `sending` and stops);
  // a claim older than 10 minutes is a crash after the provider call: never resent automatically
  const claim = await d.db.command(sys(tenantId, `mail.${o.kind}`), async (tx) => {
    const c = await tx.q(
      "update email_message set status = 'sending', claimed_at = now(), attempts = attempts + 1 where tenant_id = $1 and id = $2 and status = 'queued' returning id",
      [tenantId, queued.id],
    );
    if (c.rowCount) return "claimed";
    // the age of the claim, not of the row (a message re-queued after an outage is old)
    const cur = (
      await tx.q(
        "select status, claimed_at < now() - interval '10 minutes' as stale from email_message where tenant_id = $1 and id = $2",
        [tenantId, queued.id],
      )
    ).rows[0];
    if (cur?.status === "sending" && cur.stale) {
      await tx.q(
        "update email_message set status = 'failed', error = 'delivery_unknown' where tenant_id = $1 and id = $2 and status = 'sending'",
        [tenantId, queued.id],
      );
      await tx.audit("mail.failed", "lead", o.leadId, {
        messageId: queued.id,
        kind: o.kind,
        error: "delivery_unknown",
      });
    }
    return (cur?.status as string) ?? "gone";
  });
  if (claim === "sent") return { sent: true, messageId: queued.id, recipient };
  if (claim !== "claimed") return { sent: false, block: claim === "sending" ? "in_flight" : "provider_rejected" };
  const m = queued.m ?? o.compose(`${d.publicUrl}/u/${unsubscribeToken(hashKey, tenantId, queued.id)}`, queued.id);
  const finish = (status: "sent" | "failed", f: { providerMessageId?: string; code?: string }) =>
    d.db.command(sys(tenantId, `mail.${o.kind}`), async (tx) => {
      await tx.q(
        "update email_message set status = $3, provider = $4, provider_message_id = $5, error = $6, sent_at = case when $3 = 'sent' then now() else null end where tenant_id = $1 and id = $2 and status = 'sending'",
        [tenantId, queued.id, status, d.mail.name, f.providerMessageId ?? null, f.code ?? null],
      );
      // the usage meter email.sent counts follow-ups only (DOI and notice mails are part of the service)
      await tx.audit(status === "sent" ? "mail.sent" : "mail.failed", "lead", o.leadId, {
        messageId: queued.id,
        kind: o.kind,
        provider: d.mail.name,
        ...(f.code ? { error: f.code } : {}),
      });
    });
  try {
    const r = await d.mail.send({
      from: { name: o.fromName, address: pre.sender.address },
      to: o.email,
      ...(o.replyTo ? { replyTo: o.replyTo } : {}),
      subject: m.subject,
      text: m.text,
      ...(m.html ? { html: m.html } : {}),
      attachments: [],
      messageId: `${queued.id}@${pre.sender.domain}`,
      listUnsubscribe: `${d.publicUrl}/u/${unsubscribeToken(hashKey, tenantId, queued.id)}`,
      returnPath: pre.sender.returnPath,
      dkim: pre.sender.dkim,
      tags: { tenant: tenantId, message: queued.id, kind: o.kind, ref: unsubscribeToken(hashKey, tenantId, queued.id) },
    });
    await finish("sent", { providerMessageId: r.providerMessageId });
    return { sent: true, messageId: queued.id, recipient };
  } catch (e) {
    const retryable = e instanceof MailProviderError ? e.retryable : true;
    if (retryable) {
      // back to the queue: the job retries
      await d.db.command(sys(tenantId, `mail.${o.kind}`), (tx) =>
        tx.q(
          "update email_message set status = 'queued', error = 'provider_unavailable' where tenant_id = $1 and id = $2 and status = 'sending'",
          [tenantId, queued.id],
        ),
      );
      throw new Error(`mail provider unavailable (${o.kind})`);
    }
    await finish("failed", { code: "provider_rejected" });
    return { sent: false, block: "provider_rejected" };
  }
}

/** a blocked send waits (the sweep skips the record until retry_at) */
const setBlock = (d: MailDeps, tenantId: string, id: string, block: string | null, retryAt: Date | null = null) =>
  d.db.command(sys(tenantId, JOB_DOI_SEND), (tx) =>
    tx.q("update consent_record set doi_block = $3, doi_retry_at = $4 where tenant_id = $1 and id = $2", [
      tenantId,
      id,
      block,
      retryAt,
    ]),
  );
const RETRY_BLOCKED_MS = 30 * 60_000;

/** DOI mail or reminder for one consent record. Exported for tests (the jobs call it). */
export async function runDoi(
  d: MailDeps,
  tenantId: string,
  consentId: string,
  kind: "doi" | "doi_reminder",
  lastAttempt = true,
): Promise<string> {
  const ctx = await d.db.read(tenantId, async (q) => {
    const c = await loadContext(q, tenantId, consentId);
    return c ? { ...c, policy: await mailPolicy(q, tenantId) } : null;
  });
  if (!ctx) return "gone";
  const { rec, row } = ctx;
  if (rec.withdrawn_at || rec.doi_status !== "pending" || !rec.at_capture)
    return `skip:${rec.withdrawn_at ? "withdrawn" : rec.doi_status}`;
  if (kind === "doi" && rec.doi_sent_at) return "skip:sent";
  if (kind === "doi_reminder" && (!rec.doi_sent_at || rec.doi_reminded_at || ctx.policy.doiReminderDays === 0))
    return "skip:reminder";
  // never a reminder with an expired link
  if (kind === "doi_reminder" && rec.doi_expires_at && new Date(rec.doi_expires_at) <= new Date())
    return "skip:expired";
  const cycle = Number(rec.doi_cycle);
  const email = row.lead.contact.email?.trim();
  if (!email || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
    await d.db.command(sys(tenantId, JOB_DOI_SEND), (tx) =>
      tx.q(
        "update consent_record set doi_status = 'held', doi_block = 'waiting_for_address' where tenant_id = $1 and id = $2 and doi_status = 'pending'",
        [tenantId, consentId],
      ),
    );
    return "held";
  }
  if (kind === "doi" && rec.doi_due_at && new Date(rec.doi_due_at) > new Date()) {
    await d.db.command(sys(tenantId, JOB_DOI_SEND), (tx) =>
      d.jobs.enqueue(
        tx.client,
        JOB_DOI_SEND,
        { tenantId, consentId },
        { jobKey: `doi.${consentId}`, runAt: new Date(rec.doi_due_at), maxAttempts: 8 },
      ),
    );
    return "not_due";
  }
  // a DOI must cite the wording the visitor agreed to
  if (!ctx.consentText) {
    await setBlock(d, tenantId, consentId, "unknown_notice", new Date(Date.now() + RETRY_BLOCKED_MS));
    return "block:unknown_notice";
  }
  // the Art. 14 notice in the mail must link the full privacy notice
  if (!ctx.policy.privacyUrl) {
    await setBlock(d, tenantId, consentId, "privacy_url_missing", new Date(Date.now() + RETRY_BLOCKED_MS));
    return "block:privacy_url_missing";
  }
  const hashKey = repo.tenantHashKey(d.hashSecret, tenantId);
  // a reminder goes only to the address the DOI was sent to (an address change starts a new cycle)
  if (kind === "doi_reminder" && rec.doi_recipient_hash !== subjectHash(hashKey, "email", email))
    return "skip:address_changed";
  const expires = rec.doi_expires_at
    ? new Date(rec.doi_expires_at)
    : new Date(Date.now() + ctx.policy.doiExpiryDays * 86_400_000);
  // the link names the cycle; an old link never confirms a newer cycle
  const tok = doiToken(hashKey, tenantId, consentId, expires, cycle);
  let linkHost = "";
  try {
    linkHost = new URL(d.publicUrl).host;
  } catch {
    linkHost = "";
  }
  const r = await sendVisitorMail(d, tenantId, {
    kind,
    leadId: row.lead.id,
    eventId: row.eventId,
    consentId,
    email,
    lang: ctx.lang,
    // one mail per consent CYCLE (a re-consent gets its own DOI mail and reminder)
    key: `${kind === "doi" ? "doi" : "doir"}-${consentId.replace(/-/g, "")}-${cycle}`,
    fromName: ctx.company,
    replyTo: ctx.policy.contactEmail,
    compose: (unsubscribeUrl) =>
      doiMail(
        {
          firstName: row.lead.contact.firstName ?? "",
          lastName: row.lead.contact.lastName ?? "",
          company: ctx.company,
          eventName: ctx.ev?.name ?? "",
          consentText: ctx.consentText!,
          version: ctx.version,
          versionDate: ctx.versionDate,
          confirmUrl: `${d.publicUrl}/doi/${tok}?lang=${ctx.lang}`,
          declineUrl: `${d.publicUrl}/doi/${tok}/no?lang=${ctx.lang}`,
          validUntil: expires,
          notice: ctx.notice,
          noticeVersion: ctx.noticeVersion,
          privacyUrl: ctx.policy.privacyUrl,
          contactEmail: ctx.policy.contactEmail,
          unsubscribeUrl,
          linkHost,
          logoHtml: ctx.logo ? mailHeaderImg(ctx.logo) : null,
        },
        ctx.lang,
        kind === "doi_reminder",
      ),
  });
  if (!r.sent) {
    await setBlock(d, tenantId, consentId, r.block, r.retryAt ?? new Date(Date.now() + RETRY_BLOCKED_MS));
    if (r.retryAt)
      await d.db.command(sys(tenantId, JOB_DOI_SEND), (tx) =>
        d.jobs.enqueue(
          tx.client,
          kind === "doi" ? JOB_DOI_SEND : JOB_DOI_REMIND,
          { tenantId, consentId },
          { jobKey: `${kind}.${consentId}`, runAt: r.retryAt, maxAttempts: 8 },
        ),
      );
    void lastAttempt;
    return `block:${r.block}`;
  }
  await d.db.command(sys(tenantId, JOB_DOI_SEND), async (tx) => {
    // the evidence of this cycle: address hash, message, version cited, mail language; only if the
    // cycle did not move on meanwhile (an address change during the send starts a new cycle)
    if (kind === "doi")
      await tx.q(
        "update consent_record set doi_sent_at = coalesce(doi_sent_at, now()), doi_expires_at = coalesce(doi_expires_at, $3), doi_language = $4, doi_mail_language = $4, doi_block = null, doi_retry_at = null, doi_recipient_hash = $5, doi_message_id = $6, doi_version = $7 where tenant_id = $1 and id = $2 and doi_cycle = $8",
        [tenantId, consentId, expires, ctx.lang, r.recipient, r.messageId, ctx.version, cycle],
      );
    else
      await tx.q(
        "update consent_record set doi_reminded_at = coalesce(doi_reminded_at, now()), doi_block = null, doi_retry_at = null where tenant_id = $1 and id = $2 and doi_cycle = $3",
        [tenantId, consentId, cycle],
      );
    await tx.audit(kind === "doi" ? "doi.sent" : "doi.reminded", "lead", row.lead.id, {
      consentId,
      messageId: r.messageId,
      language: ctx.lang,
      version: ctx.version,
    });
  });
  log("info", kind === "doi" ? "doi mail sent" : "doi reminder sent", { consentId });
  return "sent";
}

// @relation(US-233-AC2, scope=range_start)
/** One Art. 14 notice mail for a visitor without marketing consent (tenant option). */
export async function runNotice(d: MailDeps, tenantId: string, leadId: string): Promise<string> {
  const ctx = await d.db.read(tenantId, async (q) => {
    const row = await repo.getLead(q, tenantId, leadId);
    if (!row) return null;
    const policy = await mailPolicy(q, tenantId);
    const ev = await repo.getEvent(q, tenantId, row.eventId);
    const company = (await q.query("select name from tenant where id = $1", [tenantId])).rows[0]?.name as string;
    const mk = (
      await q.query(
        "select withdrawn_at, doi_status from consent_record where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'",
        [tenantId, leadId],
      )
    ).rows[0];
    const lang = asLang(
      (row.lead.consent as { language?: string } | undefined)?.language,
      (row.lead as { locale?: string }).locale,
    );
    const n = (
      await q.query(
        "select body, version from consent_text_current where tenant_id = $1 and purpose = 'capture_notice' and language = $2",
        [tenantId, lang],
      )
    ).rows[0];
    const logo = await brandHeader(q, tenantId, row.eventId, company);
    return {
      row,
      policy,
      ev,
      company,
      logo,
      mk,
      lang,
      notice: (n?.body as string | undefined) ?? DEFAULT_NOTICES.capture_notice[lang],
      noticeVersion: (n?.version as string | undefined) ?? DEFAULT_NOTICE_VERSION,
    };
  });
  if (!ctx || !ctx.policy.noticeMail) return "skip:off";
  if (!ctx.policy.privacyUrl) return "block:privacy_url_missing";
  // with a marketing consent the notice is part of the DOI mail
  if (ctx.mk && !ctx.mk.withdrawn_at && ctx.mk.doi_status !== "not_required") return "skip:in_doi";
  const email = ctx.row.lead.contact.email?.trim();
  if (!email || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) return "skip:no_email";
  const r = await sendVisitorMail(d, tenantId, {
    kind: "notice",
    leadId,
    eventId: ctx.row.eventId,
    consentId: null,
    email,
    lang: ctx.lang,
    key: `notice-${leadId.replace(/-/g, "")}`,
    fromName: ctx.company,
    replyTo: ctx.policy.contactEmail,
    compose: (unsubscribeUrl) =>
      noticeMail(
        {
          firstName: ctx.row.lead.contact.firstName ?? "",
          lastName: ctx.row.lead.contact.lastName ?? "",
          company: ctx.company,
          eventName: ctx.ev?.name ?? "",
          notice: ctx.notice,
          noticeVersion: ctx.noticeVersion,
          privacyUrl: ctx.policy.privacyUrl,
          contactEmail: ctx.policy.contactEmail,
          unsubscribeUrl,
          logoHtml: ctx.logo ? mailHeaderImg(ctx.logo) : null,
        },
        ctx.lang,
      ),
  });
  if (!r.sent && r.retryAt)
    await d.db.command(sys(tenantId, JOB_NOTICE_SEND), (tx) =>
      d.jobs.enqueue(
        tx.client,
        JOB_NOTICE_SEND,
        { tenantId, leadId },
        { jobKey: `notice.${leadId}`, runAt: r.retryAt, maxAttempts: 5 },
      ),
    );
  return r.sent ? "sent" : `block:${r.block}`;
}
// @relation(US-233-AC2, scope=range_end)

/** Periodic work of one tenant: due sends, reminders, expiry. Exported for tests (with a clock). */
export async function sweepMail(
  d: MailDeps,
  tenantId: string,
  now = new Date(),
): Promise<{ due: number; reminders: number; expired: number }> {
  return d.db.command(sys(tenantId, JOB_MAIL_SWEEP), async (tx) => {
    const pol = await mailPolicy(tx.client, tenantId);
    const due = (
      await tx.q(
        "select id from consent_record where tenant_id = $1 and purpose = 'marketing_email' and doi_status = 'pending' and withdrawn_at is null and at_capture and doi_sent_at is null and coalesce(doi_due_at, '-infinity') <= $2::timestamptz and coalesce(doi_retry_at, '-infinity') <= $2::timestamptz limit 500",
        [tenantId, now],
      )
    ).rows;
    for (const r of due)
      await d.jobs.enqueue(
        tx.client,
        JOB_DOI_SEND,
        { tenantId, consentId: r.id },
        { jobKey: `doi.${r.id}`, maxAttempts: 8 },
      );
    const rem = pol.doiReminderDays
      ? (
          await tx.q(
            "select id from consent_record where tenant_id = $1 and purpose = 'marketing_email' and doi_status = 'pending' and withdrawn_at is null and doi_sent_at <= $2::timestamptz - make_interval(days => $3) and doi_reminded_at is null and doi_expires_at > $2::timestamptz and coalesce(doi_retry_at, '-infinity') <= $2::timestamptz limit 500",
            [tenantId, now, pol.doiReminderDays],
          )
        ).rows
      : [];
    for (const r of rem)
      await d.jobs.enqueue(
        tx.client,
        JOB_DOI_REMIND,
        { tenantId, consentId: r.id },
        { jobKey: `doi_reminder.${r.id}`, maxAttempts: 8 },
      );
    const exp = (
      await tx.q(
        "update consent_record set doi_status = 'expired', updated_at = now() where tenant_id = $1 and purpose = 'marketing_email' and doi_status = 'pending' and doi_expires_at <= $2::timestamptz returning id, lead_id",
        [tenantId, now],
      )
    ).rows;
    for (const r of exp) {
      await tx.q(
        "insert into consent_history (tenant_id, lead_id, purpose, change) values ($1, $2, 'marketing_email', 'doi_expired')",
        [tenantId, r.lead_id],
      );
      await tx.audit("doi.expired", "lead", r.lead_id, { consentId: r.id });
    }
    return { due: due.length, reminders: rem.length, expired: exp.length };
  });
}

/** an active domain is re-checked once a day; a removed record blocks sending (status failed) */
export async function reverifyDomain(
  d: MailDeps,
  tenantId: string,
  now = new Date(),
): Promise<"skip" | "ok" | "failed"> {
  const cfg = d.domains ?? mailDomainConfig();
  const r = (
    await d.db.read(tenantId, (q) =>
      q.query(
        "select * from sending_domain where tenant_id = $1 and deleted_at is null and status = 'active' and coalesce(checked_at, '-infinity') < $2::timestamptz - interval '24 hours'",
        [tenantId, now],
      ),
    )
  ).rows[0];
  if (!r) return "skip";
  const checks = await verifyRecords(domainRecords(r.domain, r.dkim_selector, r.dkim_public_key, cfg), dns(), cfg);
  const ok = checks.every((x) => x.ok);
  await d.db.command(sys(tenantId, "mail.reverify"), async (tx) => {
    await tx.q(
      "update sending_domain set status = $3, last_check = $4, checked_at = now() where tenant_id = $1 and id = $2",
      [tenantId, r.id, ok ? "active" : "failed", JSON.stringify(checks)],
    );
    if (!ok)
      await tx.audit("mail.domain_check_failed", "sending_domain", r.id, {
        domain: r.domain,
        failed: checks.filter((x) => !x.ok).map((x) => `${x.key}:${x.reason}`),
        periodic: true,
      });
  });
  return ok ? "ok" : "failed";
}

// @relation(US-235-AC2, US-404-AC1, scope=range_start)
/** CRM consent field update: one row + job; the CRM connector does the write. */
export async function queueCrmConsent(
  tx: { q: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }>; client: Queryable },
  jobs: JobRunner,
  tenantId: string,
  leadId: string,
  change: "confirmed" | "withdrawn",
) {
  const id = (
    await tx.q("insert into crm_consent_update (tenant_id, lead_id, change) values ($1, $2, $3) returning id", [
      tenantId,
      leadId,
      change,
    ])
  ).rows[0].id as string;
  await jobs.enqueue(
    tx.client as never,
    JOB_CRM_CONSENT,
    { tenantId, updateId: id },
    { jobKey: `crm-consent:${id}`, maxAttempts: 5 },
  );
  return id;
}
// @relation(US-235-AC2, US-404-AC1, scope=range_end)

/**
 * Contract for the CRM module: a connector that can write the CRM consent field implements
 *   updateConsent(ref: { object: string; id: string }, c: { marketingEmail: boolean; doiConfirmedAt: string | null; withdrawnAt: string | null; textVersion: string | null; language: string | null }): Promise<void>
 * Until then the row is recorded as not_applicable with the reason.
 */
export interface ConsentCapableConnector {
  updateConsent?(
    ref: { object: string; id: string },
    c: {
      marketingEmail: boolean;
      doiConfirmedAt: string | null;
      withdrawnAt: string | null;
      textVersion: string | null;
      language: string | null;
    },
  ): Promise<void>;
}

async function runCrmConsent(d: MailDeps, tenantId: string, updateId: string, lastAttempt: boolean) {
  const load = await d.db.read(tenantId, async (q) => {
    const u = (await q.query("select * from crm_consent_update where tenant_id = $1 and id = $2", [tenantId, updateId]))
      .rows[0];
    if (!u || u.status !== "pending") return null;
    const s = (
      await q.query(
        "select crm_id, crm_object from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm' and crm_id is not null",
        [tenantId, u.lead_id],
      )
    ).rows[0];
    const c = (
      await q.query(
        "select withdrawn_at, doi_confirmed_at, notice_version, doi_language, language from consent_record where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'",
        [tenantId, u.lead_id],
      )
    ).rows[0];
    return {
      u,
      crmId: s?.crm_id as string | undefined,
      crmObject: (s?.crm_object as string | undefined) ?? "contact",
      c,
    };
  });
  if (!load) return;
  const finish = (status: "done" | "failed" | "not_applicable", detail: string | null) =>
    d.db.command(sys(tenantId, JOB_CRM_CONSENT), async (tx) => {
      await tx.q(
        "update crm_consent_update set status = $3, detail = $4, attempts = attempts + 1, done_at = now() where tenant_id = $1 and id = $2",
        [tenantId, updateId, status, detail],
      );
      await tx.audit(`crm.consent_${status}`, "lead", load.u.lead_id, {
        updateId,
        change: load.u.change,
        ...(detail ? { detail } : {}),
      });
    });
  if (!load.crmId)
    return void (await finish("not_applicable", "not in the CRM yet: the next push carries the consent state"));
  const crm = d.crm ? await d.crm.resolve(tenantId).catch(() => null) : null;
  const conn = crm && !("blocked" in crm) ? (crm.connector as ConsentCapableConnector) : null;
  if (!conn) return void (await finish("not_applicable", "no active CRM connection"));
  if (!conn.updateConsent)
    return void (await finish("not_applicable", "this CRM connector cannot write the consent field yet"));
  try {
    await conn.updateConsent(
      { object: load.crmObject, id: load.crmId },
      {
        marketingEmail: load.u.change === "confirmed" && !load.c?.withdrawn_at,
        doiConfirmedAt: load.c?.doi_confirmed_at?.toISOString?.() ?? null,
        withdrawnAt: load.c?.withdrawn_at?.toISOString?.() ?? null,
        textVersion: load.c?.notice_version ?? null,
        language: load.c?.doi_language ?? load.c?.language ?? null,
      },
    );
    await finish("done", null);
  } catch (e) {
    if (!lastAttempt) throw new Error("crm consent update failed; retrying");
    await finish("failed", "the CRM did not accept the consent update");
    void e;
  }
}

export function registerMailJobs(d: MailDeps) {
  d.jobs.register(JOB_DOI_SEND, (p, ctx) =>
    als.run(
      { tenantId: p.tenantId, jobId: ctx.jobId },
      async () => void (await runDoi(d, p.tenantId, (p as Required<JobPayload>).consentId!, "doi", ctx.lastAttempt)),
    ),
  );
  d.jobs.register(JOB_DOI_REMIND, (p, ctx) =>
    als.run(
      { tenantId: p.tenantId, jobId: ctx.jobId },
      async () =>
        void (await runDoi(d, p.tenantId, (p as Required<JobPayload>).consentId!, "doi_reminder", ctx.lastAttempt)),
    ),
  );
  d.jobs.register(JOB_NOTICE_SEND, (p, ctx) =>
    als.run(
      { tenantId: p.tenantId, jobId: ctx.jobId },
      async () => void (await runNotice(d, p.tenantId, (p as Required<JobPayload>).leadId!)),
    ),
  );
  d.jobs.register(JOB_CRM_CONSENT, (p, ctx) =>
    als.run({ tenantId: p.tenantId, jobId: ctx.jobId }, () =>
      runCrmConsent(d, p.tenantId, (p as Required<JobPayload>).updateId!, ctx.lastAttempt),
    ),
  );
  d.jobs.register(JOB_MAIL_SWEEP, (p, ctx) =>
    als.run({ tenantId: p.tenantId, jobId: ctx.jobId }, async () => {
      await sweepMail(d, p.tenantId);
      await reverifyDomain(d, p.tenantId).catch((e) =>
        log("warn", "domain re-check failed", { err: String((e as Error).message).slice(0, 200) }),
      );
    }),
  );
  d.jobs.register(JOB_MAIL_SWEEP_FANOUT, async () => {
    const ids = (await d.db.unscoped("select * from sched_tenant_ids()", [])).rows.map((r) => r.tenant_id as string);
    const slot = Math.floor(Date.now() / 600_000);
    for (const tenantId of ids)
      await d.db.command(sys(tenantId, JOB_MAIL_SWEEP_FANOUT), (tx) =>
        d.jobs.enqueue(
          tx.client,
          JOB_MAIL_SWEEP,
          { tenantId },
          { jobKey: `mail-sweep:${tenantId}:${slot}`, maxAttempts: 2 },
        ),
      );
  });
  d.jobs.schedule?.(JOB_MAIL_SWEEP_FANOUT, MAIL_SWEEP_CRON);
}

// ---------- public DOI pages (no login, visitor language, one click) ----------
export function registerDoiPublicRoutes(app: App, d: MailDeps) {
  const hashKey = (t: string) => repo.tenantHashKey(d.hashSecret, t);
  const langOf = (
    c: any,
    q: string | undefined,
    rec?: { doi_mail_language?: string | null; doi_language?: string | null; language?: string | null },
  ) =>
    q === "de" || q === "en"
      ? q
      : rec
        ? asLang(rec.doi_mail_language, rec.doi_language, rec.language)
        : acceptLang(c.req.header("accept-language"));
  const load = async (tok: string) => {
    const t = parseDoi(tok, hashKey);
    if (!t) return null;
    const x = await d.db.read(t.tenantId, async (q) => {
      const rec = (
        await q.query(
          "select id, lead_id, withdrawn_at, doi_status, doi_cycle, doi_expires_at, doi_language, doi_mail_language, doi_version, language, notice_id, notice_version from consent_record where tenant_id = $1 and id = $2 and purpose = 'marketing_email'",
          [t.tenantId, t.consentId],
        )
      ).rows[0];
      if (!rec) return null;
      const company = (await q.query("select name from tenant where id = $1", [t.tenantId])).rows[0]?.name as string;
      const policy = await mailPolicy(q, t.tenantId);
      const l = asLang(rec.doi_mail_language, rec.language);
      const text = rec.notice_id
        ? (
            await q.query("select body, version, valid_from from consent_notice where tenant_id = $1 and id = $2", [
              t.tenantId,
              rec.notice_id,
            ])
          ).rows[0]
        : rec.notice_version === DEFAULT_NOTICE_VERSION
          ? { body: DEFAULT_NOTICES.marketing_email[l], version: DEFAULT_NOTICE_VERSION, valid_from: null }
          : null;
      const ev =
        (await q.query("select event_id from lead where tenant_id = $1 and id = $2", [t.tenantId, rec.lead_id])).rows[0]
          ?.event_id ?? null;
      const logo = await brandHeader(q, t.tenantId, ev, company);
      return { rec, company, text, policy, logo };
    });
    if (!x) return null;
    // a link of an older cycle never acts on the current one
    const stale = t.cycle !== (Number(x.rec.doi_cycle) & 0xffff);
    return {
      ...t,
      ...x,
      stale,
      expired: t.expired || Boolean(x.rec.doi_expires_at && new Date(x.rec.doi_expires_at) < new Date()),
    };
  };
  const switcher = (path: string, l: Lang) =>
    `<p class="sub" style="margin-top:2rem"><a href="${esc(path)}?lang=${l === "de" ? "en" : "de"}" hreflang="${l === "de" ? "en" : "de"}">${PAGE[l].other}</a></p>`;
  const button = (label: string, l: Lang, primary = true) =>
    `<form method="post"><input type="hidden" name="lang" value="${l}"><button type="submit" class="${primary ? "primary" : "secondary"}">${esc(label)}</button></form>`;
  const invalid = (l: Lang) => publicPage(l, PAGE[l].invalidTitle, `<p>${PAGE[l].invalidBody}</p>`);
  const page = (c: any, status: 200 | 404 | 410, html: string) => c.body(html, status, PUBLIC_HEADERS);
  type X = NonNullable<Awaited<ReturnType<typeof load>>>;
  const foot = (x: X) => ({
    company: x.company,
    contactEmail: x.policy.contactEmail,
    privacyUrl: x.policy.privacyUrl,
    logoHtml: x.logo ? pageHeaderImg(x.logo) : null,
  });
  const expiredPage = (x: X, l: Lang) =>
    publicPage(
      l,
      PAGE[l].expiredTitle,
      `<p>${esc(PAGE[l].expiredBody(x.rec.doi_expires_at ? new Date(x.rec.doi_expires_at) : x.expires, x.policy.contactEmail))}</p>`,
      foot(x),
    );
  const stalePage = (x: X, l: Lang) =>
    publicPage(l, PAGE[l].staleTitle, `<p>${esc(PAGE[l].staleBody(x.policy.contactEmail))}</p>`, foot(x));
  const withdrawnPage = (x: X, l: Lang, path: string) =>
    publicPage(
      l,
      PAGE[l].declinedTitle,
      `<p>${esc(PAGE[l].withdrawnBody(x.policy.contactEmail))}</p>${switcher(path, l)}`,
      foot(x),
    );

  const show = (decline: boolean) => async (c: any) => {
    const tok = c.req.param("token");
    const x = await load(tok);
    const l = langOf(c, c.req.query("lang"), x?.rec);
    if (!x) return page(c, 404, invalid(l));
    const path = `/doi/${tok}${decline ? "/no" : ""}`;
    const P = PAGE[l];
    if (x.stale) return page(c, 410, stalePage(x, l));
    if (x.rec.withdrawn_at || x.rec.doi_status === "declined") return page(c, 200, withdrawnPage(x, l, path));
    if (x.rec.doi_status === "confirmed" && !decline)
      return page(
        c,
        200,
        publicPage(l, P.confirmedTitle, `<p>${esc(P.confirmedBody(x.company))}</p>${switcher(path, l)}`, foot(x)),
      );
    if (x.expired || x.rec.doi_status === "expired") return page(c, 410, expiredPage(x, l));
    const quote = x.text
      ? `<blockquote>${esc(x.text.body)}</blockquote><p class="sub">${esc(P.version(x.text.version, x.text.valid_from ? new Date(x.text.valid_from) : null))}</p>`
      : "";
    if (decline)
      return page(
        c,
        200,
        publicPage(
          l,
          P.declineTitle,
          `<p>${esc(P.declineLead(x.company))}</p>${button(P.declineButton, l)}${switcher(path, l)}`,
          foot(x),
        ),
      );
    return page(
      c,
      200,
      publicPage(
        l,
        P.confirmTitle,
        `<p>${esc(P.confirmLead(x.company))}</p>${quote}${button(P.confirmButton, l)}<p style="margin-top:1.2rem"><a href="/doi/${esc(tok)}/no?lang=${l}">${P.declineLink}</a></p>${switcher(path, l)}`,
        foot(x),
      ),
    );
  };

  const act = (decline: boolean) => async (c: any) => {
    const tok = c.req.param("token");
    const form = await c.req.parseBody().catch(() => ({}));
    const x = await load(tok);
    const l = langOf(c, typeof form.lang === "string" ? form.lang : c.req.query("lang"), x?.rec);
    if (!x) return page(c, 404, invalid(l));
    const P = PAGE[l];
    if (x.stale) return page(c, 410, stalePage(x, l));
    if (!decline && (x.expired || x.rec.doi_status === "expired")) return page(c, 410, expiredPage(x, l));
    const ip = clientIp(c);
    const out = await d.db.command(sys(x.tenantId, decline ? "doi.decline" : "doi.confirm"), async (tx) => {
      const rec = (
        await tx.q("select * from consent_record where tenant_id = $1 and id = $2 for update", [
          x.tenantId,
          x.consentId,
        ])
      ).rows[0];
      if (!rec) return "gone";
      // re-check the cycle under the row lock (a re-consent between load and lock)
      if ((Number(rec.doi_cycle) & 0xffff) !== x.cycle) return "stale";
      if (rec.withdrawn_at || rec.doi_status === "declined") return "withdrawn";
      // the evidence names the DOI mail (message, address hash, version cited) and its cycle
      // a click can come before the send job recorded its mail (the mail is out, the bookkeeping not yet):
      // the outbox row of this consent's DOI mail names the message and the address then
      const sent = rec.doi_recipient_hash
        ? null
        : (
            await tx.q(
              "select message_id, recipient_hash from mail_ref where tenant_id = $1 and consent_id = $2 order by created_at desc limit 1",
              [x.tenantId, x.consentId],
            )
          ).rows[0];
      const messageId = rec.doi_message_id ?? sent?.message_id ?? null;
      const recipientHash = rec.doi_recipient_hash ?? sent?.recipient_hash ?? null;
      const ev = [
        x.tenantId,
        rec.lead_id,
        rec.doi_version ?? rec.notice_version,
        l,
        ip,
        rec.doi_cycle,
        messageId,
        recipientHash,
      ];
      if (decline) {
        await tx.q(
          "update consent_record set doi_status = 'declined', doi_declined_at = now(), withdrawn_at = now(), updated_at = now() where tenant_id = $1 and id = $2",
          [x.tenantId, x.consentId],
        );
        await tx.q(
          "insert into consent_history (tenant_id, lead_id, purpose, change, method, notice_version, language, ip, doi_cycle, message_id, recipient_hash) values ($1, $2, 'marketing_email', 'doi_declined', 'doi_link', $3, $4, $5, $6, $7, $8)",
          ev,
        );
        const hash = recipientHash;
        if (hash)
          await tx.q(
            "insert into suppression (tenant_id, subject_hash, reason) values ($1, $2, 'declined') on conflict do nothing",
            [x.tenantId, hash],
          );
        await tx.audit("doi.declined", "lead", rec.lead_id, {
          consentId: x.consentId,
          language: l,
          cycle: rec.doi_cycle,
        });
        await queueCrmConsent(tx, d.jobs, x.tenantId, rec.lead_id, "withdrawn");
        return "declined";
      }
      if (rec.doi_status === "confirmed") return "confirmed";
      if (rec.doi_status !== "pending") return "expired";
      // doi_language = the page language at the click; doi_mail_language keeps the language of the mail
      await tx.q(
        "update consent_record set doi_status = 'confirmed', doi_confirmed_at = now(), doi_ip = $3, doi_language = $4, doi_recipient_hash = coalesce(doi_recipient_hash, $5), doi_message_id = coalesce(doi_message_id, $6), updated_at = now() where tenant_id = $1 and id = $2",
        [x.tenantId, x.consentId, ip, l, recipientHash, messageId],
      );
      await tx.q(
        "insert into consent_history (tenant_id, lead_id, purpose, change, method, notice_version, language, ip, doi_cycle, message_id, recipient_hash) values ($1, $2, 'marketing_email', 'doi_confirmed', 'doi_link', $3, $4, $5, $6, $7, $8)",
        ev,
      );
      await tx.audit("doi.confirmed", "lead", rec.lead_id, {
        consentId: x.consentId,
        language: l,
        version: rec.doi_version ?? rec.notice_version,
        cycle: rec.doi_cycle,
      });
      await queueCrmConsent(tx, d.jobs, x.tenantId, rec.lead_id, "confirmed");
      return "confirmed";
    });
    if (out === "gone") return page(c, 404, invalid(l));
    if (out === "stale") return page(c, 410, stalePage(x, l));
    if (out === "expired") return page(c, 410, expiredPage(x, l));
    if (out === "declined")
      return page(
        c,
        200,
        publicPage(l, P.declinedTitle, `<p>${esc(P.declinedBody(x.company, x.policy.contactEmail))}</p>`, foot(x)),
      );
    if (out === "withdrawn") return page(c, 200, withdrawnPage(x, l, `/doi/${tok}`));
    return page(c, 200, publicPage(l, P.confirmedTitle, `<p>${esc(P.confirmedBody(x.company))}</p>`, foot(x)));
  };

  app.get("/doi/:token", show(false));
  app.post("/doi/:token", act(false));
  app.get("/doi/:token/no", show(true));
  app.post("/doi/:token/no", act(true));
}

// ---------- console API: mail policy, DOI overview ----------
export const PolicyBody = z
  .object({
    doiTiming: z.enum(["on_sync", "day_end"]),
    doiReminderDays: z.number().int().min(0).max(13),
    doiExpiryDays: z.number().int().min(1).max(30),
    noticeMail: z.boolean(),
    privacyUrl: z
      .url({ protocol: /^https$/, error: "Enter the full address of your privacy notice, starting with https://" })
      .max(500)
      .nullable(),
    contactEmail: EmailAddress("Enter an e-mail address visitors can write to, e.g. datenschutz@kessler.example")
      .nullable()
      .optional(),
  })
  .strict()
  .refine((p) => p.doiReminderDays < p.doiExpiryDays, {
    message: "the reminder must come before the link expires",
    path: ["doiReminderDays"],
  });

export function registerMailPolicyRoutes(app: App, d: Pick<MailDeps, "db">, h: RouteHelpers) {
  const { need, body, ctxOf } = h;
  app.get("/api/mail/policy", async (c) => {
    const p = need(c, "privacy.manage");
    const policy = await d.db.read(p.tenantId, (q) => mailPolicy(q, p.tenantId));
    // what still stops confirmation e-mails, in words for the console
    return c.json({ policy, defaults: DEFAULT_MAIL_POLICY, missing: policy.privacyUrl ? [] : ["privacy_url"] });
  });
  app.put("/api/mail/policy", async (c) => {
    const p = need(c, "privacy.manage");
    const b = await body(c, PolicyBody);
    await d.db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        `insert into mail_policy (tenant_id, doi_timing, doi_reminder_days, doi_expiry_days, notice_mail, privacy_url, contact_email, updated_by) values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (tenant_id) do update set doi_timing = excluded.doi_timing, doi_reminder_days = excluded.doi_reminder_days, doi_expiry_days = excluded.doi_expiry_days, notice_mail = excluded.notice_mail, privacy_url = excluded.privacy_url, contact_email = excluded.contact_email, updated_by = excluded.updated_by, updated_at = now()`,
        [
          p.tenantId,
          b.doiTiming,
          b.doiReminderDays,
          b.doiExpiryDays,
          b.noticeMail,
          b.privacyUrl,
          b.contactEmail ?? null,
          p.ref,
        ],
      );
      // a blocked DOI waiting for the privacy URL goes out at the next sweep
      if (b.privacyUrl)
        await tx.q(
          "update consent_record set doi_retry_at = null where tenant_id = $1 and doi_block = 'privacy_url_missing'",
          [p.tenantId],
        );
      await tx.audit("mail.policy_changed", "tenant", p.tenantId, {
        ...b,
        contactEmail: b.contactEmail ? "(set)" : null,
      });
    });
    return c.json({ policy: { ...b, contactEmail: b.contactEmail ?? null } });
  });

  // DOI overview per event: one bucket per record (declined stays declined), confirmed-then-
  // unsubscribed apart, mails counted from the sent DOI messages; the held list (no addresses)
  app.get("/api/privacy/doi", async (c) => {
    const p = need(c, "privacy.manage");
    const ev = c.req.query("event");
    if (ev && !repo.isUuid(ev)) fail(404, "not found");
    const r = await d.db.read(p.tenantId, async (q) => {
      const base =
        "from consent_record r join lead l on l.tenant_id = r.tenant_id and l.id = r.lead_id where r.tenant_id = $1 and r.purpose = 'marketing_email' and l.deleted_at is null and ($2::uuid is null or l.event_id = $2)";
      const states = (
        await q.query(
          `select case when r.doi_status = 'declined' then 'declined'
                     when r.withdrawn_at is not null and r.doi_confirmed_at is not null then 'unsubscribed'
                     when r.withdrawn_at is not null then 'withdrawn'
                     else r.doi_status end as k, count(*)::int as n ${base} and r.doi_status <> 'not_required' group by 1`,
          [p.tenantId, ev ?? null],
        )
      ).rows;
      const mails = (
        await q.query(
          "select m.kind as k, count(*)::int as n from email_message m join lead l on l.tenant_id = m.tenant_id and l.id = m.lead_id where m.tenant_id = $1 and m.kind in ('doi', 'doi_reminder') and m.status = 'sent' and ($2::uuid is null or l.event_id = $2) group by 1",
          [p.tenantId, ev ?? null],
        )
      ).rows;
      const blocked = (
        await q.query(
          `select r.doi_block as k, count(*)::int as n ${base} and r.withdrawn_at is null and r.doi_status in ('pending', 'held') and r.doi_block is not null and r.doi_block <> 'waiting_for_address' group by 1`,
          [p.tenantId, ev ?? null],
        )
      ).rows;
      const held = (
        await q.query(
          `select l.id, l.contact ->> 'company' as company, l.captured_at ${base} and r.doi_status = 'held' and r.withdrawn_at is null order by l.captured_at desc limit 50`,
          [p.tenantId, ev ?? null],
        )
      ).rows;
      const policy = await mailPolicy(q, p.tenantId);
      return { states, mails, blocked, held, policy };
    });
    const by = (k: string) => r.states.find((x) => x.k === k)?.n ?? 0;
    return c.json({
      states: Object.fromEntries(
        (["held", "pending", "confirmed", "declined", "expired", "unsubscribed", "withdrawn"] as const).map((k) => [
          k,
          by(k),
        ]),
      ),
      sent: r.mails.find((x) => x.k === "doi")?.n ?? 0,
      reminded: r.mails.find((x) => x.k === "doi_reminder")?.n ?? 0,
      // kept for older consoles (withdrawn = every withdrawal, incl. declined/unsubscribed)
      withdrawn: by("withdrawn") + by("unsubscribed") + by("declined"),
      blocked: Object.fromEntries(r.blocked.map((x) => [x.k, x.n])),
      held: r.held.map((x) => ({ leadId: x.id, company: x.company, capturedAt: x.captured_at, label: DOI_LABEL.held })),
      timing: r.policy.doiTiming,
      missing: r.policy.privacyUrl ? [] : ["privacy_url"],
    });
  });

  app.get("/api/leads/:id/consent", async (c) => {
    const p = need(c, "lead.read");
    const id = uuidParam(c, "id");
    const row = await d.db.read(p.tenantId, (q) => repo.getLead(q, p.tenantId, id));
    if (!row || !can(p, "lead.read", { eventId: row.eventId }).allow) fail(404, "not found");
    if (p.kind === "user" && p.role === "booth_staff" && row!.capturedByPrincipal !== p.ref) fail(404, "not found");
    return c.json(await d.db.read(p.tenantId, (q) => consentView(q, p.tenantId, id)));
  });
}

/** the marketing state of a lead in words the console and exports share */
export type MarketingState =
  | "none"
  | "held"
  | "pending"
  | "confirmed"
  | "declined"
  | "unsubscribed"
  | "withdrawn"
  | "expired"
  | "suppressed"
  | "not_at_capture";
export function marketingState(r: any, suppressed = false): MarketingState {
  if (!r) return "none";
  if (r.doi_status === "declined") return "declined";
  if (r.withdrawn_at) return r.doi_confirmed_at ? "unsubscribed" : "withdrawn";
  if (r.doi_status === "not_required") return "not_at_capture";
  if (r.doi_status === "confirmed") return suppressed ? "suppressed" : "confirmed";
  return r.doi_status as MarketingState;
}

/** Consent + DOI state of one lead, as the console and the API show it (no IP, no signature). */
export async function consentView(q: Queryable, tenantId: string, leadId: string) {
  const r = (
    await q.query(
      "select cr.*, lead_marketing_permission(cr.tenant_id, cr.lead_id) as permitted, exists (select 1 from suppression s where s.tenant_id = cr.tenant_id and s.subject_hash = cr.doi_recipient_hash) as suppressed from consent_record cr where cr.tenant_id = $1 and cr.lead_id = $2 and cr.purpose = 'marketing_email'",
      [tenantId, leadId],
    )
  ).rows[0];
  if (!r) return { marketingEmail: null, marketingPermission: false };
  return {
    marketingPermission: Boolean(r.permitted),
    marketingEmail: {
      given: !r.withdrawn_at,
      state: marketingState(r, r.suppressed),
      method: r.method,
      recordedBy: r.recorded_by,
      textVersionId: r.text_version_id,
      version: r.notice_version,
      language: r.language,
      givenAt: r.given_at,
      withdrawnAt: r.withdrawn_at,
      hasSignature: r.has_signature,
      doi: {
        status: r.doi_status as DoiState,
        label: DOI_LABEL[r.doi_status as DoiState],
        block: r.doi_block,
        sentAt: r.doi_sent_at,
        remindedAt: r.doi_reminded_at,
        expiresAt: r.doi_expires_at,
        confirmedAt: r.doi_confirmed_at,
        language: r.doi_language,
        mailLanguage: r.doi_mail_language,
        cycle: r.doi_cycle,
      },
    },
  };
}
