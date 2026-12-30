// @relation(US-343, US-119, scope=file)
// Anti-abuse gate for every mail the platform sends for a tenant: DOI,
// reminder, Art. 14 notice and follow-up. A tenant sends only with a paid licence, after its first
// days, from its verified domain, within the daily cap, and never to a suppressed address.
import type { Queryable } from "@leadfair/db";

export interface MailLimits {
  // @relation(US-343-AC1, scope=range_start)
  /** all mails of a tenant per 24 h (default 200) */
  dailyCapPerTenant: number;
  // @relation(US-343-AC1, scope=range_end)
  perRecipientPer24h: number;
  // @relation(US-343-AC2, scope=range_start)
  /** a workspace younger than this sends nothing */
  newWorkspaceDays: number;
  // @relation(US-343-AC2, scope=range_end)
  /**
   * hosted edition: a tenant sends only for events with a paid licence (no free workspace sends
   * marketing mail through the shared platform). The self-hosted edition has no licences.
   */
  requirePaidLicence: boolean;
}
/** MAIL_NEW_WORKSPACE_DAYS; default 3 days on the hosted service, none when self-hosted */
export const newWorkspaceDays = (requirePaidLicence: boolean, env: Record<string, string | undefined> = process.env) =>
  Number(env.MAIL_NEW_WORKSPACE_DAYS ?? (requirePaidLicence ? 3 : 0));

export type WorkspaceBlock = "no_paid_licence" | "workspace_too_new" | "domain_unverified";
export type CapBlock = "tenant_daily_cap" | "recipient_cap";

export const BLOCK_STATUS: Record<string, 403 | 409 | 429> = {
  no_paid_licence: 403,
  workspace_too_new: 403,
  domain_unverified: 409,
  tenant_daily_cap: 429,
  recipient_cap: 429,
};

/** paid licence for the event (event pass) or a seat pool, still valid */
export async function hasPaidLicence(q: Queryable, tenantId: string, eventId: string): Promise<boolean> {
  const r = await q.query(
    `select 1 from licence l where l.tenant_id = $1 and l.status = 'active' and (l.valid_until is null or l.valid_until > now())
       and ((l.kind = 'event_pass' and l.event_id = $2) or l.kind = 'seat_pool') limit 1`,
    [tenantId, eventId],
  );
  return Boolean(r.rowCount);
}

export async function workspaceBlock(
  q: Queryable,
  tenantId: string,
  eventId: string,
  limits: Pick<MailLimits, "newWorkspaceDays" | "requirePaidLicence">,
): Promise<WorkspaceBlock | null> {
  if (limits.requirePaidLicence && !(await hasPaidLicence(q, tenantId, eventId))) return "no_paid_licence";
  const t = (
    await q.query("select created_at < now() - make_interval(days => $2) as old from tenant where id = $1", [
      tenantId,
      limits.newWorkspaceDays,
    ])
  ).rows[0];
  if (!t?.old) return "workspace_too_new";
  const dom = await q.query(
    "select 1 from sending_domain where tenant_id = $1 and deleted_at is null and status = 'active'",
    [tenantId],
  );
  if (!dom.rowCount) return "domain_unverified";
  return null;
}

/**
 * call inside the transaction that inserts the email_message row; the advisory lock makes
 * parallel senders of one tenant count one after another.
 */
export async function capBlock(
  tx: Queryable,
  tenantId: string,
  recipientHash: string,
  limits: Pick<MailLimits, "dailyCapPerTenant" | "perRecipientPer24h">,
  kind: "followup" | "visitor" = "followup",
): Promise<CapBlock | null> {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 4405))", [`${tenantId}:followup`]);
  // the tenant cap counts every mail; the recipient cap counts follow-ups (or the DOI/notice mails) to that address
  const kinds = kind === "followup" ? ["followup"] : ["doi", "doi_reminder", "notice"];
  const sent = (
    await tx.query(
      "select count(*)::int as tenant, count(*) filter (where recipient_hash = $2 and kind = any($3::text[]))::int as recipient from email_message where tenant_id = $1 and status in ('queued', 'sending', 'sent') and created_at > now() - interval '24 hours'",
      [tenantId, recipientHash, kinds],
    )
  ).rows[0];
  if (sent.recipient >= limits.perRecipientPer24h) return "recipient_cap";
  if (sent.tenant >= limits.dailyCapPerTenant) return "tenant_daily_cap";
  return null;
}

export async function isSuppressed(q: Queryable, tenantId: string, recipientHash: string): Promise<boolean> {
  return Boolean(
    (await q.query("select 1 from suppression where tenant_id = $1 and subject_hash = $2", [tenantId, recipientHash]))
      .rowCount,
  );
}

export interface MailPolicy {
  doiTiming: "on_sync" | "day_end";
  doiReminderDays: number;
  doiExpiryDays: number;
  noticeMail: boolean;
  privacyUrl: string | null;
  /** the controller's contact (Reply-To, contact line, visitor pages) */
  contactEmail: string | null;
}
export const DEFAULT_MAIL_POLICY: MailPolicy = {
  doiTiming: "on_sync",
  doiReminderDays: 3,
  doiExpiryDays: 14,
  noticeMail: false,
  privacyUrl: null,
  contactEmail: null,
};
export async function mailPolicy(q: Queryable, tenantId: string): Promise<MailPolicy> {
  const r = (await q.query("select * from mail_policy where tenant_id = $1", [tenantId])).rows[0];
  if (!r) return DEFAULT_MAIL_POLICY;
  return {
    doiTiming: r.doi_timing,
    doiReminderDays: r.doi_reminder_days,
    doiExpiryDays: r.doi_expiry_days,
    noticeMail: r.notice_mail,
    privacyUrl: r.privacy_url,
    contactEmail: r.contact_email ?? null,
  };
}
