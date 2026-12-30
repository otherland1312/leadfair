// @relation(US-117-AC3, US-116, scope=file)
// Setup checklist items beyond the wizard steps and the notice e-mail:
//   consent_text  every language of the event needs a published consent text AND a published notice
//                 text (consent_text_current). Blocking once the event starts in <= 72 h (in the
//                 event's time zone) and until it ends; the event managers get ONE e-mail (setup_notice).
//   badges        a badge source was chosen after a test; a to-do, never blocking.
import type { Db, Queryable, Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import type { MailProvider } from "../mail/provider.ts";
import { log } from "../obs/log.ts";
import { purgeImports } from "../import/routes.ts";

export const BLOCK_HOURS = 72;
export const PURPOSES = ["marketing_email", "capture_notice"] as const;
export const JOB_SETUP_NOTICE = "setup.notice";
export const JOB_SETUP_SWEEP = "setup.sweep";
export const JOB_SETUP_FANOUT = "setup.sweep_fanout";
const SWEEP_CRON = "17 * * * *";

export interface ChecklistItem {
  key: "consent_text" | "badges";
  state: "done" | "todo" | "blocking";
  /** consent_text: per missing language the missing purposes */
  missing?: { language: string; purposes: string[] }[];
  /** hours until the first day starts (event time zone); negative while it runs */
  hoursToStart?: number | null;
  /** calendar days until the first day (event time zone): 0 = today */
  daysToStart?: number | null;
  notice?: { sentAt: string; recipients: number } | null;
  kind?: string | null;
}

export async function checklist(
  q: Queryable,
  tenantId: string,
  eventId: string,
): Promise<{ items: ChecklistItem[]; blocking: number }> {
  const ev = (
    await q.query(
      `select languages, starts_on, ends_on,
              extract(epoch from ((starts_on::timestamp at time zone time_zone) - now())) / 3600 as hours_to_start,
              ((ends_on + 1)::timestamp at time zone time_zone) > now() as not_over,
              starts_on - (now() at time zone time_zone)::date as days_to_start
       from event where tenant_id = $1 and id = $2`,
      [tenantId, eventId],
    )
  ).rows[0];
  const langs: string[] = ev?.languages?.length ? ev.languages : ["en"];
  const texts = (
    await q.query("select purpose, language from consent_text_current where tenant_id = $1 and language = any($2)", [
      tenantId,
      langs,
    ])
  ).rows;
  const missing = langs
    .map((language) => ({
      language,
      purposes: PURPOSES.filter((p) => !texts.some((t) => t.purpose === p && t.language === language)) as string[],
    }))
    .filter((m) => m.purposes.length);
  const hours = ev?.starts_on ? Math.round(Number(ev.hours_to_start)) : null;
  const near = hours !== null && hours <= BLOCK_HOURS && ev?.not_over !== false;
  const notice = (
    await q.query(
      "select sent_at, recipients from setup_notice where tenant_id = $1 and event_id = $2 and kind = 'consent_text_missing'",
      [tenantId, eventId],
    )
  ).rows[0];
  const badge = (
    await q.query("select kind from badge_source where tenant_id = $1 and event_id = $2", [tenantId, eventId])
  ).rows[0];
  const items: ChecklistItem[] = [
    {
      key: "consent_text",
      state: missing.length ? (near ? "blocking" : "todo") : "done",
      missing,
      hoursToStart: hours,
      daysToStart: ev?.starts_on ? Number(ev.days_to_start) : null,
      notice: notice ? { sentAt: new Date(notice.sent_at).toISOString(), recipients: notice.recipients } : null,
    },
    { key: "badges", state: badge ? "done" : "todo", kind: badge?.kind ?? null },
  ];
  return { items, blocking: items.filter((i) => i.state === "blocking").length };
}

export interface NoticeDeps {
  db: Db;
  jobs: JobRunner;
  mail: MailProvider;
  mailFrom: string;
  consoleUrl: string;
}

const sys = (tenantId: string, job: string) => ({ tenantId, actor: { type: "system" as const, id: job } });

/** Queue the one notice e-mail when the item is blocking and none was sent yet (cheap; idempotent by job key). */
export async function queueNoticeIfBlocking(jobs: JobRunner, tx: Tx, eventId: string, items: ChecklistItem[]) {
  const ct = items.find((i) => i.key === "consent_text");
  if (ct?.state !== "blocking" || ct.notice) return false;
  await jobs.enqueue(
    tx.client,
    JOB_SETUP_NOTICE,
    { tenantId: tx.ctx.tenantId, eventId },
    { jobKey: `setup-notice:${tx.ctx.tenantId}:${eventId}`, maxAttempts: 5 },
  );
  return true;
}

/** Send the notice for one event (inside one transaction: no row without a sent mail, no second mail). */
export async function sendNotice(d: NoticeDeps, tenantId: string, eventId: string): Promise<boolean> {
  return d.db.command(sys(tenantId, JOB_SETUP_NOTICE), async (tx) => {
    const { items } = await checklist(tx.client, tenantId, eventId);
    const ct = items.find((i) => i.key === "consent_text")!;
    if (ct.state !== "blocking") return false;
    const ev = (
      await tx.q("select name, starts_on::text as starts_on from event where tenant_id = $1 and id = $2", [
        tenantId,
        eventId,
      ])
    ).rows[0];
    // the event's managers; without one, the workspace owners and admins
    const managers = (
      await tx.q(
        `select distinct u.email, m.role from membership m join app_user u on u.id = m.user_id
         where m.tenant_id = $1 and u.email is not null and ((m.role = 'event_manager' and (m.event_scopes is null or $2 = any(m.event_scopes))) or m.role in ('owner', 'admin'))`,
        [tenantId, eventId],
      )
    ).rows as { email: string; role: string }[];
    const em = managers.filter((m) => m.role === "event_manager");
    const to = [...new Set((em.length ? em : managers).map((m) => m.email))];
    // nobody to tell: no row, so a later sweep tries again once someone can receive it
    if (!to.length) {
      log("warn", "setup notice: no event manager, owner or admin with an e-mail", { tenantId, eventId });
      return false;
    }
    const ins = await tx.q(
      "insert into setup_notice (tenant_id, event_id, kind, detail, recipients) values ($1, $2, 'consent_text_missing', $3, $4) on conflict do nothing returning sent_at",
      [tenantId, eventId, { missing: ct.missing }, to.length],
    );
    if (!ins.rows[0]) return false;
    const langName = (l: string) => (l === "de" ? "German / Deutsch" : l === "en" ? "English" : l);
    const list = (ct.missing ?? [])
      .map(
        (m) =>
          `- ${langName(m.language)}: ${m.purposes.map((p) => (p === "marketing_email" ? "consent text (Einwilligung)" : "notice text (Datenschutzhinweise)")).join(", ")}`,
      )
      .join("\n");
    const link = `${d.consoleUrl.replace(/\/$/, "")}/privacy`;
    let sent = 0;
    for (const addr of to) {
      // one failing address does not resend to the others: count, and retry only when nobody got it
      try {
        await d.mail.send({
          from: { name: "leadfair", address: d.mailFrom },
          to: addr,
          subject: `${ev.name}: consent text missing / Einwilligungstext fehlt`,
          text: [
            `${ev.name} starts on ${ev.starts_on}. The phones cannot show these texts yet:`,
            list,
            "",
            `Publish them in Privacy: ${link}`,
            "Until then staff cannot record consent in these languages.",
            "",
            `${ev.name} beginnt am ${ev.starts_on}. Diese Texte fehlen noch auf den Telefonen. Bitte unter „Datenschutz“ veröffentlichen: ${link}`,
          ].join("\n"),
          attachments: [],
          messageId: `setup-notice-${tenantId}-${eventId}`,
          tags: { tenant: tenantId, message: `setup-notice-${eventId}`, kind: "setup_notice" },
        });
        sent++;
      } catch (e) {
        log("warn", "setup notice: one recipient failed", {
          tenantId,
          eventId,
          err: String((e as Error).message).slice(0, 120),
        });
      }
    }
    if (!sent) throw new Error("setup notice: no recipient could be reached; retrying");
    await tx.q(
      "update setup_notice set recipients = $3 where tenant_id = $1 and event_id = $2 and kind = 'consent_text_missing'",
      [tenantId, eventId, sent],
    );
    await tx.audit("setup.notice_sent", "event", eventId, {
      kind: "consent_text_missing",
      recipients: to.length,
      missing: ct.missing,
    });
    return true;
  });
}

/** Hourly per tenant: notices for events that became blocking, and the import retention. */
export async function sweepTenant(d: NoticeDeps, tenantId: string) {
  const evs = (
    await d.db.read(tenantId, (q) =>
      q.query(
        `select e.id from event e where e.tenant_id = $1 and e.deleted_at is null and e.starts_on is not null
           and ((e.starts_on::timestamp at time zone e.time_zone) - now()) <= interval '${BLOCK_HOURS} hours'
           and ((e.ends_on + 1)::timestamp at time zone e.time_zone) > now()
           and not exists (select 1 from setup_notice n where n.tenant_id = e.tenant_id and n.event_id = e.id and n.kind = 'consent_text_missing')`,
        [tenantId],
      ),
    )
  ).rows;
  let sent = 0;
  for (const e of evs) if (await sendNotice(d, tenantId, e.id)) sent++;
  const purged = await d.db.command(sys(tenantId, JOB_SETUP_SWEEP), (tx) => purgeImports(tx as never));
  return { sent, purged };
}

export function registerSetupJobs(d: NoticeDeps) {
  d.jobs.register(JOB_SETUP_NOTICE, async (p) => {
    const { tenantId, eventId } = p as { tenantId: string; eventId: string };
    await sendNotice(d, tenantId, eventId);
  });
  d.jobs.register(JOB_SETUP_SWEEP, async (p) => {
    const r = await sweepTenant(d, p.tenantId);
    if (r.sent || r.purged) log("info", "setup sweep", { tenantId: p.tenantId, ...r });
  });
  d.jobs.register(JOB_SETUP_FANOUT, async () => {
    const ids = (await d.db.unscoped("select * from sched_tenant_ids()", [])).rows.map((r) => r.tenant_id as string);
    const slot = Math.floor(Date.now() / 3_600_000);
    for (const tenantId of ids)
      await d.db.command(sys(tenantId, JOB_SETUP_FANOUT), (tx) =>
        d.jobs.enqueue(
          tx.client,
          JOB_SETUP_SWEEP,
          { tenantId },
          { jobKey: `setup-sweep:${tenantId}:${slot}`, maxAttempts: 2 },
        ),
      );
  });
  d.jobs.schedule?.(JOB_SETUP_FANOUT, SWEEP_CRON);
}
