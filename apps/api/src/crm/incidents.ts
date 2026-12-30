// @relation(US-337, REQ-F-064, REQ-NF-015, scope=file)
// CRM outage model. One incident instead of hundreds of red rows:
//   - a 5xx, a network error / timeout or a 401 (token revoked, refresh refused) is an outage signal,
//     never a lead error: the lead is retried quietly while the streak is younger than the threshold
//     (2 min), then paused (lead_sync.status = 'paused' -> the booth shows "Saved. CRM is paused; we
//     send automatically" through crm_status) and counted on the one open incident of the workspace
//   - 401: the CRM admins (owner / admin) get exactly one reconnect mail per incident
//   - a probe job checks the CRM every probeMs; the first successful CRM call (probe or a push) closes
//     the incident and drains the paused leads through the normal per-lead push (step journal: a write
//     whose response was lost is found again, so the drain writes nothing twice)
//   - the console banner reads GET /api/crm/incidents: cause, start, paused, "n leads sent after the outage"
import type { Db, Tx } from "@leadfair/db";
import { ConnectorError } from "@leadfair/connector-sdk";
import type { JobRunner } from "@leadfair/jobs";
import type { MailProvider } from "../mail/provider.ts";
import { log } from "../obs/log.ts";

export const JOB_CRM_PROBE = "crm.incident_probe";
export const JOB_CRM_PUSH_NAME = "crm.push";

export interface IncidentConfig {
  // @relation(US-337, scope=range_start)
  /** an outage streak this long opens the incident (2 min) */
  thresholdMs: number;
  // @relation(US-337, scope=range_end)
  /** probe interval while an incident is open */
  probeMs: number;
  /** quiet retry interval of a lead before the incident opens */
  retryMs: number;
  /** a lead that keeps failing this long (while others go through) goes to the error queue */
  giveUpMs: number;
}
export const INCIDENT_DEFAULTS: IncidentConfig = {
  thresholdMs: 120_000,
  probeMs: 30_000,
  retryMs: 20_000,
  giveUpMs: 900_000,
};

export const PAUSED_REASON = "Saved. CRM is paused; we send automatically";
export const RETRYING_REASON = "CRM not reachable; retrying automatically";

export type OutageCause = "unavailable" | "auth";
/** 5xx / network / timeout -> unavailable; 401 (or a refused token refresh) -> auth; everything else is the lead's own error */
export function outageCause(e: unknown): OutageCause | null {
  if (!(e instanceof ConnectorError) || e.rateLimited || e.deferMs) return null;
  if (e.status === 401 || e.code === "AUTH" || e.code === "BAD_HOST") return "auth";
  if (e.status !== undefined && e.status >= 500) return "unavailable";
  if (e.status === undefined && (e.code === "TIMEOUT" || e.code === "NETWORK" || e.code === "UNAVAILABLE"))
    return "unavailable";
  return null;
}

const sys = (tenantId: string, id: string) => ({ tenantId, actor: { type: "system" as const, id } });

export interface OutageDeps {
  db: Db;
  jobs: JobRunner;
  incident: IncidentConfig;
  mail?: MailProvider;
  mailFrom?: string;
  consoleUrl?: string;
}

/**
 * One lead met an outage signal. Inside the threshold: retry quietly (returns retryInMs). Past it: the
 * incident is opened (once) and the lead paused; it is drained when the CRM answers again.
 */
export async function onOutage(
  d: OutageDeps,
  tenantId: string,
  leadId: string,
  crmKey: string,
  cause: OutageCause,
  code: string | null,
  log_: (tx: Tx, msg: string) => Promise<void>,
): Promise<
  | { paused: true; incidentId: string; opened: boolean }
  | { paused: false; retryInMs: number }
  | { paused: false; giveUp: string }
> {
  const out = await d.db.command(sys(tenantId, "crm-incident"), async (tx) => {
    const h = (
      await tx.q(
        `insert into crm_health (tenant_id, integration_key, failing_since, last_error_code) values ($1, $2, now(), $3)
       on conflict (tenant_id, integration_key) do update set failing_since = coalesce(crm_health.failing_since, now()), last_error_code = excluded.last_error_code
       returning failing_since, extract(epoch from (now() - failing_since)) * 1000 as age`,
        [tenantId, crmKey, code],
      )
    ).rows[0];
    let inc = (
      await tx.q("select id from crm_incident where tenant_id = $1 and closed_at is null order by opened_at limit 1", [
        tenantId,
      ])
    ).rows[0] as { id: string } | undefined;
    // this lead's own streak. When the CRM answered other calls since it began (last_ok_at)
    // and this lead keeps failing past the threshold, it is the lead's problem: error queue, not retry forever
    const me = (
      await tx.q(
        `update lead_sync set outage_attempts = outage_attempts + 1, outage_since = coalesce(outage_since, now()) where tenant_id = $1 and lead_id = $2 and target = 'crm'
       returning outage_attempts, extract(epoch from (now() - outage_since)) * 1000 as age, (select last_ok_at > lead_sync.outage_since from crm_health where tenant_id = $1 and integration_key = $3) as others_ok`,
        [tenantId, leadId, crmKey],
      )
    ).rows[0];
    if (
      !inc &&
      me &&
      me.others_ok &&
      Number(me.age) >= Math.max(d.incident.thresholdMs, d.incident.giveUpMs) &&
      me.outage_attempts >= 5
    ) {
      return {
        paused: false as const,
        giveUp: `The CRM keeps failing for this lead (${code ?? cause}) while other leads go through; please check the lead's data in the CRM error text and retry`,
      };
    }
    let opened = false;
    if (!inc && Number(h.age) >= d.incident.thresholdMs) {
      inc = (
        await tx.q(
          "insert into crm_incident (tenant_id, integration_key, cause, error_code, started_at) values ($1, $2, $3, $4, $5) on conflict do nothing returning id",
          [tenantId, crmKey, cause, code, h.failing_since],
        )
      ).rows[0];
      if (inc) {
        opened = true;
        await tx.audit("crm.incident_opened", "crm_incident", inc.id, { cause, code, integration: crmKey });
      } else
        inc = (await tx.q("select id from crm_incident where tenant_id = $1 and closed_at is null limit 1", [tenantId]))
          .rows[0];
    }
    if (inc) {
      // counted once per lead and incident (a paused lead that is edited and fails again is not new)
      const p = await tx.q(
        `with old as (select incident_id from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm' for update)
         update lead_sync set status = 'paused', reason = $3, incident_id = $4, integration_key = $5, updated_at = now() where tenant_id = $1 and lead_id = $2 and target = 'crm' and status <> 'paused'
         returning (select incident_id from old) is distinct from $4 as fresh`,
        [tenantId, leadId, PAUSED_REASON, inc.id, crmKey],
      );
      if (p.rows[0]?.fresh) {
        await tx.q("update crm_incident set paused_leads = paused_leads + 1 where tenant_id = $1 and id = $2", [
          tenantId,
          inc.id,
        ]);
        await log_(
          tx,
          `CRM ${cause === "auth" ? "authorization failed" : "not reachable"} (${code ?? "error"}); paused, sent automatically when the CRM is back`,
        );
      }
      return { paused: true as const, incidentId: inc.id, opened };
    }
    await tx.q(
      "update lead_sync set status = 'pending', reason = $3, updated_at = now() where tenant_id = $1 and lead_id = $2 and target = 'crm'",
      [tenantId, leadId, RETRYING_REASON],
    );
    await log_(tx, `CRM ${cause === "auth" ? "authorization failed" : "not reachable"} (${code ?? "error"}); retrying`);
    // a single lost response is retried at once; a longer streak backs off up to retryMs
    return {
      paused: false as const,
      retryInMs: Math.max(
        500,
        Math.min(d.incident.retryMs, Number(h.age) / 2, d.incident.thresholdMs - Number(h.age) + 250),
      ),
    };
  });
  if (out.paused && out.opened) {
    await scheduleProbe(d, tenantId, out.incidentId);
    if (cause === "auth")
      await reconnectMail(d, tenantId, out.incidentId).catch((e) =>
        log("warn", "reconnect mail failed", { err: String((e as Error).message).slice(0, 200) }),
      );
  }
  return out;
}

export async function scheduleProbe(
  d: Pick<OutageDeps, "db" | "jobs" | "incident">,
  tenantId: string,
  incidentId: string,
  delayMs = d.incident.probeMs,
) {
  const slot = Math.floor(Date.now() / Math.max(1_000, d.incident.probeMs));
  await d.db.command(sys(tenantId, "crm-incident"), (tx) =>
    d.jobs.enqueue(
      tx.client,
      JOB_CRM_PROBE,
      { tenantId, incidentId },
      { jobKey: `crm-probe:${tenantId}:${slot}`, runAt: new Date(Date.now() + delayMs), maxAttempts: 1 },
    ),
  );
}

/**
 * A CRM call worked (inside the caller's transaction): the streak ends; an open incident closes and
 * its paused leads go back to the per-lead push. Returns the closed incident id.
 */
export async function onHealthy(tx: Tx, jobs: JobRunner, crmKey: string): Promise<string | null> {
  const t = tx.ctx.tenantId;
  await tx.q(
    "update crm_health set failing_since = null, last_ok_at = now() where tenant_id = $1 and integration_key = $2 and (failing_since is not null or last_ok_at is null or last_ok_at < now() - interval '1 minute')",
    [t, crmKey],
  );
  const inc = (
    await tx.q("update crm_incident set closed_at = now() where tenant_id = $1 and closed_at is null returning id", [t])
  ).rows[0] as { id: string } | undefined;
  if (!inc) return null;
  await tx.q("update crm_health set failing_since = null where tenant_id = $1", [t]);
  await drain(tx, jobs, inc.id);
  await tx.audit("crm.incident_closed", "crm_incident", inc.id, { integration: crmKey });
  return inc.id;
}

/** paused leads -> pending + one push job each (the job key dedupes a push that is already queued) */
export async function drain(tx: Tx, jobs: JobRunner, incidentId: string) {
  const t = tx.ctx.tenantId;
  const rows = (
    await tx.q(
      // the lead's own streak is kept: a lead that fails again after the drain while the CRM answers others
      // is its own problem (it reaches the error queue after giveUpMs instead of flapping the incident)
      `update lead_sync s set status = 'pending', reason = null, updated_at = now() from lead l
     where s.tenant_id = $1 and s.target = 'crm' and s.status = 'paused' and l.tenant_id = s.tenant_id and l.id = s.lead_id
     returning s.lead_id, l.trace_id`,
      [t],
    )
  ).rows;
  for (const r of rows) {
    const key = `lead:${t}:${r.lead_id}`;
    await jobs.enqueue(
      tx.client,
      JOB_CRM_PUSH_NAME,
      { tenantId: t, leadId: r.lead_id, traceId: r.trace_id },
      { jobKey: key, queue: key },
    );
  }
  log("info", "crm incident drain", { incidentId, leads: rows.length });
  return rows.length;
}

// @relation(US-337-AC2, scope=range_start)
/** One reconnect mail per incident to the workspace's CRM admins (owner, admin) */
export async function reconnectMail(d: OutageDeps, tenantId: string, incidentId: string) {
  if (!d.mail) return 0;
  const claim = await d.db.command(sys(tenantId, "crm-incident"), async (tx) => {
    const r = await tx.q(
      "update crm_incident set reconnect_mail_at = now() where tenant_id = $1 and id = $2 and reconnect_mail_at is null returning started_at",
      [tenantId, incidentId],
    );
    if (!r.rowCount) return null;
    const to = (
      await tx.q(
        "select distinct u.email from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and m.role in ('owner', 'admin') and u.email is not null order by u.email",
        [tenantId],
      )
    ).rows.map((x) => x.email as string);
    const name = (await tx.q("select name from tenant where id = $1", [tenantId])).rows[0]?.name as string | undefined;
    await tx.q("update crm_incident set reconnect_mail_to = $3 where tenant_id = $1 and id = $2", [
      tenantId,
      incidentId,
      to.length,
    ]);
    await tx.audit("crm.reconnect_mail", "crm_incident", incidentId, { recipients: to.length });
    return { to, name: name ?? "your workspace", startedAt: new Date(r.rows[0].started_at).toISOString() };
  });
  if (!claim) return 0;
  const link = d.consoleUrl ? `${d.consoleUrl.replace(/\/$/, "")}/integrations` : "the leadfair console (Integrations)";
  for (const to of claim.to) {
    await d.mail.send({
      from: { name: "leadfair", address: d.mailFrom ?? "no-reply@leadfair.local" },
      to,
      subject: "leadfair: reconnect your CRM",
      text: [
        `Your CRM refused leadfair's access token for ${claim.name} since ${claim.startedAt.slice(0, 16).replace("T", " ")} UTC.`,
        "Booth phones keep capturing; every lead is stored and waits. Nothing is lost and nothing is written twice.",
        `Please reconnect the CRM in ${link}. The waiting leads are sent automatically afterwards.`,
        "",
        "Ihr CRM lehnt den Zugang von leadfair ab. Die Messe-Telefone erfassen weiter; alle Leads sind gespeichert und warten.",
        "Bitte verbinden Sie das CRM in der Konsole neu (Integrationen). Danach werden die wartenden Leads automatisch gesendet.",
      ].join("\n"),
      attachments: [],
      messageId: `crm-reconnect-${incidentId}-${claim.to.indexOf(to)}@leadfair`,
      tags: { tenant: tenantId, message: incidentId, kind: "crm_reconnect" },
    });
  }
  return claim.to.length;
}
// @relation(US-337-AC2, scope=range_end)
