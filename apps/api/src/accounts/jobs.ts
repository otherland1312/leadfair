// @relation(US-210, US-210-AC3, US-229, scope=file)
// account.match {tenantId, leadId}: enqueued by the sync apply hook when a conversation with a company or e-mail is
// captured (or its company / e-mail / website changed). Runs outside the sync transaction (CRM round trip):
//   1. match the company to a CRM account (match.ts), resolve the owner (24 h cache), store lead_account;
//      a matched (anchored) account sets the contact type to "customer" when nobody chose one (a stamped
//      server write); a name-only match is stored as "possible" (no owner, no type, no alert) until a person
//      confirms it (POST /api/accounts/lead/:id/confirm runs this job with `confirm`); every write re-checks
//      the conversation under a share lock (an erasure during the CRM round trip wins);
//   2. when the account is a key account (rule.ts), the owner is not the capturer, alerts are on for the event
//      and the capture is from today (event time zone; an older offline capture is dropped, AC5): one key_account signal
//      per account, owner, event and day (dedupe key; a new CRM owner gets their own), to the owner if they are a
//      member; the e-mail channel covers owners
//      without the app. Later captures of the same account that day join the same signal (lead_account.signal_id).
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import type { CrmResolver } from "../crm/resolver.ts";
import { emitSignal } from "../signals/dispatcher.ts";
import { serverNow } from "../sync/clock.ts";
import { log } from "../obs/log.ts";
import { accountSource, matchAccount, memberByEmail, resolveOwners } from "./match.ts";
import { isKeyAccount, loadRule, ruleFields } from "./rule.ts";

export const JOB_ACCOUNT_MATCH = "account.match";

export interface AccountJobDeps {
  db: Db;
  jobs: JobRunner;
  crm: CrmResolver;
}

const sys = (tenantId: string) => ({ tenantId, actor: { type: "system" as const, id: "accounts" } });
const REF = /[^A-Za-z0-9._:@-]/g;

/** "Lisa Schmidt" -> "Lisa"; "lisa.schmidt@x.de" -> "Lisa" (a colleague's first name only, never an address) */
export function firstName(label: string | null | undefined): string | null {
  const s = (label ?? "").trim();
  if (!s) return null;
  const at = s.indexOf("@");
  const w = (at > 0 ? s.slice(0, at).split(/[._-]+/)[0] : s.split(/\s+/)[0]) ?? "";
  return w ? (w[0]!.toUpperCase() + w.slice(1)).slice(0, 60) : null;
}

export type MatchJobOutcome = "gone" | "off" | "none" | "possible" | "matched" | "alerted" | "joined";

export interface MatchJobOptions {
  /** a person confirmed the possible account with this CRM ref (one tap on "Possible customer: X?") */
  confirm?: { accountRef: string; by: string };
  /** tests only: runs after the CRM round trip, before the final transaction */
  afterLookup?: () => Promise<void>;
}

type Q = { q: (sql: string, args: unknown[]) => Promise<{ rows: any[] }> };

export async function runAccountMatch(
  d: AccountJobDeps,
  tenantId: string,
  leadId: string,
  o: MatchJobOptions = {},
): Promise<MatchJobOutcome> {
  const { db } = d;
  const lead = (
    await db.read(tenantId, (q) =>
      q.query(
        `select l.id, l.event_id, l.contact, l.captured_by_principal, l.contact_type, l.deleted_at, l.erased_at,
                coalesce(e.time_zone, 'Europe/Berlin') as tz,
                ((l.captured_at at time zone coalesce(e.time_zone, 'Europe/Berlin'))::date = (now() at time zone coalesce(e.time_zone, 'Europe/Berlin'))::date) as today,
                ((now() at time zone coalesce(e.time_zone, 'Europe/Berlin'))::date + 1)::timestamp at time zone coalesce(e.time_zone, 'Europe/Berlin') as day_end,
                to_char((now() at time zone coalesce(e.time_zone, 'Europe/Berlin'))::date, 'YYYY-MM-DD') as day
         from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id where l.tenant_id = $1 and l.id = $2`,
        [tenantId, leadId],
      ),
    )
  ).rows[0];
  if (!lead || lead.deleted_at || lead.erased_at) return "gone";
  const eventId = lead.event_id as string;
  const contact = (lead.contact ?? {}) as {
    company?: string;
    email?: string;
    website?: string;
    city?: string;
    zip?: string;
  };
  const clear = {
    crm_key: null,
    account_ref: null,
    account_name: null,
    account_domain: null,
    owner_ref: null,
    owner_user_id: null,
    score: null,
    key_account: false,
    signal_id: null,
    confirmed_by: null,
    confirmed_at: null,
  };
  // every write re-checks the conversation under a share lock: an erasure that raced the CRM round trip wins
  const live = async (tx: Q) =>
    !!(
      await tx.q(
        "select 1 from lead where tenant_id = $1 and id = $2 and deleted_at is null and erased_at is null for share",
        [tenantId, leadId],
      )
    ).rows[0];
  const upsert = (cols: Record<string, unknown>) =>
    db.command(sys(tenantId), async (tx) => {
      if (!(await live(tx))) return false;
      const keys = Object.keys(cols);
      await tx.q(
        `insert into lead_account (tenant_id, lead_id, event_id, ${keys.join(", ")}) values ($1, $2, $3, ${keys.map((_, i) => `$${i + 4}`).join(", ")})
         on conflict (tenant_id, lead_id) do update set ${keys.map((k) => `${k} = excluded.${k}`).join(", ")}, matched_at = now()`,
        [tenantId, leadId, eventId, ...keys.map((k) => cols[k])],
      );
      return true;
    });

  const src = await accountSource(d.crm, tenantId);
  if (!src.ok) {
    await o.afterLookup?.();
    return (await upsert({ status: "off", reason: src.reason, ...clear })) ? "off" : "gone";
  }
  const rule = await db.read(tenantId, (q) => loadRule(q, tenantId, eventId));
  let m = await matchAccount(src.src, contact, ruleFields(rule));
  // a person confirmed exactly this possible account: it counts as anchored from now on
  const confirmed =
    !!o.confirm && m.status === "possible" && m.account.id.replace(REF, "").slice(0, 100) === o.confirm.accountRef;
  if (confirmed && m.status === "possible") m = { status: "matched", account: m.account, score: m.score };
  if (m.status === "possible") {
    await o.afterLookup?.();
    // the account is named as a question; its owner is neither stored nor shown, nobody is alerted
    const ok = await upsert({
      status: "possible",
      reason: "name_only",
      ...clear,
      crm_key: src.src.key.slice(0, 100),
      account_ref: m.account.id.replace(REF, "").slice(0, 100),
      account_name: m.account.name.slice(0, 300),
      score: m.score,
    });
    return ok ? "possible" : "gone";
  }
  if (m.status !== "matched") {
    await o.afterLookup?.();
    return (await upsert({ status: m.status, reason: m.reason, ...clear })) ? m.status : "gone";
  }
  const a = m.account;
  const owners = a.ownerId
    ? await resolveOwners(db, tenantId, eventId, src.src, [a.ownerId], a.owner ? [a.owner] : [])
    : new Map();
  const owner = a.ownerId ? owners.get(a.ownerId) : undefined;
  const ownerUserId = await db.read(tenantId, (q) => memberByEmail(q, tenantId, owner?.email ?? null));
  const key = isKeyAccount(rule, a);
  const accountRef = a.id.replace(REF, "").slice(0, 100);
  const ownerRef = (a.ownerId ?? "").replace(REF, "").slice(0, 60);
  await o.afterLookup?.();

  return db.command(sys(tenantId), async (tx): Promise<MatchJobOutcome> => {
    if (!(await live(tx))) return "gone";
    await tx.q(
      `insert into lead_account (tenant_id, lead_id, event_id, status, reason, crm_key, account_ref, account_name, account_domain, owner_ref, owner_user_id, score, key_account, confirmed_by, confirmed_at)
       values ($1, $2, $3, 'matched', null, $4, $5, $6, $7, $8, $9, $10, $11, $12::text, case when $12::text is null then null else now() end)
       on conflict (tenant_id, lead_id) do update set status = 'matched', reason = null, crm_key = excluded.crm_key, account_ref = excluded.account_ref,
         account_name = excluded.account_name, account_domain = excluded.account_domain, owner_ref = excluded.owner_ref, owner_user_id = excluded.owner_user_id,
         score = excluded.score, key_account = excluded.key_account, confirmed_by = coalesce(excluded.confirmed_by, lead_account.confirmed_by),
         confirmed_at = coalesce(excluded.confirmed_at, lead_account.confirmed_at), matched_at = now()`,
      [
        tenantId,
        leadId,
        eventId,
        src.src.key.slice(0, 100),
        accountRef,
        a.name.slice(0, 300),
        a.domain?.slice(0, 253) ?? null,
        a.ownerId?.slice(0, 100) ?? null,
        ownerUserId,
        m.score,
        key,
        confirmed ? o.confirm!.by.slice(0, 200) : null,
      ],
    );
    if (confirmed) await tx.audit("account.confirmed", "lead", leadId, { account: accountRef });
    // @relation(US-210-AC3, scope=range_start)
    // A matched account makes the conversation a customer one, unless someone chose a type already
    const typed = await tx.q(
      `update lead set contact_type = 'customer', field_hlc = field_hlc || jsonb_build_object('contactType', $3::text), version = version + 1, updated_at = now()
       where tenant_id = $1 and id = $2 and contact_type is null and deleted_at is null and erased_at is null and not (field_hlc ? 'contactType')`,
      [tenantId, leadId, serverNow()],
    );
    // @relation(US-210-AC3, scope=range_end)
    if (typed.rowCount)
      await tx.audit("lead.updated", "lead", leadId, { via: "account_match", fields: ["contactType"] });
    if (!key || !rule.alertsEnabled || !a.ownerId) return "matched";
    // @relation(US-229-AC5, scope=range_start)
    // An offline capture that syncs after its event day is not alerted late
    if (!lead.today) return "matched";
    // @relation(US-229-AC5, scope=range_end)
    const capturerId = /^user:[0-9a-f-]{36}$/.test(lead.captured_by_principal)
      ? (lead.captured_by_principal as string).slice(5)
      : null;
    const capturer = capturerId
      ? (await tx.q("select display_name, email from app_user where id = $1", [capturerId])).rows[0]
      : null;
    // @relation(US-229-AC1, scope=range_start)
    // O != the capturer
    if (
      (ownerUserId && ownerUserId === capturerId) ||
      (owner?.email && capturer?.email && owner.email.trim().toLowerCase() === String(capturer.email).toLowerCase())
    )
      return "matched";
    // @relation(US-229-AC1, scope=range_end)
    const s = await emitSignal(tx, d.jobs, {
      kind: "key_account",
      eventId,
      leadId,
      sourceId: accountRef || "account",
      // per owner too: after a CRM owner change the new owner gets their own alert the same day
      dedupeKey: `key_account:${accountRef}:${ownerRef}:${eventId}:${lead.day}`.slice(0, 200),
      recipients: ownerUserId ? [ownerUserId] : [],
      actorUserId: capturerId,
      actorLabel: firstName(capturer?.display_name ?? capturer?.email ?? null),
      expiresAt: new Date(lead.day_end).toISOString(),
    });
    await tx.q("update lead_account set signal_id = $3 where tenant_id = $1 and lead_id = $2", [
      tenantId,
      leadId,
      s.id,
    ]);
    if (s.created)
      await tx.audit("signal.key_account", "lead", leadId, { signalId: s.id, ownerIsMember: !!ownerUserId });
    return s.created ? "alerted" : "joined";
  });
}

export function registerAccountJobs(d: AccountJobDeps) {
  d.jobs.register(JOB_ACCOUNT_MATCH, async (p) => {
    const out = await runAccountMatch(d, p.tenantId, p.leadId!);
    if (out === "alerted") log("info", "key-account signal", { tenantId: p.tenantId, leadId: p.leadId });
  });
}

/** Producer side (sync apply hook): schedule the match for a conversation, coalesced per conversation. */
export function enqueueAccountMatch(
  jobs: JobRunner,
  tx: { client: Parameters<JobRunner["enqueue"]>[0]; ctx: { tenantId: string } },
  leadId: string,
) {
  return jobs.enqueue(
    tx.client,
    JOB_ACCOUNT_MATCH,
    { tenantId: tx.ctx.tenantId, leadId },
    { jobKey: `acct.${leadId}`, maxAttempts: 3 },
  );
}
