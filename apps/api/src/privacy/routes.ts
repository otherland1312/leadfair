// Privacy API (SPEC-24): consent notices (versioned, DE/EN), retention policy + sweep, data-subject
// search, access export and erasure, CRM erasure propagation status. DSAR and retention are
// workspace-level (privacy.manage: owner/admin with MFA); notices are readable by every capture login.
import { z } from "zod";
import { EmailAddress } from "../email-address.ts";
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { log } from "../obs/log.ts";
import { tenantHashKey } from "../repo.ts";
import { fail, uuidParam, type App, type RouteHelpers } from "../http/index.ts";
import { maskSubject } from "./mask.ts";
import {
  JOB_CRM_ERASE,
  eraseLead,
  exportSubject,
  findLeads,
  normEmail,
  subjectHash,
  type EraseResult,
} from "./erasure.ts";
import { DEFAULT_NOTICES, DEFAULT_NOTICE_VERSION, type Lang, type Purpose } from "./notices.ts";
import { registerWorksCouncilRoutes } from "./works-council.ts";
import {
  DEFAULT_RETENTION,
  isShortening,
  policyOf,
  RETENTION_COOL_OFF_DAYS,
  RETENTION_FLOORS,
  RetentionRules,
  sweepTenant,
} from "./retention.ts";

export interface PrivacyDeps {
  db: Db;
  jobs: JobRunner;
  hashSecret: string;
  /** opens card images sealed after the CRM push (Art. 15 copy) */
  keyring?: { open<T>(tenantId: string, purpose: string, id: string, sealed: Buffer): Promise<T> };
}

// contract 1.2: marketing_question = the spoken question (published with the consent text)
const PURPOSES = ["marketing_email", "capture_notice", "partner_sharing", "marketing_question"] as const;
/** data-subject requests per workspace and hour */
export const DSAR_PER_HOUR = 20;

export function registerPrivacyRoutes(app: App, d: PrivacyDeps, h: RouteHelpers) {
  const { db, jobs } = d;
  const { need, body, ctxOf } = h;
  const hashKey = (tenantId: string) => tenantHashKey(d.hashSecret, tenantId);
  registerWorksCouncilRoutes(app, d, h);

  // @relation(US-117, scope=range_start)
  // ----------: the texts the phone shows (single source; device sync uses the same view) ----------
  // One entry per purpose x language: the newest published version that is valid now, else the
  // built-in default (textVersionId null). The device stores textVersionId with the consent; the
  // server takes the record's language from that version (migration 0720).
  app.get("/api/consent-texts", async (c) => {
    const p = need(c, "event.read");
    const rows = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select id, purpose, language, version, body, valid_from from consent_text_current where tenant_id = $1",
          [p.tenantId],
        ),
      )
    ).rows;
    const texts = [];
    for (const purpose of PURPOSES)
      for (const language of ["de", "en"] as Lang[]) {
        const r = rows.find((x) => x.purpose === purpose && x.language === language);
        texts.push(
          r
            ? { purpose, language, textVersionId: r.id, version: r.version, body: r.body, validFrom: r.valid_from }
            : {
                purpose,
                language,
                textVersionId: null,
                version: DEFAULT_NOTICE_VERSION,
                body: DEFAULT_NOTICES[purpose as Purpose][language],
                validFrom: null,
              },
        );
      }
    c.header("cache-control", "no-store");
    return c.json({ texts });
  });
  // @relation(US-117, scope=range_end)

  // @relation(REQ-F-100, scope=range_start)
  // ---------- consent notices (text version + language) ----------
  app.get("/api/consent-notices", async (c) => {
    const p = need(c, "event.read");
    const all = c.req.query("history") === "1";
    const rows = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select id, purpose, language, version, body, valid_from, created_at from consent_notice where tenant_id = $1 order by purpose, language, valid_from desc, created_at desc",
          [p.tenantId],
        ),
      )
    ).rows;
    const current = new Map<string, any>();
    for (const r of rows)
      if (!current.has(`${r.purpose}:${r.language}`) && new Date(r.valid_from) <= new Date())
        current.set(`${r.purpose}:${r.language}`, r);
    const out = [];
    for (const purpose of PURPOSES) {
      for (const language of ["en", "de"] as Lang[]) {
        const r = current.get(`${purpose}:${language}`);
        out.push(
          r
            ? { purpose, language, version: r.version, body: r.body, validFrom: r.valid_from, id: r.id, default: false }
            : {
                purpose,
                language,
                version: DEFAULT_NOTICE_VERSION,
                body: DEFAULT_NOTICES[purpose as Purpose][language],
                validFrom: null,
                id: null,
                default: true,
              },
        );
      }
    }
    return c.json({
      current: out,
      ...(all
        ? {
            history: rows.map((r) => ({
              id: r.id,
              purpose: r.purpose,
              language: r.language,
              version: r.version,
              body: r.body,
              validFrom: r.valid_from,
            })),
          }
        : {}),
    });
  });
  // @relation(REQ-F-100, scope=range_end)

  app.post("/api/consent-notices", async (c) => {
    const p = need(c, "privacy.manage");
    const b = await body(c, ConsentNoticeBody);
    // a notice cannot be backdated (it would claim visitors saw a text that did not exist then)
    if (b.validFrom && Date.parse(b.validFrom) < Date.now() - 5 * 60_000)
      fail(400, "validFrom must not lie in the past");
    const r = await db
      .command(ctxOf(c, p), async (tx) => {
        const row = (
          await tx.q(
            "insert into consent_notice (tenant_id, purpose, language, version, body, valid_from, created_by) values ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now()), $7) returning id, valid_from",
            [p.tenantId, b.purpose, b.language, b.version, b.body, b.validFrom ?? null, p.ref],
          )
        ).rows[0];
        await tx.audit("consent_notice.published", "consent_notice", row.id, {
          purpose: b.purpose,
          language: b.language,
          version: b.version,
          chars: b.body.length,
        });
        return row;
      })
      .catch((e) =>
        String(e.message).includes("consent_notice_tenant_id_purpose_language_version_key")
          ? fail(409, "this version exists already; notices are immutable, publish a new version")
          : Promise.reject(e),
      );
    return c.json({ id: r.id, ...b, validFrom: r.valid_from }, 201);
  });

  // @relation(REQ-F-103, scope=range_start)
  // ---------- retention ----------
  app.get("/api/privacy/retention", async (c) => {
    const p = need(c, "privacy.manage");
    const pol = await policyOf(db, p.tenantId);
    return c.json({
      rules: pol.rules,
      pending: pol.pending,
      defaults: DEFAULT_RETENTION,
      floors: RETENTION_FLOORS,
      coolOffDays: RETENTION_COOL_OFF_DAYS,
    });
  });
  // @relation(REQ-F-103, scope=range_end)

  // an extension applies at once; a shortening (more or earlier deletion) is scheduled and takes
  // effect after the cool-off (every owner sees it in the console and the audit log meanwhile)
  app.put("/api/privacy/retention", async (c) => {
    const p = need(c, "privacy.manage");
    const rules = await body(c, RetentionRules);
    const cur = (await policyOf(db, p.tenantId)).rules;
    const shorten = isShortening(cur, rules);
    const effectiveAt = new Date(Date.now() + RETENTION_COOL_OFF_DAYS * 86_400_000).toISOString();
    await db.command(ctxOf(c, p), async (tx) => {
      if (shorten) {
        await tx.q(
          `insert into retention_policy (tenant_id, rules, updated_by, pending_rules, pending_effective_at) values ($1, $2, $3, $4, $5)
           on conflict (tenant_id) do update set pending_rules = excluded.pending_rules, pending_effective_at = excluded.pending_effective_at, updated_by = excluded.updated_by, updated_at = now()`,
          [p.tenantId, cur, p.ref, rules, effectiveAt],
        );
        await tx.audit("retention.policy_change_scheduled", "retention_policy", p.tenantId, {
          rules,
          previous: cur,
          effectiveAt,
        });
      } else {
        await tx.q(
          `insert into retention_policy (tenant_id, rules, updated_by) values ($1, $2, $3)
           on conflict (tenant_id) do update set rules = excluded.rules, pending_rules = null, pending_effective_at = null, updated_by = excluded.updated_by, updated_at = now(), version = retention_policy.version + 1`,
          [p.tenantId, rules, p.ref],
        );
        await tx.audit("retention.policy_changed", "retention_policy", p.tenantId, { rules, previous: cur });
      }
    });
    return c.json(shorten ? { rules: cur, pending: { rules, effectiveAt } } : { rules, pending: null });
  });

  app.post("/api/privacy/retention/run", async (c) => {
    const p = need(c, "privacy.manage");
    const r = await sweepTenant(db, jobs, p.tenantId, hashKey(p.tenantId), new Date(), p.ref);
    return c.json(r);
  });

  // @relation(REQ-F-102, scope=range_start)
  // ---------- data subjects ----------
  app.post("/api/privacy/subjects/search", async (c) => {
    const p = need(c, "privacy.manage");
    const l = await body(c, Lookup);
    const found = await db.read(p.tenantId, (q) => findLeads(q, p.tenantId, l));
    // The search itself is a data-subject action: audited without the lookup value
    await db.command(ctxOf(c, p), (tx) =>
      tx.audit("privacy.subject_searched", "tenant", p.tenantId, { by: Object.keys(l)[0], matches: found.length }),
    );
    return c.json({ matches: found });
  });
  // @relation(REQ-F-102, scope=range_end)

  app.post("/api/privacy/dsar", async (c) => {
    const p = need(c, "privacy.manage");
    // one request = one data subject. The subject is named by its identifier; every lead must be
    // found by it, or be confirmed explicitly by the admin (recorded). The requester's verification is
    // recorded; requests are rate-limited per workspace.
    const b = await body(c, DsarBody);
    if (b.kind === "erasure" && !b.confirm) fail(400, 'erasure needs confirm: "ERASE" (EN) or "LÖSCHEN" (DE)');
    const leadIds = [...new Set(b.leadIds.map((x) => x.toLowerCase()))];
    const key = hashKey(p.tenantId);
    const recent = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select count(*)::int as n from dsar_request where tenant_id = $1 and created_at > now() - interval '1 hour'",
          [p.tenantId],
        ),
      )
    ).rows[0].n as number;
    if (recent >= DSAR_PER_HOUR) fail(429, "too many data-subject requests in the last hour", { limit: DSAR_PER_HOUR });
    const found = await db.read(p.tenantId, (q) => findLeads(q, p.tenantId, { leadIds }, 500));
    if (found.length !== leadIds.length)
      fail(404, "unknown or already erased lead in leadIds", { found: found.map((f) => f.leadId) });
    const ofSubject = new Set(
      (await db.read(p.tenantId, (q) => findLeads(q, p.tenantId, b.subject, 500))).map((f) => f.leadId),
    );
    const confirmed = new Set((b.confirmedUnmatched ?? []).map((x) => x.toLowerCase()));
    const foreign = leadIds.filter((id) => !ofSubject.has(id) && !confirmed.has(id));
    if (foreign.length)
      fail(422, "lead_not_of_subject", {
        message:
          "these reports are not found by the subject's identifier; confirm each one explicitly (confirmedUnmatched) if it belongs to the same person",
        leadIds: foreign,
      });
    const subjectValue =
      "email" in b.subject ? normEmail(b.subject.email) : "phone" in b.subject ? b.subject.phone : b.subject.name;
    const email =
      "email" in b.subject
        ? b.subject.email
        : found.map((f) => f.email).find((e): e is string => Boolean(e?.includes("@")));
    const sHash =
      "phone" in b.subject
        ? subjectHash(key, "phone", b.subject.phone)
        : email
          ? subjectHash(key, "email", email)
          : subjectHash(key, "email", `name:${subjectValue.toLowerCase()}`);
    const hint = email
      ? maskSubject(normEmail(email))
      : "phone" in b.subject
        ? maskSubject(b.subject.phone)
        : `${leadIds.length} report(s), by name`;
    const provenance = {
      leadIds,
      confirmedUnmatched: [...confirmed],
      verification: b.verification.method,
      by: Object.keys(b.subject)[0],
    };
    if (b.kind === "access") {
      const data = await db.read(p.tenantId, (q) => exportSubject(q, p.tenantId, leadIds, key, d.keyring));
      const id = await db.command(ctxOf(c, p), async (tx) => {
        const row = (
          await tx.q(
            "insert into dsar_request (tenant_id, kind, status, subject_hash, subject_hint, lead_count, result, requested_by, completed_at, lead_ids, verification) values ($1, 'access', 'done', $2, $3, $4, $5, $6, now(), $7, $8) returning id",
            [
              p.tenantId,
              sHash,
              hint,
              leadIds.length,
              { leads: data.leads.length, contacts: data.contacts.length },
              p.ref,
              leadIds,
              b.verification,
            ],
          )
        ).rows[0];
        await tx.audit("privacy.dsar_access", "dsar_request", row.id, { leads: leadIds.length, ...provenance });
        return row.id as string;
      });
      c.header("content-disposition", `attachment; filename="dsar-${id}.json"`);
      c.header("cache-control", "no-store");
      return c.json({ requestId: id, ...data });
    }
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const dsar = (
        await tx.q(
          "insert into dsar_request (tenant_id, kind, status, subject_hash, subject_hint, lead_count, requested_by, lead_ids, verification) values ($1, 'erasure', 'done', $2, $3, $4, $5, $6, $7) returning id",
          [p.tenantId, sHash, hint, leadIds.length, p.ref, leadIds, b.verification],
        )
      ).rows[0].id as string;
      const results: EraseResult[] = [];
      for (const id of leadIds)
        results.push(await eraseLead(tx, jobs, id, { propagate: true, reason: "dsar", dsarId: dsar, hashKey: key }));
      if (email)
        await tx.q(
          "insert into suppression (tenant_id, subject_hash, reason) values ($1, $2, 'erased') on conflict do nothing",
          [p.tenantId, subjectHash(key, "email", email)],
        );
      const summary = {
        leads: results.filter((r) => r.erased).length,
        crm: results.reduce(
          (a, r) => ({
            queued: a.queued + r.crm.queued,
            skippedExisting: a.skippedExisting + r.crm.skippedExisting,
            notApplicable: a.notApplicable + r.crm.notApplicable,
          }),
          { queued: 0, skippedExisting: 0, notApplicable: 0 },
        ),
        csvExports: "not applicable: exported files are the customer's copy",
      };
      await tx.q("update dsar_request set result = $3, completed_at = now() where tenant_id = $1 and id = $2", [
        p.tenantId,
        dsar,
        summary,
      ]);
      await tx.audit("privacy.dsar_erasure", "dsar_request", dsar, { ...summary, ...provenance });
      return { requestId: dsar, ...summary };
    });
    log("info", "dsar erasure done", { leads: out.leads, crmQueued: out.crm.queued });
    return c.json(out);
  });

  app.get("/api/privacy/dsar", async (c) => {
    const p = need(c, "privacy.manage");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select id, kind, status, subject_hint, lead_count, result, requested_by, created_at, completed_at from dsar_request where tenant_id = $1 order by created_at desc limit 200",
        [p.tenantId],
      ),
    );
    return c.json(
      r.rows.map((x) => ({
        id: x.id,
        kind: x.kind,
        status: x.status,
        subjectHint: x.subject_hint,
        leadCount: x.lead_count,
        result: x.result,
        requestedBy: x.requested_by,
        createdAt: x.created_at,
        completedAt: x.completed_at,
      })),
    );
  });

  app.get("/api/privacy/crm-erasures", async (c) => {
    const p = need(c, "privacy.manage");
    const dsar = c.req.query("dsar");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select id, dsar_id, integration_kind, remote_object, remote_id, status, detail, attempts, created_at, done_at from crm_erasure where tenant_id = $1 and ($2::uuid is null or dsar_id = $2) order by created_at desc limit 500",
        [p.tenantId, dsar && /^[0-9a-f-]{36}$/i.test(dsar) ? dsar : null],
      ),
    );
    return c.json(
      r.rows.map((x) => ({
        id: x.id,
        dsarId: x.dsar_id,
        crm: x.integration_kind,
        object: x.remote_object,
        recordId: x.remote_id,
        status: x.status,
        detail: x.detail,
        attempts: x.attempts,
        createdAt: x.created_at,
        doneAt: x.done_at,
      })),
    );
  });

  app.post("/api/privacy/crm-erasures/:id/retry", async (c) => {
    const p = need(c, "privacy.manage");
    const id = uuidParam(c, "id");
    const ok = await db.command(ctxOf(c, p), async (tx) => {
      // a row stuck in pending (its job died before recording a result) can be retried after an hour
      const r = await tx.q(
        "update crm_erasure set status = 'pending', detail = null where tenant_id = $1 and id = $2 and (status = 'failed' or (status = 'pending' and created_at < now() - interval '1 hour')) returning id",
        [p.tenantId, id],
      );
      if (!r.rowCount) return false;
      await jobs.enqueue(
        tx.client,
        JOB_CRM_ERASE,
        { tenantId: p.tenantId, erasureId: id },
        { jobKey: `crm-erase:${id}` },
      );
      await tx.audit("privacy.crm_erasure_retried", "crm_erasure", id, {});
      return true;
    });
    if (!ok) fail(404, "not found or not failed");
    return c.json({ id, status: "pending" });
  });
}

export const Lookup = z.union([
  z.object({ email: EmailAddress() }).strict(),
  z.object({ phone: z.string().regex(/^[+0-9 ()/.-]{5,40}$/) }).strict(),
  z.object({ name: z.string().max(120).trim().min(2) }).strict(),
]);
// Request bodies, named so the public API (/v1) validates and documents the same schema
/** POST /api/consent-notices */
export const ConsentNoticeBody = z
  .object({
    purpose: z.enum(PURPOSES),
    language: z.enum(["de", "en"]),
    version: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,32}$/)
      .refine((v) => v !== DEFAULT_NOTICE_VERSION, "reserved"),
    body: z.string().max(20_000).trim().min(1),
    validFrom: z.iso.datetime().optional(),
  })
  .strict();
/** POST /api/privacy/dsar */
export const DsarBody = z
  .object({
    kind: z.enum(["access", "erasure"]),
    leadIds: z.array(z.uuid()).min(1).max(200),
    // @relation(US-401-AC2, scope=range_start)
    // The confirmation word follows the UI language
    confirm: z.enum(["ERASE", "LÖSCHEN"]).optional(),
    // @relation(US-401-AC2, scope=range_end)
    subject: Lookup,
    confirmedUnmatched: z.array(z.uuid()).max(200).optional(),
    verification: z
      .object({
        method: z.enum(["email_reply", "id_document", "in_person", "signed_letter", "account", "other"]),
        reference: z.string().max(200).trim().min(3),
      })
      .strict(),
  })
  .strict();
