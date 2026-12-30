// @relation(US-116, US-117-AC3, US-118, US-114-AC1, scope=file)
// Console setup routes. Registered from
// routes.ts (registerSetupRoutes) with the app's own helpers.
//   GET  /api/events/:id/badge-setup             chosen source, camera default, provider (no secret), DPO kind
//   POST /api/events/:id/badge-setup/test        decode a sample badge {payload}: vCard/MeCard values, pretix
//                                                lookup values, or "ID only" (nothing is stored)
//   PUT  /api/events/:id/badge-setup             choose the source {kind, cameraDefault?, sample?}
//   PUT  /api/events/:id/badge-setup/pretix      pretix event + API token (admin + MFA: credentials);
//                                                the token goes to the encrypted secret store, never back out
//   GET  /api/events/:id/setup/checklist         blocking items before the fair (+ queues the one notice e-mail)
//   GET  /api/events/:id/setup/test-lead         the wizard test lead: in the CRM (with a link) / stored / reason
//   POST /api/integrations/:id/mappings/:version/check   dry-run issues with a fix in words
//   POST /api/integrations/:id/mappings/:version/fix     apply a one-click fix -> a new draft version
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import {
  BadgeLookupError,
  BadgeProviderConfig,
  PretixConfig,
  createProvider,
  decodeBadgeGuarded,
  sanitizeFields,
  type BadgeProviderConfig as Cfg,
  type Decoded,
} from "@leadfair/badge";
import { egressFetch } from "@leadfair/egress";
import { inEventScope } from "@leadfair/policy";
import { fail, uuidParam, type App, type RouteHelpers, type Ctx } from "../http/index.ts";
import * as repo from "../repo.ts";
import { RateLimiter } from "../http/ratelimit.ts";
import { badgeRuntime, egressPolicyFromEnv, fakeKey, loadBadgeConfig, requeueEvent } from "../sync/badge.ts";
import { putSecret, secretResolver } from "../sync/secrets.ts";
import { checklist, queueNoticeIfBlocking } from "./checklist.ts";
import { fixFor, type DryIssue } from "./fixes.ts";

export type SourceKind = "vcard" | "pretix" | "id_only" | "none";

/** What a sample decodes to, in the words of the setup step (no regex, no "pattern"). */
export type SampleResult =
  | { result: "vcard"; format: "vcard" | "mecard"; fields: Record<string, string> }
  | { result: "lookup"; provider: string; fields: Record<string, string> }
  | { result: "lookup_not_found"; provider: string; id: string }
  | { result: "lookup_failed"; provider: string; retryable: boolean; id: string }
  | { result: "id_only"; id: string }
  | { result: "url" }
  | { result: "empty" };

/** The source a sample result suggests, and the camera default that goes with it. */
export const suggestion = (r: SampleResult): { kind: SourceKind; cameraDefault: "badge" | "card" } =>
  r.result === "vcard"
    ? { kind: "vcard", cameraDefault: "badge" }
    : r.result === "lookup" || r.result === "lookup_failed" || r.result === "lookup_not_found"
      ? { kind: "pretix", cameraDefault: "badge" }
      : r.result === "id_only"
        ? { kind: "id_only", cameraDefault: "card" }
        : { kind: "none", cameraDefault: "card" };

/** Sample tests with a provider look up real attendees: capped so the test cannot be used to harvest them. */
export const sampleRate = { limiter: new RateLimiter({ perPrincipalPerMin: 10, perTenantPerMin: 30 }), perDay: 100 };

export function registerSetupRoutes(
  app: App,
  d: { db: Db; jobs: JobRunner; /** the `tenant-secrets` subkey of keys.ts */ secretsKey: Buffer },
  h: RouteHelpers,
) {
  const { db, jobs } = d;
  const { need, body, ctxOf } = h;

  async function managed(c: Ctx, action: "event.update" | "integration.manage" = "event.update") {
    const id = uuidParam(c, "id");
    const p = need(c, action, { eventId: id });
    if (!inEventScope(p, id)) fail(404, "not found");
    const ev = await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, id));
    if (!ev) fail(404, "not found");
    return { p, ev: ev! };
  }

  const providerView = (cfg: Cfg | null) => {
    if (!cfg) return null;
    const pr = cfg.provider;
    if (pr.provider === "pretix")
      return {
        provider: "pretix",
        baseUrl: pr.baseUrl,
        organizer: pr.organizer,
        event: pr.event,
        lookup: pr.lookup,
        tokenStored: true,
      };
    return { provider: pr.provider };
  };

  app.get("/api/events/:id/badge-setup", async (c) => {
    const { p, ev } = await managed(c);
    const out = await db.read(p.tenantId, async (q) => ({
      source:
        (
          await q.query(
            "select kind, camera_default, sample, decided_by, updated_at from badge_source where tenant_id = $1 and event_id = $2",
            [p.tenantId, ev.id],
          )
        ).rows[0] ?? null,
      cfg: await loadBadgeConfig(q, p.tenantId, ev.id),
      scans: (
        await q.query(
          "select status, count(*)::int as n from badge_scan where tenant_id = $1 and event_id = $2 group by status",
          [p.tenantId, ev.id],
        )
      ).rows,
    }));
    return c.json({
      eventId: ev.id,
      source: out.source
        ? {
            kind: out.source.kind,
            cameraDefault: out.source.camera_default,
            sample: out.source.sample,
            decidedBy: out.source.decided_by,
            updatedAt: out.source.updated_at,
          }
        : null,
      cameraDefault: out.source?.camera_default ?? "badge",
      provider: providerView(out.cfg),
      lookups: Object.fromEntries(out.scans.map((s) => [s.status, s.n])),
    });
  });

  app.post("/api/events/:id/badge-setup/test", async (c) => {
    const { p, ev } = await managed(c);
    const b = await body(c, BadgeTestBody);
    const cfg = await db.read(p.tenantId, (q) => loadBadgeConfig(q, p.tenantId, ev.id));
    const decoded: Decoded = (() => {
      try {
        return decodeBadgeGuarded(b.payload, cfg?.patterns ?? []);
      } catch {
        return decodeBadgeGuarded(b.payload, []);
      }
    })();
    let r: SampleResult;
    if (decoded.kind !== "badge_id")
      r =
        decoded.kind === "url"
          ? { result: "url" }
          : decoded.kind === "empty"
            ? { result: "empty" }
            : {
                result: "vcard",
                format: decoded.kind,
                fields: sanitizeFields(decoded.fields as Record<string, unknown>) as Record<string, string>,
              };
    else if (!cfg) r = { result: "id_only", id: decoded.id.slice(0, 64) };
    else {
      const wait = sampleRate.limiter.take(p.tenantId, p.ref);
      if (wait) {
        c.header("retry-after", String(wait));
        fail(429, "rate limited", { retryAfterSec: wait });
      }
      // a daily cap per workspace from the audit log (shared by every API process)
      const today = (
        await db.read(p.tenantId, (q) =>
          q.query(
            "select count(*)::int as n from audit_log where tenant_id = $1 and action = 'badge_setup.looked_up' and ts > now() - interval '1 day'",
            [p.tenantId],
          ),
        )
      ).rows[0].n as number;
      if (today >= sampleRate.perDay) fail(429, "daily sample lookup limit reached");
      const id = decoded.id.slice(0, 200);
      try {
        const refs = ["tokenRef" in cfg.provider ? (cfg.provider.tokenRef as string | undefined) : undefined];
        const secrets = await db.read(p.tenantId, (q) => secretResolver(d.secretsKey, q, p.tenantId, refs));
        const provider = createProvider(cfg.provider, secrets, {
          fakeKey: fakeKey(p.tenantId, ev.id),
          fetch: badgeRuntime.fetch ?? egressFetch(badgeRuntime.egress ?? egressPolicyFromEnv()),
        });
        const got = await provider.resolve(id, { signal: AbortSignal.timeout(5000) });
        r =
          got.status === "resolved"
            ? {
                result: "lookup",
                provider: cfg.provider.provider,
                fields: sanitizeFields(got.visitor.fields as Record<string, unknown>) as Record<string, string>,
              }
            : { result: "lookup_not_found", provider: cfg.provider.provider, id: id.slice(0, 64) };
      } catch (e) {
        r = {
          result: "lookup_failed",
          provider: cfg.provider.provider,
          retryable: e instanceof BadgeLookupError ? e.retryable : true,
          id: id.slice(0, 64),
        };
      }
    }
    // the looked-up ID is audited as a hash: a harvesting attempt leaves a trail without storing the IDs
    const looked = r.result === "lookup" || r.result === "lookup_not_found" || r.result === "lookup_failed";
    await db.command(ctxOf(c, p), (tx) =>
      tx.audit(looked ? "badge_setup.looked_up" : "badge_setup.tested", "event", ev.id, {
        result: r.result,
        ...(looked
          ? {
              idHash: createHash("sha256")
                .update(`${p.tenantId}:${decoded.kind === "badge_id" ? decoded.id : ""}`)
                .digest("hex")
                .slice(0, 16),
            }
          : {}),
      }),
    );
    return c.json({ ...r, suggestion: suggestion(r) });
  });

  app.put("/api/events/:id/badge-setup", async (c) => {
    const { p, ev } = await managed(c);
    const b = await body(c, BadgeSetupBody);
    // @relation(US-116-AC2, scope=range_start)
    // ID only: nobody should scan ID-only badges all day; the phones start in card mode
    const camera = b.cameraDefault ?? (b.kind === "id_only" || b.kind === "none" ? "card" : "badge");
    // @relation(US-116-AC2, scope=range_end)
    const sample = b.sample ? sanitizeFields(b.sample) : null;
    await db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        `insert into badge_source (tenant_id, event_id, kind, camera_default, sample, decided_by) values ($1, $2, $3, $4, $5, $6)
         on conflict (tenant_id, event_id) do update set kind = excluded.kind, camera_default = excluded.camera_default, sample = excluded.sample, decided_by = excluded.decided_by, updated_at = now()`,
        [p.tenantId, ev.id, b.kind, camera, sample, p.label.slice(0, 200)],
      );
      await tx.audit("badge_setup.chosen", "event", ev.id, { kind: b.kind, cameraDefault: camera });
    });
    return c.json({ eventId: ev.id, kind: b.kind, cameraDefault: camera });
  });

  app.put("/api/events/:id/badge-setup/pretix", async (c) => {
    // the token is a credential for a third party: admin + MFA only, like PUT /badge-provider
    const { p, ev } = await managed(c, "integration.manage");
    const b = await body(c, PretixSetupBody);
    const name = `pretix-${ev.id.slice(0, 8)}`;
    const host = new URL(b.baseUrl).hostname.toLowerCase();
    const requeued = await db.command(ctxOf(c, p), async (tx) => {
      const existing = await loadBadgeConfig(tx.client, p.tenantId, ev.id);
      const stored = (
        await tx.q("select allowed_host from tenant_secret where tenant_id = $1 and name = $2", [p.tenantId, name])
      ).rows[0];
      if (!b.token && (!stored || stored.allowed_host !== host))
        fail(422, "token_required", {
          message: "Enter the pretix API token (the stored one belongs to another server).",
        });
      if (b.token) {
        await putSecret(d.secretsKey, tx, name, b.token, host, p.ref);
        await tx.audit("secret.stored", "tenant_secret", name, { allowedHost: host });
      }
      const cfg = BadgeProviderConfig.parse({
        provider: {
          provider: "pretix",
          baseUrl: b.baseUrl,
          organizer: b.organizer,
          event: b.event,
          lookup: b.lookup,
          tokenRef: `secret:${name}`,
        },
        patterns: existing?.patterns ?? [],
      });
      await tx.q(
        `insert into badge_provider_config (tenant_id, event_id, config, updated_by) values ($1, $2, $3, $4)
         on conflict (tenant_id, event_id) do update set config = excluded.config, updated_by = excluded.updated_by, updated_at = now()`,
        [p.tenantId, ev.id, cfg, p.ref],
      );
      await tx.q(
        `insert into badge_source (tenant_id, event_id, kind, camera_default, decided_by) values ($1, $2, 'pretix', 'badge', $3)
         on conflict (tenant_id, event_id) do update set kind = 'pretix', camera_default = 'badge', decided_by = excluded.decided_by, updated_at = now()`,
        [p.tenantId, ev.id, p.label.slice(0, 200)],
      );
      await tx.audit("badge_provider.configured", "event", ev.id, {
        provider: "pretix",
        patterns: cfg.patterns.length,
        via: "badge_setup",
      });
      // @relation(REQ-F-023, scope=range_start)
      // scans that waited for a provider (or failed) are looked up now: no rescan
      return requeueEvent(jobs, tx, ev.id);
      // @relation(REQ-F-023, scope=range_end)
    });
    return c.json({ eventId: ev.id, provider: "pretix", requeued });
  });

  app.get("/api/events/:id/setup/checklist", async (c) => {
    const { p, ev } = await managed(c);
    const r = await db.read(p.tenantId, (q) => checklist(q, p.tenantId, ev.id));
    // a blocking item seen for the first time sends its one e-mail now (the hourly sweep is the fallback)
    if (r.items.some((i) => i.key === "consent_text" && i.state === "blocking" && !i.notice))
      await db.command(ctxOf(c, p), (tx) => queueNoticeIfBlocking(jobs, tx, ev.id, r.items));
    return c.json({ eventId: ev.id, ...r });
  });

  app.get("/api/events/:id/setup/test-lead", async (c) => {
    const { p, ev } = await managed(c);
    const r = await db.read(p.tenantId, async (q) => {
      const st = (
        await q.query("select test_lead_id, crm_skipped from setup_state where tenant_id = $1 and event_id = $2", [
          p.tenantId,
          ev.id,
        ])
      ).rows[0];
      if (!st?.test_lead_id) return null;
      const s = (
        await q.query(
          "select status, crm_id, crm_object, reason, error_code from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'",
          [p.tenantId, st.test_lead_id],
        )
      ).rows[0];
      const integ = (
        await q.query(
          "select kind, name, account_id, instance_url from integration where tenant_id = $1 and status = 'active' limit 1",
          [p.tenantId],
        )
      ).rows[0];
      return { leadId: st.test_lead_id as string, s, integ, skipped: Boolean(st.crm_skipped) };
    });
    if (!r) return c.json({ eventId: ev.id, state: "none" });
    if (!r.integ) return c.json({ eventId: ev.id, leadId: r.leadId, state: "stored_for_csv" });
    const status = r.s?.status ?? "pending";
    if (status === "synced")
      return c.json({
        eventId: ev.id,
        leadId: r.leadId,
        state: "in_crm",
        crm: r.integ.kind,
        crmName: r.integ.name,
        recordUrl: recordUrl(r.integ, r.s.crm_object, r.s.crm_id),
        crmId: r.s.crm_id,
      });
    if (status === "error")
      return c.json({
        eventId: ev.id,
        leadId: r.leadId,
        state: "rejected",
        crm: r.integ.kind,
        reason: plainReason(r.s.reason),
      });
    if (status === "review") return c.json({ eventId: ev.id, leadId: r.leadId, state: "review", crm: r.integ.kind });
    return c.json({
      eventId: ev.id,
      leadId: r.leadId,
      state: "waiting",
      crm: r.integ.kind,
      reason: r.s?.reason ? plainReason(r.s.reason) : null,
    });
  });

  // @relation(US-114-AC1, scope=range_start)
  // ----------: dry-run problems with a fix in words, one-click picklist fix ----------
  // The dry-run itself lives in crm/routes.ts; this asks it through the app (same authentication,
  // same policy) and words every issue.
  const internal = async (c: Ctx, method: string, path: string, payload?: unknown) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    for (const k of ["authorization", "x-tenant-id"]) {
      const v = c.req.header(k);
      if (v) headers[k] = v;
    }
    const res = await app.request(path, {
      method,
      headers,
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    });
    const json = (await res.json().catch(() => null)) as any;
    if (!res.ok)
      fail(res.status as 400, json?.error ?? "crm request failed", json && typeof json === "object" ? json : {});
    return json;
  };
  // @relation(US-114-AC1, scope=range_end)

  const integrationKind = async (c: Ctx) => {
    const p = need(c, "integration.manage");
    const id = uuidParam(c, "id");
    const row = (
      await db.read(p.tenantId, (q) =>
        q.query("select kind from integration where tenant_id = $1 and id = $2", [p.tenantId, id]),
      )
    ).rows[0];
    if (!row) fail(404, "not found");
    const qs = await db
      .read(p.tenantId, (q) => repo.listEvents(q, p.tenantId, null))
      .then((evs) =>
        evs.flatMap((e) =>
          e.questionnaire.questions.map((x) => ({ id: x.id, label: x.label, type: x.type, options: x.options ?? [] })),
        ),
      );
    return { kind: row.kind as string, id, questions: qs };
  };

  /** a value translation without a fallback drops every answer it does not name: report those */
  const untranslated = (doc: any, questions: { id: string; type: string; options: string[] }[]): DryIssue[] => {
    const out: DryIssue[] = [];
    for (const om of doc?.objects ?? [])
      for (const f of om.fields ?? []) {
        const map = (f.transforms ?? []).find((t: any) => t.op === "map");
        if (!map || map.fallback !== undefined || typeof f.source !== "string" || !f.source.startsWith("answers."))
          continue;
        const q = questions.find((x) => x.id === f.source.slice(8));
        const values = q ? (q.type === "boolean" ? ["true", "false"] : q.options) : [];
        const missing = [...new Set(values)].filter((v) => !(v in map.values));
        if (missing.length)
          out.push({
            severity: "error",
            object: om.object,
            field: f.target,
            source: f.source,
            code: "values_untranslated",
            message: missing.map((m) => `"${m}"`).join(", "),
          });
      }
    return out;
  };
  const checked = async (c: Ctx, id: string, v: number, kind: string, questions: any[]) => {
    const dry = await internal(c, "POST", `/api/integrations/${id}/mappings/${v}/preview`, {});
    const doc = (await internal(c, "GET", `/api/integrations/${id}/mappings/${v}`)).doc;
    const issues = [...(dry.issues as DryIssue[]), ...untranslated(doc, questions)].map((i) => ({
      ...i,
      fix: fixFor(i, kind, questions),
    }));
    const ok = !issues.some((i) => i.severity === "error");
    return { version: v, ok, canActivate: ok, issues };
  };

  app.post("/api/integrations/:id/mappings/:version/check", async (c) => {
    const { kind, id, questions } = await integrationKind(c);
    return c.json(await checked(c, id, Number(c.req.param("version")), kind, questions));
  });

  app.post("/api/integrations/:id/mappings/:version/fix", async (c) => {
    const { kind, id, questions } = await integrationKind(c);
    const v = Number(c.req.param("version"));
    const b = await body(c, MappingFixBody);
    // the problem is recomputed from the current dry-run, never taken from the client
    const dry = await internal(c, "POST", `/api/integrations/${id}/mappings/${v}/preview`, {});
    const issue = (dry.issues as DryIssue[]).find(
      (i) => i.code === "picklist_value" && i.object === b.object && i.field === b.field,
    );
    const tr = issue ? fixFor(issue, kind, questions).translate : undefined;
    if (!tr) fail(409, "no value translation for this field");
    // every bad value needs an allowed target: the chosen ones, else the sure suggestions; report the rest
    const chosen = { ...tr!.suggested, ...(b.values ?? {}) };
    const missing = tr!.bad.filter((x) => !chosen[x]);
    const invalid = tr!.truncated ? [] : tr!.bad.filter((x) => chosen[x] && !tr!.allowed.includes(chosen[x]!));
    if (missing.length || invalid.length)
      fail(422, "values_without_translation", { missing, invalid, allowed: tr!.allowed });
    const cur = await internal(c, "GET", `/api/integrations/${id}/mappings/${v}`);
    const doc = cur.doc;
    const om = doc.objects.find((o: any) => o.object === b.object);
    const fm = om?.fields.find((f: any) => f.target === b.field);
    if (!fm) fail(409, "the field is no longer mapped");
    const transforms: any[] = fm.transforms ?? [];
    const existing = transforms.find((t) => t.op === "map");
    if (existing) {
      // a bad value is either the output of this translation ("> 12 months" -> "Colder") or an answer it lets through
      for (const bad of tr!.bad) {
        const keys = Object.keys(existing.values).filter((k) => existing.values[k] === bad);
        if (existing.fallback === bad) existing.fallback = chosen[bad];
        if (keys.length) for (const k of keys) existing.values[k] = chosen[bad];
        else existing.values[bad] = chosen[bad];
      }
    }
    // identity for the allowed values; the untranslated check reports every answer still without a value
    else
      transforms.unshift({
        op: "map",
        values: {
          ...Object.fromEntries(tr!.allowed.map((a) => [a, a])),
          ...Object.fromEntries(tr!.bad.map((x) => [x, chosen[x]!])),
        },
      });
    fm.transforms = transforms;
    const created = await internal(c, "POST", `/api/integrations/${id}/mappings`, { doc });
    return c.json(await checked(c, id, created.version, kind, questions));
  });
}

// @relation(US-118-AC1, scope=range_start)
/** Deep link to the CRM record. */
export function recordUrl(
  integ: { kind: string; account_id: string | null; instance_url: string | null },
  object: string | null,
  id: string | null,
): string | null {
  if (!id) return null;
  const safeId = encodeURIComponent(id);
  if (integ.kind === "hubspot") {
    const type = object && /^(companies|company)$/i.test(object) ? "0-2" : "0-1";
    return integ.account_id
      ? `https://app.hubspot.com/contacts/${encodeURIComponent(integ.account_id)}/record/${type}/${safeId}`
      : null;
  }
  if (
    integ.kind === "salesforce" &&
    integ.instance_url &&
    /^https:\/\/[A-Za-z0-9.-]+$/.test(integ.instance_url.replace(/\/$/, ""))
  ) {
    return `${integ.instance_url.replace(/\/$/, "")}/lightning/r/${encodeURIComponent(object ?? "Lead")}/${safeId}/view`;
  }
  return null;
}
// @relation(US-118-AC1, scope=range_end)

/** The CRM's reason in plain words: no stack traces, no JSON. */
export function plainReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const s = reason
    .replace(/\s+/g, " ")
    .replace(/\{.*\}/g, "")
    .trim();
  return s.slice(0, 300) || null;
}

// Request bodies, named so the public API (/v1) validates and documents the same schema
/** POST /api/events/:id/badge-setup/test */
export const BadgeTestBody = z.object({ payload: z.string().max(10_000) }).strict();
/** PUT /api/events/:id/badge-setup */
export const BadgeSetupBody = z
  .object({
    kind: z.enum(["vcard", "pretix", "id_only", "none"]),
    cameraDefault: z.enum(["badge", "card"]).optional(),
    /** the decoded test values shown on the "badge card" (values only) */
    sample: z.record(z.string().max(40), z.string().max(200)).optional(),
  })
  .strict();
/** PUT /api/events/:id/badge-setup/pretix */
export const PretixSetupBody = PretixConfig.omit({ provider: true, tokenRef: true })
  .extend({ token: z.string().max(512).trim().min(8).optional() })
  .strict();
/** POST /api/integrations/:id/mappings/:version/fix */
export const MappingFixBody = z
  .object({
    object: z.string().max(80),
    field: z.string().max(255),
    values: z.record(z.string().max(500), z.string().min(1).max(500)).optional(),
  })
  .strict();
