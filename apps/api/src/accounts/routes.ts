// @relation(US-210, US-229, US-229-AC2, US-210-AC7, scope=file)
// Account recognition + key accounts REST:
//   GET /api/accounts/match?event=&company=&email=&website=&city=&zip=   the phone's online label ("Customer · owner:
//                                                             M. Schulz", or "Possible customer: X?") right after
//                                                             capture, before the conversation syncs (AC1, < 3 s).
//                                                             capturing roles only, 30 / min per person and 300 /
//                                                             min per workspace, 5 min result cache, every lookup audited
//   GET /api/accounts/lead/:leadId                            a synced conversation's label + the capturer's line
//                                                             "Jonas Weber knows (push)" / "· e-mailed" / "· not reachable";
//                                                             for the owner: the capturer and the signal id
//   POST /api/accounts/lead/:leadId/confirm {accountRef}      one tap on "Possible customer: X?" makes it a match
//   GET /api/key-accounts/fields?event=                       the CRM's account fields for the rule picker
//   GET /api/accounts/top?event=                              the phone's offline top-account cache: name, domain, owner
//                                                             display name only (AC6); key-account rule, else most recent
//   GET /api/accounts/status                                  console: "Customer recognition off: CRM not connected / scope missing"
//   GET /api/key-accounts/rule?event=   PUT ...               the key-account rule and the alert switch
//   POST /api/dev/fake-crm/accounts                           dev/test only: seed the demo CRM's accounts and owners
// No CRM, missing scope or an outage never fails a phone request: status "off" and no label.
import { z } from "zod";
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import {
  KeyAccountRuleInput,
  TOP_ACCOUNTS_MAX,
  type AccountField,
  type AccountLabel,
  type LeadAccountView,
  type TopAccount,
} from "@leadfair/domain";
import type { CrmAccount, FakeCrm } from "@leadfair/connector-sdk";
import type { App, RouteHelpers } from "../http/index.ts";
import { UUID, fail, uuidParam } from "../http/index.ts";
import type { CrmResolver } from "../crm/resolver.ts";
import { fakeAccountBook } from "./fake.ts";
import { RateLimiter } from "../http/ratelimit.ts";
import { runAccountMatch } from "./jobs.ts";
import { accountSource, matchAccount, offReason, ownerLabel, resolveOwners } from "./match.ts";
import { isKeyAccount, loadRule, parseAccountList, ruleFields } from "./rule.ts";
import { TEAMS_ADDRESS_SQL } from "../teams/address.ts";

// @relation(US-210-AC1, scope=range_start)
/** the phone's label must not wait longer than this (within 3 s); a slower CRM answers "off" */
export const MATCH_BUDGET_MS = 2_500;
// @relation(US-210-AC1, scope=range_end)

const eventParam = (v: string | undefined) => {
  if (!v || !UUID.test(v)) fail(400, "event required");
  return v!;
};
const within = <T>(p: Promise<T>, ms: number, late: T): Promise<T> =>
  Promise.race([p, new Promise<T>((r) => setTimeout(() => r(late), ms).unref?.())]);

/** lookups per person and per workspace and minute (the CRM search bucket is shared with the lead sync) */
export const matchRate = { limiter: new RateLimiter({ perPrincipalPerMin: 30, perTenantPerMin: 300 }) };
/** small in-process caches (per API process): /match answers 5 min, /top lists 1 h */
const MATCH_TTL_MS = 5 * 60_000;
const TOP_TTL_MS = 60 * 60_000;
class TtlCache<T> {
  private m = new Map<string, { at: number; v: T }>();
  private readonly ttl: number;
  private readonly max: number;
  constructor(ttl: number, max = 5_000) {
    this.ttl = ttl;
    this.max = max;
  }
  get(k: string): T | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (Date.now() - e.at > this.ttl) return void this.m.delete(k);
    return e.v;
  }
  set(k: string, v: T) {
    if (this.m.size >= this.max) this.m.delete(this.m.keys().next().value!);
    this.m.set(k, { at: Date.now(), v });
  }
  clear() {
    this.m.clear();
  }
}
export const accountCaches = {
  match: new TtlCache<AccountLabel>(MATCH_TTL_MS),
  top: new TtlCache<{ list: TopAccount[] }>(TOP_TTL_MS),
  /** the demo CRM costs no quota: cached only when a test asks for it */
  demo: false,
};

export function registerAccountRoutes(
  app: App,
  d: { db: Db; jobs: JobRunner; crm: CrmResolver; dev: boolean },
  h: RouteHelpers,
) {
  const { db, crm } = d;

  app.get("/api/accounts/match", async (c) => {
    const eventId = eventParam(c.req.query("event"));
    const p = h.need(c, "account.read", { eventId });
    // only the roles that capture at this event look customers up
    h.need(c, "lead.capture", { eventId });
    const wait = matchRate.limiter.take(p.tenantId, p.ref);
    if (wait) {
      c.header("retry-after", String(wait));
      fail(429, "rate limited", { retryAfterSec: wait });
    }
    const q = (k: string, n: number) => c.req.query(k)?.slice(0, n) ?? null;
    const keys = {
      company: q("company", 300),
      email: q("email", 320),
      website: q("website", 300),
      city: q("city", 100),
      zip: q("zip", 20),
    };
    const known = (
      await db.read(p.tenantId, (x) =>
        x.query("select 1 from event where tenant_id = $1 and id = $2 and deleted_at is null", [p.tenantId, eventId]),
      )
    ).rowCount;
    if (!known) fail(404, "not found");
    const ck = JSON.stringify([
      p.tenantId,
      eventId,
      keys.company?.trim().toLowerCase() ?? "",
      (keys.email ?? "").split("@")[1]?.toLowerCase() ?? "",
      keys.website?.toLowerCase() ?? "",
      keys.city?.toLowerCase() ?? "",
      keys.zip ?? "",
    ]);
    const audit = (status: string, cached: boolean) =>
      db
        .command(h.ctxOf(c, p), (tx) =>
          tx.audit("account.looked_up", "event", eventId, {
            by: [keys.email || keys.website ? "domain" : null, keys.company ? "name" : null].filter(Boolean),
            status,
            cached,
          }),
        )
        .catch(() => {});
    const src0 = await accountSource(crm, p.tenantId);
    const cacheable = src0.ok && (src0.src.key !== "fake" || accountCaches.demo);
    const hit = cacheable ? accountCaches.match.get(ck) : undefined;
    if (hit) {
      await audit(hit.status, true);
      return c.json(hit);
    }
    const work = async (): Promise<AccountLabel> => {
      const src = src0;
      if (!src.ok) return { status: "off", reason: src.reason, accountName: null, ownerName: null, keyAccount: false };
      const rule = await db.read(p.tenantId, (x) => loadRule(x, p.tenantId, eventId));
      const m = await matchAccount(src.src, keys, ruleFields(rule));
      // a name-only match names the account as a question, without its owner
      if (m.status === "possible")
        return {
          status: "possible",
          reason: "name_only",
          accountName: m.account.name,
          ownerName: null,
          keyAccount: false,
        };
      if (m.status !== "matched")
        return { status: m.status, reason: m.reason, accountName: null, ownerName: null, keyAccount: false };
      const owners = m.account.ownerId
        ? await resolveOwners(
            db,
            p.tenantId,
            eventId,
            src.src,
            [m.account.ownerId],
            m.account.owner ? [m.account.owner] : [],
          )
        : new Map();
      return {
        status: "matched",
        reason: null,
        accountName: m.account.name,
        ownerName: ownerLabel(owners.get(m.account.ownerId ?? "")),
        keyAccount: isKeyAccount(rule, m.account),
      };
    };
    const job = work();
    const v = await within(job, MATCH_BUDGET_MS, {
      status: "off",
      reason: "crm_down",
      accountName: null,
      ownerName: null,
      keyAccount: false,
    } satisfies AccountLabel);
    // a late CRM answer still fills the cache for the next lookup (the phone asks again after sync)
    if (cacheable)
      void job.then(
        (x) => x.status !== "off" && accountCaches.match.set(ck, x),
        () => {},
      );
    await audit(v.status, false);
    return c.json(v);
  });

  app.get("/api/accounts/lead/:leadId", async (c) => {
    const leadId = uuidParam(c, "leadId");
    const pre = h.need(c, "account.read");
    const ev = (
      await db.read(pre.tenantId, (q) =>
        q.query(
          "select event_id, captured_by_principal from lead where tenant_id = $1 and id = $2 and deleted_at is null and erased_at is null",
          [pre.tenantId, leadId],
        ),
      )
    ).rows[0];
    if (!ev) fail(404, "not found");
    const p = h.need(c, "account.read", { eventId: ev.event_id });
    const me = /^user:[0-9a-f-]{36}$/.test(p.ref) ? p.ref.slice(5) : null;
    const view = await db.read(p.tenantId, async (q) => {
      const a = (
        await q.query(
          `select la.*, o.display_name, o.email as owner_email from lead_account la
           left join account_owner o on o.tenant_id = la.tenant_id and o.event_id = la.event_id and o.crm_key = la.crm_key and o.owner_ref = la.owner_ref
           where la.tenant_id = $1 and la.lead_id = $2`,
          [p.tenantId, leadId],
        )
      ).rows[0];
      if (!a) return null;
      const matched = a.status === "matched";
      let alert: LeadAccountView["alert"] = null;
      if (matched && a.signal_id) {
        const rows = (
          await q.query(
            "select channel, status, last_error from booth_signal_delivery where tenant_id = $1 and signal_id = $2",
            [p.tenantId, a.signal_id],
          )
        ).rows;
        const ds = new Map(rows.map((r) => [r.channel as string, r.status as string]));
        // a card waiting on a paused Teams channel is "Teams paused", never "notified"
        const teamsPaused = rows.some(
          (r) => r.channel === "teams" && r.status === "skipped" && r.last_error === "teams_paused",
        );
        const coming = (
          await q.query("select 1 from booth_signal where tenant_id = $1 and dedupe_key = $2", [
            p.tenantId,
            `coming:${a.signal_id}`,
          ])
        ).rowCount;
        const all = [...ds.values()];
        alert = coming
          ? "coming"
          : ds.get("push") === "succeeded"
            ? "notified"
            : ds.get("mail") === "succeeded"
              ? "emailed"
              : all.includes("succeeded")
                ? "notified"
                : all.length && all.every((s) => ["skipped", "dead"].includes(s))
                  ? teamsPaused
                    ? "teams_paused"
                    : "not_reachable"
                  : "pending";
      }
      const viewerIsOwner = matched && !!me && a.owner_user_id === me;
      const capId = /^user:[0-9a-f-]{36}$/.test(ev.captured_by_principal ?? "")
        ? String(ev.captured_by_principal).slice(5)
        : null;
      // @relation(US-248, scope=range_start)
      // the capturer's own contact (the number they set for colleagues; their effective Teams address
      // AC4/AC5: own or admin-set, else the sign-in e-mail, none when switched off)
      const capturer =
        viewerIsOwner && capId && capId !== me
          ? (
              await q.query(
                `select u.id, u.display_name, m.phone, ${TEAMS_ADDRESS_SQL} as teams_address from app_user u left join membership m on m.tenant_id = $1 and m.user_id = u.id where u.id = $2`,
                [p.tenantId, capId],
              )
            ).rows[0]
          : null;
      // @relation(US-248, scope=range_end)
      return {
        status: a.status,
        reason: a.reason,
        accountName: matched || a.status === "possible" ? a.account_name : null,
        ownerName: matched ? (a.display_name ?? (a.owner_email ? String(a.owner_email).split("@")[0] : null)) : null,
        keyAccount: matched && a.key_account,
        alert,
        viewerIsOwner,
        capturer: capturer
          ? {
              userId: capturer.id as string,
              name: (capturer.display_name as string | null) ?? null,
              phone: (capturer.phone as string | null) ?? null,
              teams: (capturer.teams_address as string | null) ?? null,
            }
          : null,
        signalId: viewerIsOwner ? (a.signal_id ?? null) : null,
      } satisfies LeadAccountView;
    });
    return c.json(
      view ??
        ({
          status: "none",
          reason: "not_checked",
          accountName: null,
          ownerName: null,
          keyAccount: false,
          alert: null,
          viewerIsOwner: false,
          capturer: null,
          signalId: null,
        } satisfies LeadAccountView),
    );
  });

  // one tap on "Possible customer: X?" (the capturer or anyone capturing at the event)
  app.post("/api/accounts/lead/:leadId/confirm", async (c) => {
    const leadId = uuidParam(c, "leadId");
    const pre = h.need(c, "account.read");
    const ev = (
      await db.read(pre.tenantId, (q) =>
        q.query(
          "select l.event_id, la.status, la.account_ref from lead l left join lead_account la on la.tenant_id = l.tenant_id and la.lead_id = l.id where l.tenant_id = $1 and l.id = $2 and l.deleted_at is null and l.erased_at is null",
          [pre.tenantId, leadId],
        ),
      )
    ).rows[0];
    if (!ev) fail(404, "not found");
    const p = h.need(c, "lead.capture", { eventId: ev.event_id });
    const b = await h.body(
      c,
      z
        .object({
          accountRef: z
            .string()
            .regex(/^[A-Za-z0-9._:@-]{1,100}$/)
            .optional(),
        })
        .strict(),
    );
    if (ev.status === "matched") return c.json({ status: "matched" });
    if (ev.status !== "possible" || (b.accountRef && b.accountRef !== ev.account_ref))
      fail(409, "nothing to confirm (the possible account changed)");
    const out = await runAccountMatch({ db, jobs: d.jobs, crm }, p.tenantId, leadId, {
      confirm: { accountRef: ev.account_ref, by: p.ref },
    });
    if (out === "gone") fail(404, "not found");
    return c.json({ status: out === "possible" ? "possible" : out === "off" || out === "none" ? out : "matched" });
  });

  app.get("/api/accounts/top", async (c) => {
    const eventId = eventParam(c.req.query("event"));
    const p = h.need(c, "account.read", { eventId });
    const ev = (
      await db.read(p.tenantId, (q) =>
        q.query(
          `select ((coalesce(ends_on, (now() at time zone coalesce(time_zone, 'Europe/Berlin'))::date) + 1)::timestamp at time zone coalesce(time_zone, 'Europe/Berlin')) as valid_until
           from event where tenant_id = $1 and id = $2 and deleted_at is null`,
          [p.tenantId, eventId],
        ),
      )
    ).rows[0];
    if (!ev) fail(404, "not found");
    const base = { eventId, fetchedAt: new Date().toISOString(), validUntil: new Date(ev.valid_until).toISOString() };
    const src = await accountSource(crm, p.tenantId);
    if (!src.ok) return c.json({ ...base, status: "off", reason: src.reason, accounts: [] });
    const rule = await db.read(p.tenantId, (q) => loadRule(q, p.tenantId, eventId));
    // one CRM read per workspace, event and rule per hour, whatever the number of phones
    const tk = JSON.stringify([
      p.tenantId,
      eventId,
      src.src.key,
      rule.mode,
      rule.fieldName,
      rule.fieldValue,
      rule.listNames.length,
      rule.listDomains.length,
    ]);
    const topCacheable = src.src.key !== "fake" || accountCaches.demo;
    const cached = topCacheable ? accountCaches.top.get(tk) : undefined;
    if (cached) return c.json({ ...base, status: "ok", reason: null, accounts: cached.list });
    let list: CrmAccount[];
    try {
      list = await src.src.listAccounts({
        limit: TOP_ACCOUNTS_MAX,
        ...(rule.mode === "field" && rule.fieldName && rule.fieldValue
          ? { where: { field: rule.fieldName, value: rule.fieldValue } }
          : {}),
      });
    } catch (e) {
      return c.json({ ...base, status: "off", reason: offReason(e), accounts: [] });
    }
    // list rule: the uploaded accounts first (with their CRM owner where the CRM has them), then the most recent others
    if (rule.mode === "list")
      list = [...list.filter((a) => isKeyAccount(rule, a)), ...list.filter((a) => !isKeyAccount(rule, a))];
    const owners = await resolveOwners(
      db,
      p.tenantId,
      eventId,
      src.src,
      list.map((a) => a.ownerId ?? "").filter(Boolean),
      list.map((a) => a.owner).filter((o): o is NonNullable<typeof o> => !!o),
    );
    const accounts: TopAccount[] = list
      .slice(0, TOP_ACCOUNTS_MAX)
      .map((a) => ({ name: a.name, domain: a.domain, ownerName: ownerLabel(owners.get(a.ownerId ?? "")) }));
    if (topCacheable) accountCaches.top.set(tk, { list: accounts });
    return c.json({ ...base, status: "ok", reason: null, accounts });
  });

  app.get("/api/accounts/status", async (c) => {
    const p = h.need(c, "account.read");
    const src = await accountSource(crm, p.tenantId);
    if (!src.ok) return c.json({ status: "off", reason: src.reason });
    try {
      await within(src.src.findAccounts({ name: "leadfair probe", limit: 1 }), 5_000, []);
      return c.json({ status: "on", reason: null });
    } catch (e) {
      return c.json({ status: "off", reason: offReason(e) });
    }
  });

  app.get("/api/key-accounts/rule", async (c) => {
    const eventId = eventParam(c.req.query("event"));
    const p = h.need(c, "keyaccount.manage", { eventId });
    const r = await db.read(p.tenantId, async (q) =>
      (
        await q.query("select 1 from event where tenant_id = $1 and id = $2 and deleted_at is null", [
          p.tenantId,
          eventId,
        ])
      ).rowCount
        ? loadRule(q, p.tenantId, eventId)
        : null,
    );
    if (!r) fail(404, "not found");
    return c.json({
      mode: r!.mode,
      fieldName: r!.fieldName,
      fieldValue: r!.fieldValue,
      listCount: r!.listDomains.length + r!.listNames.length,
      list: r!.listLines,
      alertsEnabled: r!.alertsEnabled,
      stored: r!.stored,
    });
  });

  // the CRM's account fields (label, type, options) for the console's picker; never a typed API name
  app.get("/api/key-accounts/fields", async (c) => {
    const eventId = eventParam(c.req.query("event"));
    const p = h.need(c, "keyaccount.manage", { eventId });
    if (
      !(
        await db.read(p.tenantId, (q) =>
          q.query("select 1 from event where tenant_id = $1 and id = $2 and deleted_at is null", [p.tenantId, eventId]),
        )
      ).rowCount
    )
      fail(404, "not found");
    const src = await accountSource(crm, p.tenantId);
    if (!src.ok) return c.json({ status: "off", reason: src.reason, fields: [] });
    if (!src.src.accountFields) return c.json({ status: "off", reason: "scope_missing", fields: [] });
    try {
      const raw = await src.src.accountFields();
      const usable = raw.filter(
        (f) =>
          /^[A-Za-z][A-Za-z0-9_.]{0,79}$/.test(f.name) &&
          ["string", "picklist", "multipicklist", "boolean", "int", "number"].includes(f.type) &&
          !f.externalId,
      );
      const fields: AccountField[] = usable
        .map((f) => ({
          name: f.name,
          label: f.label || f.name,
          type: f.type,
          options: (f.picklist ?? []).slice(0, 200),
        }))
        .sort((a, b) => (b.options.length ? 1 : 0) - (a.options.length ? 1 : 0) || a.label.localeCompare(b.label))
        .slice(0, 300);
      return c.json({ status: "ok", reason: null, fields });
    } catch (e) {
      return c.json({ status: "off", reason: offReason(e), fields: [] });
    }
  });

  app.put("/api/key-accounts/rule", async (c) => {
    const eventId = eventParam(c.req.query("event"));
    const p = h.need(c, "keyaccount.manage", { eventId });
    const b = await h.body(c, KeyAccountRuleInput);
    const list = b.mode === "list" ? parseAccountList(b.list) : { names: [], domains: [] };
    if (b.mode === "list" && !list.names.length && !list.domains.length)
      fail(422, "the list has no company name or domain");
    await db.command(h.ctxOf(c, p), async (tx) => {
      const ok = (
        await tx.q("select 1 from event where tenant_id = $1 and id = $2 and deleted_at is null", [p.tenantId, eventId])
      ).rowCount;
      if (!ok) fail(404, "not found");
      await tx.q(
        `insert into key_account_rule (tenant_id, event_id, mode, field_name, field_value, list_domains, list_names, list_lines, alerts_enabled, updated_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         on conflict (tenant_id, event_id) do update set mode = excluded.mode, field_name = excluded.field_name, field_value = excluded.field_value,
           list_domains = excluded.list_domains, list_names = excluded.list_names, list_lines = excluded.list_lines, alerts_enabled = excluded.alerts_enabled, updated_by = excluded.updated_by, updated_at = now()`,
        [
          p.tenantId,
          eventId,
          b.mode,
          b.mode === "field" ? b.fieldName : null,
          b.mode === "field" ? b.fieldValue : null,
          list.domains,
          list.names,
          b.mode === "list" ? (b.list ?? []).slice(0, 5000) : [],
          b.alertsEnabled,
          p.ref,
        ],
      );
      await tx.audit("keyaccount.rule_set", "event", eventId, {
        mode: b.mode,
        alertsEnabled: b.alertsEnabled,
        listSize: list.domains.length + list.names.length,
        ...(b.mode === "field" ? { field: b.fieldName } : {}),
      });
    });
    accountCaches.top.clear();
    return c.json({
      mode: b.mode,
      fieldName: b.mode === "field" ? b.fieldName : null,
      fieldValue: b.mode === "field" ? b.fieldValue : null,
      listCount: list.domains.length + list.names.length,
      list: b.mode === "list" ? (b.list ?? []) : [],
      alertsEnabled: b.alertsEnabled,
      stored: true,
    });
  });

  if (d.dev) {
    // dev / tests: the demo CRM's accounts and owners (no real CRM involved)
    const Seed = z.object({
      accounts: z
        .array(
          z.object({
            id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
            name: z.string().min(1).max(200),
            domain: z.string().max(200).nullable().optional(),
            ownerId: z.string().max(40).nullable().optional(),
            lastActivityAt: z.string().max(40).nullable().optional(),
            city: z.string().max(100).nullable().optional(),
            postcode: z.string().max(20).nullable().optional(),
            fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
          }),
        )
        .max(2000)
        .default([]),
      owners: z
        .array(
          z.object({
            id: z.string().max(40),
            name: z.string().max(200).nullable(),
            email: z.string().max(320).nullable(),
          }),
        )
        .max(500)
        .default([]),
      noScope: z.boolean().optional(),
      reset: z.boolean().optional(),
    });
    app.post("/api/dev/fake-crm/accounts", async (c) => {
      const p = h.need(c, "integration.manage");
      const b = await h.body(c, Seed);
      if (crm.cfg.fallback !== "fake") fail(409, "no demo CRM in this environment");
      const book = fakeAccountBook(crm.forTenant(p.tenantId) as FakeCrm);
      if (b.reset) {
        book.accounts.clear();
        book.owners.clear();
      }
      for (const a of b.accounts) book.accounts.set(a.id, a);
      for (const o of b.owners) book.owners.set(o.id, o);
      if (b.noScope !== undefined) book.noScope = b.noScope;
      accountCaches.match.clear();
      accountCaches.top.clear();
      return c.json({ accounts: book.accounts.size, owners: book.owners.size });
    });
  }
}
