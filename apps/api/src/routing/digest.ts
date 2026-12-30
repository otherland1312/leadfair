// @relation(US-344-AC3, scope=file)
// One digest per owner and day with their new A/B conversations. A daily cron fans
// out per workspace; each owner gets at most one mail per day (owner_digest primary key), also when
// the job runs twice. Owners are members (routing rules reference membership); the mail goes to the
// login e-mail. The conversation list carries name, company, rating and intention only.
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import type { MailProvider } from "../mail/provider.ts";
import { als, log } from "../obs/log.ts";

export const JOB_DIGEST_FANOUT = "routing.digest_fanout";
export const JOB_DIGEST = "routing.digest";
export const DIGEST_CRON = "0 7 * * *";

export interface DigestDeps {
  db: Db;
  jobs: JobRunner;
  mail?: MailProvider;
  mailFrom?: string;
  consoleUrl?: string;
  digestCron?: string | false;
}

const sys = (tenantId: string) => ({ tenantId, actor: { type: "system" as const, id: JOB_DIGEST } });

/** The digest of one workspace for `day` (UTC date): conversations rated A/B, assigned to the owner, captured in the 24 h before the day starts or on it. */
export async function runDigest(
  d: DigestDeps,
  tenantId: string,
  now = new Date(),
): Promise<{ owners: number; conversations: number }> {
  if (!d.mail) return { owners: 0, conversations: 0 };
  const day = now.toISOString().slice(0, 10);
  const rows = await d.db.read(tenantId, (q) =>
    q.query(
      `select l.owner_user_id, u.email, lc_rating_level(e.rating, l.rating) ->> 'label_en' as rating, l.intention, l.contact ->> 'firstName' as first_name, l.contact ->> 'lastName' as last_name, l.contact ->> 'company' as company, e.name as event
       from lead l join app_user u on u.id = l.owner_user_id join membership m on m.tenant_id = l.tenant_id and m.user_id = l.owner_user_id
         -- only conversations of events the recipient may see
         and (m.role in ('owner', 'admin') or m.event_scopes is null or l.event_id = any(m.event_scopes)) join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
       where l.tenant_id = $1 and l.deleted_at is null and l.erased_at is null and l.status <> 'discarded' and u.email is not null
         -- the top levels of the event's scale (top two; only the top one on a two-level scale), rating switched on
         and lc_rating_index(e.rating, l.rating) < least(2, jsonb_array_length(e.rating -> 'levels') - 1)
         and l.captured_at >= $2::timestamptz - interval '24 hours' and l.captured_at < $2::timestamptz
         and not exists (select 1 from owner_digest g where g.tenant_id = l.tenant_id and g.user_id = l.owner_user_id and g.day = $3::date)
       order by l.owner_user_id, lc_rating_index(e.rating, l.rating), l.captured_at`,
      [tenantId, now.toISOString(), day],
    ),
  );
  const byOwner = new Map<string, { email: string; items: any[] }>();
  for (const r of rows.rows) {
    const o: { email: string; items: any[] } = byOwner.get(r.owner_user_id) ?? { email: r.email, items: [] };
    o.items.push(r);
    byOwner.set(r.owner_user_id, o);
  }
  let sent = 0;
  let total = 0;
  for (const [userId, o] of byOwner) {
    // claim the day first: a second run (or a crash after the send) never mails twice
    const claimed = await d.db.command(sys(tenantId), async (tx) => {
      const c = await tx.q(
        "insert into owner_digest (tenant_id, user_id, day, conversations) values ($1, $2, $3, $4) on conflict do nothing returning 1",
        [tenantId, userId, day, o.items.length],
      );
      if (c.rowCount) await tx.audit("routing.digest_sent", "member", userId, { day, conversations: o.items.length });
      return (c.rowCount ?? 0) > 0;
    });
    if (!claimed) continue;
    const lines = o.items.map(
      (x) =>
        `${x.rating}  ${[x.first_name, x.last_name].filter(Boolean).join(" ") || "(no name)"}${x.company ? `, ${x.company}` : ""}${x.intention ? ` — ${x.intention}` : ""}  (${x.event})`,
    );
    await d.mail.send({
      from: { name: "leadfair", address: d.mailFrom ?? "no-reply@leadfair.local" },
      to: o.email,
      subject: `leadfair: ${o.items.length} new top-rated ${o.items.length === 1 ? "conversation" : "conversations"} for you`,
      text: [
        `Your new top-rated conversations of the last 24 hours (${day}):`,
        "",
        ...lines,
        "",
        d.consoleUrl
          ? `Open them in leadfair: ${d.consoleUrl.replace(/\/$/, "")}/leads`
          : "Open them in the leadfair console.",
      ].join("\n"),
      attachments: [],
      messageId: `digest-${tenantId}-${userId}-${day}@leadfair`,
      tags: { tenant: tenantId, message: `${userId}:${day}`, kind: "owner_digest" },
    });
    sent++;
    total += o.items.length;
  }
  return { owners: sent, conversations: total };
}

export function registerRoutingJobs(d: DigestDeps) {
  d.jobs.register(JOB_DIGEST_FANOUT, async () => {
    const ids = (await d.db.unscoped("select * from sched_tenant_ids()", [])).rows.map((r) => r.tenant_id as string);
    const day = new Date().toISOString().slice(0, 10);
    for (const tenantId of ids)
      await d.db.command(sys(tenantId), (tx) =>
        d.jobs.enqueue(tx.client, JOB_DIGEST, { tenantId }, { jobKey: `digest:${tenantId}:${day}`, maxAttempts: 3 }),
      );
  });
  d.jobs.register(JOB_DIGEST, (p, ctx) =>
    als.run({ tenantId: p.tenantId, jobId: ctx.jobId }, async () => {
      const r = await runDigest(d, p.tenantId);
      log("info", "owner digest", r);
    }),
  );
  if (d.digestCron !== false) d.jobs.schedule?.(JOB_DIGEST_FANOUT, d.digestCron ?? DIGEST_CRON);
}
