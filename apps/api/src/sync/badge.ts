// @relation(REQ-F-023, scope=file)
// Badge resolution on the server (SPEC-13). The device stores the raw code offline; on
// sync the server records a badge_scan and resolves it through the event's BadgeProvider in a job.
//   - the decode with the admin's patterns runs in the job, time-limited, never in the sync request
//   - provider credentials come from the encrypted tenant secret store, bound to one host;
//     every lookup goes through the egress guard; provider answers are sanitised
//   - a lookup that fails for a transient reason is rescheduled automatically with a capped delay
//     until it resolves or the scan is 72 h old; the CRM push waits for a final state
//   - provider values fill only empty fields and carry a stamp just below the capture time, so any
//     value a person typed wins; the lead row is locked first on every path
import type { Db, Tx } from "@leadfair/db";
import {
  BadgeLookupError,
  BadgeProviderConfig,
  createProvider,
  decodeBadgeGuarded,
  MAX_PATTERN_INPUT,
  PatternTimeout,
  sanitizeFields,
  type FetchLike,
} from "@leadfair/badge";
import { egressFetch, type EgressPolicy } from "@leadfair/egress";
import type { JobRunner } from "@leadfair/jobs";
import { log } from "../obs/log.ts";
import { enqueueSync, requeueAfterEdit } from "../jobs/pipeline.ts";
import { getLead, getSync, logAttempt, setSync } from "../repo.ts";
import { providerStamp } from "./clock.ts";
import { secretResolver } from "./secrets.ts";

export const JOB_BADGE = "badge.resolve";
/** Automatic re-resolution stops after this age; then the scan is parked as failed (manual retry). */
export const BADGE_MAX_AGE_MS = 72 * 3600_000;
const MAX_DELAY_MS = 15 * 60_000;

/** Test and operator overrides: an injected fetch, or the egress policy (dev: allow http). */
export const badgeRuntime: { fetch?: FetchLike; egress?: EgressPolicy; retryBaseMs?: number } = {};

export function egressPolicyFromEnv(env: Record<string, string | undefined> = process.env): EgressPolicy {
  const allowHttp = env.BADGE_EGRESS_ALLOW_HTTP === "true";
  if (allowHttp && env.NODE_ENV === "production") throw new Error("BADGE_EGRESS_ALLOW_HTTP is refused in production");
  const allowHosts = (env.BADGE_EGRESS_ALLOWLIST ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { allowHttp, allowHosts };
}

/** Fake providers are per (tenant, event), so tests and demos can switch one "down". */
export const fakeKey = (tenantId: string, eventId: string) => `${tenantId}:${eventId}`;

export async function loadBadgeConfig(
  q: Pick<Tx["client"], "query">,
  tenantId: string,
  eventId: string,
): Promise<BadgeProviderConfig | null> {
  const r = await q.query("select config from badge_provider_config where tenant_id = $1 and event_id = $2", [
    tenantId,
    eventId,
  ]);
  if (!r.rows[0]) return null;
  const p = BadgeProviderConfig.safeParse(r.rows[0].config);
  return p.success ? p.data : null;
}

const enqueue = (jobs: JobRunner, tx: Tx, scanId: string, runAt?: Date) =>
  jobs.enqueue(
    tx.client,
    JOB_BADGE,
    { tenantId: tx.ctx.tenantId, scanId },
    { jobKey: `badge:${scanId}`, maxAttempts: 3, ...(runAt ? { runAt } : {}) },
  );

/**
 * Record a badge scan for a new badge lead and queue its lookup, inside the caller's transaction.
 * No pattern matching here (it runs in the job). Returns true when a lookup is pending.
 */
export async function enqueueBadgeScan(
  jobs: JobRunner,
  tx: Tx,
  s: { leadId: string; eventId: string; payload: string; traceId: string },
): Promise<boolean> {
  const t = tx.ctx.tenantId;
  const raw = s.payload.trim();
  // vCard/MeCard were decoded on the device; URLs stay raw (no lookup)
  if (!raw || /^(BEGIN:VCARD|MECARD:|https?:\/\/)/i.test(raw)) return false;
  const cfg = await loadBadgeConfig(tx.client, t, s.eventId);
  const r = await tx.q(
    "insert into badge_scan (tenant_id, lead_id, event_id, payload, status, provider) values ($1, $2, $3, $4, $5, $6) on conflict (tenant_id, lead_id) do nothing returning id",
    [
      t,
      s.leadId,
      s.eventId,
      raw.slice(0, MAX_PATTERN_INPUT),
      cfg ? "pending" : "no_provider",
      cfg?.provider.provider ?? null,
    ],
  );
  if (!r.rows[0]) return false;
  if (cfg) await enqueue(jobs, tx, r.rows[0].id);
  return Boolean(cfg);
}

/** Re-queue every unresolved scan of an event (provider configured or fixed by the admin). */
export async function requeueEvent(jobs: JobRunner, tx: Tx, eventId: string): Promise<number> {
  const rows = (
    await tx.q(
      "update badge_scan set status = 'pending', last_error = null where tenant_id = $1 and event_id = $2 and status in ('pending', 'failed', 'no_provider') returning id",
      [tx.ctx.tenantId, eventId],
    )
  ).rows;
  for (const r of rows) await enqueue(jobs, tx, r.id);
  return rows.length;
}

export async function requeueScan(jobs: JobRunner, tx: Tx, scanId: string): Promise<void> {
  await tx.q(
    "update badge_scan set status = 'pending', last_error = null where tenant_id = $1 and id = $2 and status <> 'resolved'",
    [tx.ctx.tenantId, scanId],
  );
  await enqueue(jobs, tx, scanId);
}

const sys = (tenantId: string, runId: string) => ({
  tenantId,
  actor: { type: "system" as const, id: JOB_BADGE },
  runId,
});
/** The error text stored on the scan (readable by the tenant) is a category, never provider detail. */
const publicError = (retryable: boolean) =>
  retryable ? "provider unavailable; retrying automatically" : "provider configuration error; ask your admin";

export function registerBadgeJobs(d: {
  db: Db;
  jobs: JobRunner;
  /** the `tenant-secrets` subkey of keys.ts */ secretsKey: Buffer;
}) {
  d.jobs.register(JOB_BADGE, async (p, ctx) => {
    const { tenantId, scanId } = p as { tenantId: string; scanId: string };
    const scan = (
      await d.db.read(tenantId, (q) =>
        q.query("select * from badge_scan where tenant_id = $1 and id = $2", [tenantId, scanId]),
      )
    ).rows[0];
    if (!scan || scan.status === "resolved" || scan.status === "not_found") return;
    const cfg = await d.db.read(tenantId, (q) => loadBadgeConfig(q, tenantId, scan.event_id));
    if (!cfg) {
      await d.db.command(sys(tenantId, ctx.jobId), (tx) =>
        tx.q("update badge_scan set status = 'no_provider' where tenant_id = $1 and id = $2", [tenantId, scanId]),
      );
      return;
    }
    let result: Awaited<ReturnType<ReturnType<typeof createProvider>["resolve"]>> | { status: "no_id" };
    try {
      let decoded;
      try {
        decoded = decodeBadgeGuarded(scan.payload, cfg.patterns);
      } catch (e) {
        throw new BadgeLookupError(
          e instanceof PatternTimeout ? "badge pattern too slow" : `badge pattern: ${(e as Error).message}`,
          false,
        );
      }
      if (decoded.kind !== "badge_id") result = { status: "no_id" };
      else {
        const refs = [("tokenRef" in cfg.provider ? cfg.provider.tokenRef : undefined) as string | undefined];
        const secrets = await d.db.read(tenantId, (q) => secretResolver(d.secretsKey, q, tenantId, refs));
        const fetch = badgeRuntime.fetch ?? egressFetch(badgeRuntime.egress ?? egressPolicyFromEnv());
        const provider = createProvider(cfg.provider, secrets, { fakeKey: fakeKey(tenantId, scan.event_id), fetch });
        result = await provider.resolve(decoded.id);
      }
    } catch (e) {
      const retryable = e instanceof BadgeLookupError ? e.retryable : true;
      const age = Date.now() - new Date(scan.created_at).getTime();
      const terminal = !retryable || age > BADGE_MAX_AGE_MS;
      const delay = Math.min(MAX_DELAY_MS, (badgeRuntime.retryBaseMs ?? 30_000) * 2 ** Math.min(scan.attempts, 10));
      await d.db.command(sys(tenantId, ctx.jobId), async (tx) => {
        await tx.q("select 1 from lead where tenant_id = $1 and id = $2 for update", [tenantId, scan.lead_id]);
        const next = terminal ? null : new Date(Date.now() + delay);
        await tx.q(
          "update badge_scan set attempts = attempts + 1, last_error = $3, status = $4, next_attempt_at = $5 where tenant_id = $1 and id = $2",
          [tenantId, scanId, publicError(retryable), terminal ? "failed" : "pending", next],
        );
        await logAttempt(
          tx,
          scan.lead_id,
          "error",
          `badge lookup (${cfg.provider.provider}) failed, attempt ${scan.attempts + 1}: ${publicError(retryable)}`,
        );
        if (terminal) {
          await tx.audit("badge.lookup_failed", "lead", scan.lead_id, {
            provider: cfg.provider.provider,
            attempts: scan.attempts + 1,
            retryable,
          });
          await releaseCrmPush(d.jobs, tx, scan.lead_id);
        } else await enqueue(d.jobs, tx, scanId, next!);
      });
      log(terminal ? "warn" : "info", "badge lookup failed", {
        scanId,
        attempt: scan.attempts + 1,
        terminal,
        err: (e as Error).message,
      });
      return;
    }
    await d.db.command(sys(tenantId, ctx.jobId), async (tx) => {
      const lead = (
        await tx.q("select contact, field_hlc, captured_at from lead where tenant_id = $1 and id = $2 for update", [
          tenantId,
          scan.lead_id,
        ])
      ).rows[0];
      if (!lead) return;
      if (result.status !== "resolved") {
        await tx.q(
          "update badge_scan set status = 'not_found', attempts = attempts + 1, resolved_at = now(), next_attempt_at = null where tenant_id = $1 and id = $2",
          [tenantId, scanId],
        );
        await tx.audit("badge.not_found", "lead", scan.lead_id, { provider: cfg.provider.provider });
        await releaseCrmPush(d.jobs, tx, scan.lead_id);
        return;
      }
      // Complement only: a value a person typed always wins over the provider.
      const contact = { ...lead.contact } as Record<string, string>;
      const clocks = { ...lead.field_hlc } as Record<string, string>;
      const filled: string[] = [];
      const fields = sanitizeFields(result.visitor.fields as Record<string, unknown>);
      for (const [k, v] of Object.entries(fields)) {
        if (v && !contact[k] && !clocks[`contact.${k}`]) {
          contact[k] = v;
          clocks[`contact.${k}`] = providerStamp(new Date(lead.captured_at).toISOString(), filled.length);
          filled.push(k);
        }
      }
      await tx.q(
        "update lead set contact = $3, field_hlc = $4, version = version + 1, updated_at = now() where tenant_id = $1 and id = $2",
        [tenantId, scan.lead_id, contact, clocks],
      );
      await tx.q(
        "update badge_scan set status = 'resolved', attempts = attempts + 1, provider_ref = $3, resolved_at = now(), last_error = null, next_attempt_at = null where tenant_id = $1 and id = $2",
        [tenantId, scanId, result.visitor.ref ?? null],
      );
      await logAttempt(
        tx,
        scan.lead_id,
        "info",
        `badge resolved via ${cfg.provider.provider}; filled [${filled.join(", ")}]`,
      );
      await tx.audit("badge.resolved", "lead", scan.lead_id, {
        provider: cfg.provider.provider,
        fields: filled.sort(),
        ref: result.visitor.ref ?? null,
      });
      await releaseCrmPush(d.jobs, tx, scan.lead_id, filled.length > 0);
    });
  });
}

/** A completed badge lead waited for its lookup: hand it to the CRM pipeline now (again, if it was pushed meanwhile). */
async function releaseCrmPush(jobs: JobRunner, tx: Tx, leadId: string, changed = false) {
  const row = await getLead(tx.client, tx.ctx.tenantId, leadId);
  if (!row?.lead.completedAt) return;
  const s = await getSync(tx.client, tx.ctx.tenantId, leadId);
  if (s.status === "synced" && !changed) return;
  // already in the CRM: push the late fill to the same record (step journal, complement-only fill)
  if (s.status === "synced") return void (await requeueAfterEdit(jobs, tx, row.lead, row.traceId, []));
  await setSync(tx, leadId, { status: "pending" });
  await enqueueSync(jobs, tx, row.lead, row.traceId);
}
