// @relation(REQ-F-103, REQ-NF-050, scope=file)
// Retention policies (SPEC-24) and the sweeper. Defaults: card images 90 d,
// unqualified leads 12 months; audio does not exist yet (voice is planned). The audit log is append-only and
// kept >= 365 d by design; backups age out in 35 d (DPA, not in the app).
// The sweep runs daily per tenant (cron fan-out, jobs.ts) and on demand from the console.
import { z } from "zod";
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { eraseLead } from "./erasure.ts";

// floors: no rule can make every lead "unqualified" or delete everything within a day,
// and the record of which marketing mail went to whom is kept long enough to show it was lawful.
export const RETENTION_FLOORS = {
  unqualifiedLeadsDays: 30,
  qualifiedScoreMaxMin: 90,
  allLeadsDays: 30,
  followUpCopiesDays: 180,
} as const;
/** a shortening (more deletion) takes effect only after this cool-off */
export const RETENTION_COOL_OFF_DAYS = 7;

export const RetentionRules = z
  .object({
    /** card photos and device OCR text, days after capture */
    cardImagesDays: z.number().int().min(1).max(3650),
    /** leads below the qualification score (or discarded), days after capture; null = keep */
    unqualifiedLeadsDays: z.number().int().min(RETENTION_FLOORS.unqualifiedLeadsDays).max(3650).nullable(),
    /** score below this counts as unqualified */
    qualifiedScoreMin: z.number().int().min(0).max(RETENTION_FLOORS.qualifiedScoreMaxMin),
    /** every lead, days after capture; null = keep (the CRM is the system of record) */
    allLeadsDays: z.number().int().min(RETENTION_FLOORS.allLeadsDays).max(3650).nullable(),
    /** sent follow-up copies (evidence of what was sent on which consent) */
    followUpCopiesDays: z.number().int().min(RETENTION_FLOORS.followUpCopiesDays).max(3650),
    /** decided review items and sync messages */
    operationalDays: z.number().int().min(7).max(3650),
  })
  .strict();
export type RetentionRules = z.infer<typeof RetentionRules>;

export const DEFAULT_RETENTION: RetentionRules = {
  cardImagesDays: 90,
  unqualifiedLeadsDays: 365,
  qualifiedScoreMin: 40,
  allLeadsDays: null,
  followUpCopiesDays: 365,
  operationalDays: 90,
};

const parse = (x: unknown) => {
  const r = RetentionRules.safeParse({ ...DEFAULT_RETENTION, ...((x as object) ?? {}) });
  return r.success ? r.data : DEFAULT_RETENTION;
};

/** the rules in force at `now`: a pending shortening counts from its effective time on */
export async function policyOf(db: Db, tenantId: string, now = new Date()) {
  const r = (
    await db.read(tenantId, (q) =>
      q.query("select rules, pending_rules, pending_effective_at from retention_policy where tenant_id = $1", [
        tenantId,
      ]),
    )
  ).rows[0];
  const rules = parse(r?.rules);
  const pending =
    r?.pending_rules && r.pending_effective_at
      ? { rules: parse(r.pending_rules), effectiveAt: new Date(r.pending_effective_at).toISOString() }
      : null;
  if (pending && Date.parse(pending.effectiveAt) <= now.getTime())
    return { rules: pending.rules, pending: null, due: pending };
  return { rules, pending, due: null };
}

export async function rulesOf(db: Db, tenantId: string, now = new Date()): Promise<RetentionRules> {
  return (await policyOf(db, tenantId, now)).rules;
}

/** true when `next` deletes more (or sooner) than `cur` in any rule */
export function isShortening(cur: RetentionRules, next: RetentionRules): boolean {
  const shorter = (a: number | null, b: number | null) => b !== null && (a === null || b < a);
  return (
    shorter(cur.cardImagesDays, next.cardImagesDays) ||
    shorter(cur.unqualifiedLeadsDays, next.unqualifiedLeadsDays) ||
    shorter(cur.allLeadsDays, next.allLeadsDays) ||
    shorter(cur.followUpCopiesDays, next.followUpCopiesDays) ||
    shorter(cur.operationalDays, next.operationalDays) ||
    next.qualifiedScoreMin > cur.qualifiedScoreMin
  );
}

export interface SweepResult {
  cardImages: number;
  leadsErased: number;
  followUpCopies: number;
  reviewItems: number;
  syncAttempts: number;
  licencesExpired: number;
  /** leads past their period kept because they are being pushed right now */
  leadsHeld: number;
}

const BATCH = 200;

/**
 * One tenant's sweep. Each step is its own transaction; lead erasure runs in batches of 200 so a big
 * backlog never holds one long transaction. `now` is injectable for tests.
 */
export async function sweepTenant(
  db: Db,
  jobs: JobRunner,
  tenantId: string,
  hashKey: string,
  now = new Date(),
  actorId = "retention",
): Promise<SweepResult> {
  const pol = await policyOf(db, tenantId, now);
  const rules = pol.rules;
  const ctx = { tenantId, actor: { type: "system" as const, id: actorId } };
  const before = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const out: SweepResult = {
    cardImages: 0,
    leadsErased: 0,
    followUpCopies: 0,
    reviewItems: 0,
    syncAttempts: 0,
    licencesExpired: 0,
    leadsHeld: 0,
  };
  if (pol.due) {
    // the cool-off is over: the scheduled change becomes the policy
    await db.command(ctx, async (tx) => {
      await tx.q(
        "update retention_policy set rules = pending_rules, pending_rules = null, pending_effective_at = null, updated_at = now(), version = version + 1 where tenant_id = $1 and pending_effective_at <= $2",
        [tenantId, now],
      );
      await tx.audit("retention.policy_changed", "retention_policy", tenantId, { rules, via: "cool-off ended" });
    });
  }

  await db.command(ctx, async (tx) => {
    out.cardImages =
      (
        await tx.q(
          "update lead set card_image = null, card_image_sealed = null, ocr_text = null, updated_at = now() where tenant_id = $1 and erased_at is null and (card_image is not null or card_image_sealed is not null or ocr_text is not null) and captured_at < $2",
          [tenantId, before(rules.cardImagesDays)],
        )
      ).rowCount ?? 0;
    // the DOI mail and its reminder are consent evidence (Art. 7 (1)): they stay while the
    // consent record exists (the lead's retention removes both); unsubscribe works from mail_ref anyway
    out.followUpCopies =
      (
        await tx.q(
          "delete from email_message m where m.tenant_id = $1 and m.created_at < $2 and not (m.kind in ('doi', 'doi_reminder') and exists (select 1 from consent_record r where r.tenant_id = m.tenant_id and r.id = m.consent_id))",
          [tenantId, before(rules.followUpCopiesDays)],
        )
      ).rowCount ?? 0;
    out.reviewItems =
      (
        await tx.q("delete from review_item where tenant_id = $1 and status <> 'open' and decided_at < $2", [
          tenantId,
          before(rules.operationalDays),
        ])
      ).rowCount ?? 0;
    out.syncAttempts =
      (
        await tx.q("delete from sync_attempt where tenant_id = $1 and at < $2", [
          tenantId,
          before(rules.operationalDays),
        ])
      ).rowCount ?? 0;
    // licences past valid_until (event pass end + grace) are marked expired
    out.licencesExpired =
      (
        await tx.q(
          "update licence set status = 'expired', updated_at = now() where tenant_id = $1 and status in ('active', 'past_due') and valid_until is not null and valid_until < $2",
          [tenantId, now],
        )
      ).rowCount ?? 0;
  });

  const eraseWhere = async (where: string, params: unknown[]) => {
    for (;;) {
      const n = await db.command(ctx, async (tx) => {
        const ids = (
          await tx.q(
            `select id from lead where tenant_id = $1 and erased_at is null and ${where} order by captured_at limit ${BATCH}`,
            [tenantId, ...params],
          )
        ).rows.map((r) => r.id as string);
        for (const id of ids) await eraseLead(tx, jobs, id, { propagate: false, reason: "retention", hashKey });
        return ids.length;
      });
      out.leadsErased += n;
      if (n < BATCH) break;
    }
  };
  // the policy wins after its period. Only a lead that is being pushed right now is held: a
  // human review decision is open, or a real CRM attempt (not a "waiting" note) ran in the last 7 days.
  // Leads that only wait (no CRM connected, no pass, the CSV-only path) are erased like any other.
  const inFlight = `exists (select 1 from lead_sync s where s.tenant_id = lead.tenant_id and s.lead_id = lead.id and s.target = 'crm'
      and (s.status = 'review' or (s.status in ('pending', 'error') and exists (select 1 from sync_attempt a where a.tenant_id = lead.tenant_id and a.lead_id = lead.id and a.outcome <> 'info' and a.at > now() - interval '7 days'))))`;
  const settled = `(completed_at is null or status = 'discarded' or not ${inFlight})`;
  const held = async (where: string, params: unknown[]) =>
    (out.leadsHeld += (
      await db.read(tenantId, (q) =>
        q.query(
          `select count(*)::int as n from lead where tenant_id = $1 and erased_at is null and ${where} and not ${settled}`,
          [tenantId, ...params],
        ),
      )
    ).rows[0].n as number);
  if (rules.unqualifiedLeadsDays !== null) {
    const w = "captured_at < $2 and (status = 'discarded' or coalesce(score, 0) < $3)";
    await eraseWhere(`${w} and ${settled}`, [before(rules.unqualifiedLeadsDays), rules.qualifiedScoreMin]);
    await held(w, [before(rules.unqualifiedLeadsDays), rules.qualifiedScoreMin]);
  }
  if (rules.allLeadsDays !== null) {
    await eraseWhere(`captured_at < $2 and ${settled}`, [before(rules.allLeadsDays)]);
    if (rules.unqualifiedLeadsDays === null) await held("captured_at < $2", [before(rules.allLeadsDays)]);
  }

  await db.command(ctx, (tx) => tx.audit("retention.swept", "tenant", tenantId, { ...out, rules }));
  return out;
}
