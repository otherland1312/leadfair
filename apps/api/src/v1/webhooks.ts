// @relation(REQ-F-081, scope=file)
// /v1 webhooks (SPEC-18): subscriptions, secret rotation, the delivery log and manual
// redelivery. The URL is checked with the egress rules when it is stored (https, public address,
// no credentials) and again on every delivery (DNS can change). Secrets are generated here, shown
// once, and sealed with the tenant data key. An event-scoped caller can only subscribe to (and see)
// subscriptions limited to its events.
// API keys see and manage only the subscriptions they created (owner/admin with MFA manage
// all), URL query strings are shown to the creator only, a subscription needs the data scope
// of its event types, endpoints answer a verification challenge before they get events,
// rotation keeps every secret inside its overlap.
import { randomBytes, randomUUID } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import type { Tx } from "@leadfair/db";
import * as api from "@leadfair/domain/api";
import { checkUrl, egressFetch, EgressRefused, resolvePublic } from "@leadfair/egress";
import { can } from "@leadfair/policy";
import type { Principal } from "../auth/principal.ts";
import { log } from "../obs/log.ts";
import { classifyError, SECRET_PURPOSE } from "../webhooks/deliver.ts";
import { newWebhookSecret, signatureHeader } from "../webhooks/signature.ts";
import { claimIdempotency, completeIdempotency, IdempotencyKey, requestHash } from "./idempotency.ts";
import { problem } from "./problem.ts";
import { defineOp, type AnyOp } from "./registry.ts";
import { decodeCursor, decodeSeqCursor, encodeCursor, encodeSeqCursor, type V1Deps } from "./shared.ts";

const WebhookParams = z.object({ webhookId: api.ApiId }).strict();
const DeliveryParams = z.object({ webhookId: api.ApiId, deliveryId: api.ApiId }).strict();
const ListQuery = z.object({ limit: api.Limit, cursor: api.Cursor.optional() }).strict();
export const MAX_SUBSCRIPTIONS = 50;
/** retired secrets that may sign at the same time */
const MAX_RETIRED_SECRETS = 3;
export const VERIFICATION_EVENT = "webhook.verification";

const SUB_COLS = `id, url, event_types, event_ids, description, ordering, status, disabled_reason, verified_at, verified_url, created_by, created_at, updated_at, version, created_at::text as ck,
  (select max(ws.expires_at) from webhook_secret ws where ws.tenant_id = webhook_subscription.tenant_id and ws.subscription_id = webhook_subscription.id and ws.expires_at > now()) as previous_secret_expires_at`;

/** query string and fragment (capability tokens of Zapier / Slack / n8n hooks) for the creator only */
export function maskUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return u.search || u.hash ? `${u.origin}${u.pathname}?[redacted]` : `${u.origin}${u.pathname}`;
  } catch {
    return "[redacted]";
  }
}

const toSub = (p: Principal, r: any): api.WebhookSubscription => ({
  id: r.id,
  url: r.created_by === p.ref ? r.url : maskUrl(r.url),
  eventTypes: r.event_types,
  eventIds: r.event_ids ?? null,
  description: r.description ?? null,
  ordering: r.ordering,
  status: r.status,
  disabledReason: r.status === "disabled" ? (r.disabled_reason ?? null) : null,
  verificationError: r.status === "unverified" ? (r.disabled_reason ?? null) : null,
  verifiedAt: iso(r.verified_at),
  createdBy: r.created_by,
  previousSecretExpiresAt: iso(r.previous_secret_expires_at),
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
  version: Number(r.version),
});

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const DELIVERY_COLS = `d.id, d.subscription_id, d.event_id, d.event_type, d.status, d.attempts, d.next_attempt_at, d.last_attempt_at, d.last_status_code, d.last_error, d.delivered_at, d.created_at, d.redelivery_of, d.seq`;
const toDelivery = (r: any): api.WebhookDelivery => ({
  id: r.id,
  webhookId: r.subscription_id,
  eventId: r.event_id,
  eventType: r.event_type,
  status: r.status,
  attempts: Number(r.attempts),
  nextAttemptAt: r.status === "succeeded" || r.status === "dead" ? null : iso(r.next_attempt_at),
  lastAttemptAt: iso(r.last_attempt_at),
  lastStatusCode: r.last_status_code ?? null,
  lastError: r.last_error ?? null,
  deliveredAt: iso(r.delivered_at),
  createdAt: new Date(r.created_at).toISOString(),
  redeliveryOf: r.redelivery_of ?? null,
});

/**
 * Who sees (and manages) a subscription: owner and admin all of them; an API key (or its OAuth
 * client) only the ones it created; event-scoped callers only ones limited to their events.
 */
function visibleSub(p: Principal, r: { event_ids: string[] | null; created_by: string }) {
  if (p.kind === "user" && (p.role === "owner" || p.role === "admin")) return true;
  if (r.created_by !== p.ref) return false;
  if (p.eventScopes === null) return true;
  return r.event_ids !== null && r.event_ids.every((e) => p.eventScopes!.includes(e));
}

/** lead.* events need lead.read, export.ready needs lead.export (checked again at every emit) */
function checkDataScopes(p: Principal, types: readonly string[]) {
  for (const t of types) {
    const need = t === "export.ready" ? "lead.export" : "lead.read";
    if (!can(p, need).allow)
      problem(403, "insufficient_scope", `subscribing to ${t} needs ${need}`, {
        headers: { "www-authenticate": `Bearer realm="leadfair", error="insufficient_scope", scope="${need}"` },
      });
  }
}

/** a revoked key's (or removed admin's) subscriptions stop: disabled, audited, open deliveries dead. */
export async function disableSubscriptionsOf(tx: Tx, createdBy: string, reason: string) {
  const t = tx.ctx.tenantId;
  const subs = (
    await tx.q(
      "update webhook_subscription set status = 'disabled', disabled_reason = $3, updated_at = now(), version = version + 1 where tenant_id = $1 and created_by = $2 and deleted_at is null and status <> 'disabled' returning id",
      [t, createdBy, reason],
    )
  ).rows;
  for (const s of subs) {
    await tx.q(
      "update webhook_delivery set status = 'dead', next_attempt_at = null, lease_token = null, lease_until = null, last_error = coalesce(last_error, 'endpoint_disabled') where tenant_id = $1 and subscription_id = $2 and status in ('pending', 'retrying')",
      [t, s.id],
    );
    await tx.audit("webhook.disabled", "webhook_subscription", s.id, { reason });
  }
  return subs.length;
}

export function webhookOps(d: V1Deps): AnyOp[] {
  const { db, keyring } = d;
  const ctx = (p: Principal, requestId: string) => ({ tenantId: p.tenantId, actor: p.actor, requestId });

  async function checkTarget(url: string) {
    try {
      const u = checkUrl(url, d.egress);
      await Promise.race([
        resolvePublic(u.hostname.replace(/^\[|\]$/g, ""), d.egress),
        new Promise((_, rej) => setTimeout(() => rej(new EgressRefused("host does not resolve in time")), 3000)),
      ]);
    } catch (e) {
      // one generic answer (the reason, e.g. what a name resolves to, stays in the server log)
      if (e instanceof EgressRefused) {
        log("info", "webhook URL refused", { reason: e.message });
        problem(
          422,
          "url_not_allowed",
          "the webhook URL is not allowed (https on port 443 or 8443, a public host name, no credentials)",
          { errors: [{ path: "body.url", message: "not allowed" }] },
        );
      }
      throw e;
    }
  }

  async function checkEventIds(tx: Tx, p: Principal, eventIds: string[] | null | undefined) {
    const tenantWide = p.role === "owner" || p.role === "admin" || p.eventScopes === null;
    if (!eventIds) {
      if (!tenantWide)
        problem(422, "event_scope_required", "this caller is limited to some events: set eventIds", {
          errors: [{ path: "body.eventIds", message: "required for event-scoped callers" }],
        });
      return;
    }
    const uniq = [...new Set(eventIds)];
    const n = (
      await tx.q("select count(*)::int as n from event where tenant_id = $1 and id = any($2) and deleted_at is null", [
        p.tenantId,
        uniq,
      ])
    ).rows[0].n;
    if (n !== uniq.length || (!tenantWide && !uniq.every((e) => p.eventScopes!.includes(e))))
      problem(422, "unknown_event", "eventIds names an unknown event", {
        errors: [{ path: "body.eventIds", message: "unknown event" }],
      });
  }

  // lock = FOR NO KEY UPDATE, not FOR UPDATE: webhook_emit (deferred, after the writer's audit row)
  // inserts deliveries whose foreign key takes KEY SHARE on the subscription; FOR UPDATE would conflict
  // with it while we wait for the audit head the writer holds, a deadlock (found by Schemathesis).
  async function subOf(tx: Tx, p: Principal, id: string, lock = false) {
    const r = (
      await tx.q(
        `select ${SUB_COLS} from webhook_subscription where tenant_id = $1 and id = $2 and deleted_at is null${lock ? " for no key update" : ""}`,
        [p.tenantId, id],
      )
    ).rows[0];
    if (!r || !visibleSub(p, r)) problem(404, "not_found", "no such webhook");
    return r;
  }

  // endpoint verification: a signed POST {type: "webhook.verification", data: {challenge}};
  // the endpoint must answer 2xx with the challenge (JSON {"challenge": ...} or the bare string).
  // Only a verified endpoint gets events, so nobody can point the platform at a third party.
  let vf: ReturnType<typeof egressFetch> | null = null;
  const verifyFetch: ReturnType<typeof egressFetch> = (u, i) =>
    (vf ??=
      d.verifyFetch ??
      egressFetch({ ...d.egress, timeoutMs: Math.min(d.egress.timeoutMs ?? 5_000, 5_000), maxBytes: 4096 }))(u, i);
  async function challenge(p: Principal, subId: string, url: string, secret: string): Promise<string | null> {
    const value = randomBytes(24).toString("base64url");
    const id = randomUUID();
    const ts = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      id,
      type: VERIFICATION_EVENT,
      timestamp: new Date(ts * 1000).toISOString(),
      tenantId: p.tenantId,
      data: { webhookId: subId, challenge: value },
    });
    try {
      const res = await verifyFetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "leadfair-webhooks/1",
          "webhook-id": id,
          "webhook-timestamp": String(ts),
          "webhook-signature": signatureHeader([secret], id, ts, body),
        },
        body,
      });
      if (res.status < 200 || res.status >= 300)
        return res.status >= 300 && res.status < 400 ? "redirect_not_followed" : `http_${res.status}`;
      const text = (await res.text()).trim();
      let echoed: unknown = text;
      try {
        echoed = (JSON.parse(text) as { challenge?: unknown })?.challenge;
      } catch {
        /* nothing to do */
      }
      return echoed === value || text === value ? null : "challenge_not_echoed";
    } catch (e) {
      return classifyError(e);
    }
  }
  /** Run the handshake for the subscription's current URL and store the outcome. */
  async function verify(p: Principal, requestId: string, subId: string, secret?: string) {
    const cur = await db.read(
      p.tenantId,
      async (q) =>
        (
          await q.query(
            "select url, secret, status from webhook_subscription where tenant_id = $1 and id = $2 and deleted_at is null",
            [p.tenantId, subId],
          )
        ).rows[0],
    );
    if (!cur || cur.status !== "unverified") return;
    const plain =
      secret ??
      (await db.read(p.tenantId, (q) =>
        keyring.open<string>(p.tenantId, SECRET_PURPOSE, subId, cur.secret, q as never),
      ));
    const error = await challenge(p, subId, cur.url, plain);
    await db.command(ctx(p, requestId), async (tx) => {
      const r = (
        await tx.q(
          "select url, status from webhook_subscription where tenant_id = $1 and id = $2 and deleted_at is null for no key update",
          [p.tenantId, subId],
        )
      ).rows[0];
      if (!r || r.url !== cur.url || r.status !== "unverified") return; // changed meanwhile
      if (error === null) {
        await tx.q(
          "update webhook_subscription set status = 'active', disabled_reason = null, verified_at = now(), verified_url = url, consecutive_dead = 0, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
          [p.tenantId, subId],
        );
        await tx.audit("webhook.verified", "webhook_subscription", subId, { host: new URL(cur.url).host });
      } else {
        await tx.q(
          "update webhook_subscription set disabled_reason = $3, updated_at = now() where tenant_id = $1 and id = $2",
          [p.tenantId, subId, `verification failed: ${error}`],
        );
      }
    });
  }

  const ifMatchOk = (c: Context, version: number) => {
    const h = c.req.header("if-match");
    if (!h) return;
    const tags = h.split(",").map((s) => s.trim());
    if (!tags.includes("*") && !tags.includes(`"v${version}"`))
      problem(412, "precondition_failed", "the webhook changed since this ETag was read", {
        headers: { etag: `"v${version}"` },
      });
  };

  return [
    defineOp({
      method: "get",
      path: "/v1/webhooks",
      operationId: "listWebhooks",
      summary: "List webhook subscriptions",
      tags: ["webhooks"],
      action: "webhook.read",
      query: ListQuery,
      responses: { 200: { description: "a page of subscriptions", schema: api.WebhookPage } },
      async handler({ p, query, json }) {
        const cur = query.cursor ? decodeCursor2(query.cursor) : null;
        const rows = await db.read(p.tenantId, (q) =>
          q.query(
            `select ${SUB_COLS} from webhook_subscription where tenant_id = $1 and deleted_at is null and ($2::timestamptz is null or (created_at, id) > ($2::timestamptz, $3::uuid)) order by created_at, id limit $4`,
            [p.tenantId, cur?.k ?? null, cur?.id ?? null, query.limit + 1],
          ),
        );
        const visible = rows.rows.filter((r) => visibleSub(p, r));
        const more = rows.rows.length > query.limit;
        const page = rows.rows.slice(0, query.limit);
        const last = page[page.length - 1];
        return json(200, api.WebhookPage, {
          data: page.filter((r) => visible.includes(r)).map((r) => toSub(p, r)),
          nextCursor: more && last ? encodeCursor2(last.ck, last.id) : null,
        });
      },
    }),

    defineOp({
      method: "post",
      path: "/v1/webhooks",
      operationId: "createWebhook",
      summary: "Create a webhook subscription",
      description:
        'Returns the signing secret (`whsec_...`) once. The URL must be https (port 443 or 8443) and resolve to a public address. The endpoint is verified first: it receives a signed `webhook.verification` event and must answer 2xx with `data.challenge` (as `{"challenge": "..."}` or the bare string); until then the status is `unverified` and no events are sent (retry with POST .../verify). Subscribing to `lead.*` needs `lead.read`, to `export.ready` needs `lead.export`. An optional `Idempotency-Key` makes retries safe (a replay does not show the secret again).',
      tags: ["webhooks"],
      action: "webhook.manage",
      body: api.WebhookCreate,
      headers: [
        {
          name: "Idempotency-Key",
          required: false,
          description: "makes a retried request return the same subscription",
          schema: IdempotencyKey,
        },
      ],
      responses: {
        201: {
          description: "the subscription and its secret",
          schema: api.WebhookCreated,
          headers: ["Location", "ETag", "Idempotent-Replayed"],
        },
        200: {
          description: "replay of an earlier create (no secret)",
          schema: api.WebhookSubscription,
          headers: ["Idempotent-Replayed"],
        },
        403: { description: "the caller lacks webhook.manage or the data scope of an event type" },
        409: { description: "a request with this Idempotency-Key is in progress" },
        422: { description: "URL not allowed, unknown event, too many subscriptions, or reused Idempotency-Key" },
      },
      links: {
        201: {
          getWebhook: { operationId: "getWebhook", parameters: { webhookId: "$response.body#/id" } },
          listDeliveries: { operationId: "listWebhookDeliveries", parameters: { webhookId: "$response.body#/id" } },
          verify: { operationId: "verifyWebhook", parameters: { webhookId: "$response.body#/id" } },
        },
      },
      async handler({ c, p, body, json, requestId }) {
        const rawKey = c.req.header("idempotency-key");
        const key =
          rawKey === undefined
            ? null
            : IdempotencyKey.safeParse(rawKey).success
              ? rawKey
              : problem(400, "validation_failed", "invalid Idempotency-Key header");
        const scope = key
          ? { principal: p.ref, operation: "createWebhook", key, requestHash: requestHash(body) }
          : null;
        checkDataScopes(p, body.eventTypes);
        // a replay answers from the record, without a new DNS check
        const prior = scope
          ? await db.read(
              p.tenantId,
              async (q) =>
                (
                  await q.query(
                    "select resource_id, request_hash from api_idempotency where tenant_id = $1 and principal = $2 and operation = $3 and idem_key = $4 and expires_at > now()",
                    [p.tenantId, scope.principal, scope.operation, scope.key],
                  )
                ).rows[0],
            )
          : null;
        if (!prior?.resource_id || prior.request_hash !== scope?.requestHash) await checkTarget(body.url);
        const secret = newWebhookSecret();
        const out = await db.command(ctx(p, requestId), async (tx) => {
          if (scope) {
            const claim = await claimIdempotency(tx, scope);
            if (claim.kind === "replay") return { id: claim.resourceId, replayed: true };
          }
          await checkEventIds(tx, p, body.eventIds);
          // one create at a time per workspace, so the limit holds under concurrency
          await tx.q("select pg_advisory_xact_lock(hashtextextended('webhook_subscription:' || $1, 0))", [p.tenantId]);
          const n = (
            await tx.q(
              "select count(*)::int as n from webhook_subscription where tenant_id = $1 and deleted_at is null",
              [p.tenantId],
            )
          ).rows[0].n;
          if (n >= MAX_SUBSCRIPTIONS)
            problem(422, "too_many_webhooks", `at most ${MAX_SUBSCRIPTIONS} subscriptions per workspace`);
          const id = (await tx.q("select gen_random_uuid() as id")).rows[0].id as string;
          const sealed = await keyring.seal(p.tenantId, SECRET_PURPOSE, id, secret, tx.client);
          await tx.q(
            "insert into webhook_subscription (tenant_id, id, url, event_types, event_ids, description, ordering, secret, created_by, status) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'unverified')",
            [
              p.tenantId,
              id,
              body.url,
              [...new Set(body.eventTypes)],
              body.eventIds ? [...new Set(body.eventIds)] : null,
              body.description ?? null,
              body.ordering,
              sealed,
              p.ref,
            ],
          );
          await tx.audit("webhook.created", "webhook_subscription", id, {
            host: new URL(body.url).host,
            eventTypes: body.eventTypes,
            eventIds: body.eventIds ?? null,
            ordering: body.ordering,
          });
          if (scope) await completeIdempotency(tx, scope, id, 201);
          return { id, replayed: false };
        });
        if (!out.replayed) await verify(p, requestId, out.id, secret);
        const row = await db.read(
          p.tenantId,
          async (q) =>
            (
              await q.query(`select ${SUB_COLS} from webhook_subscription where tenant_id = $1 and id = $2`, [
                p.tenantId,
                out.id,
              ])
            ).rows[0],
        );
        if (!row || !visibleSub(p, row)) problem(404, "not_found", "no such webhook");
        if (out.replayed)
          return json(200, api.WebhookSubscription, toSub(p, row), {
            "idempotent-replayed": "true",
            etag: `"v${row.version}"`,
          });
        return json(
          201,
          api.WebhookCreated,
          { ...toSub(p, row), secret },
          { location: `/v1/webhooks/${out.id}`, etag: `"v${row.version}"` },
        );
      },
    }),

    defineOp({
      method: "get",
      path: "/v1/webhooks/{webhookId}",
      operationId: "getWebhook",
      summary: "Get a webhook subscription",
      tags: ["webhooks"],
      action: "webhook.read",
      params: WebhookParams,
      responses: {
        200: { description: "the subscription", schema: api.WebhookSubscription, headers: ["ETag"] },
        404: { description: "no such webhook" },
      },
      async handler({ p, params, json, requestId }) {
        const r = await db.command(ctx(p, requestId), (tx) => subOf(tx, p, params.webhookId));
        return json(200, api.WebhookSubscription, toSub(p, r), { etag: `"v${r.version}"` });
      },
    }),

    defineOp({
      method: "patch",
      path: "/v1/webhooks/{webhookId}",
      operationId: "updateWebhook",
      summary: "Update a webhook subscription (URL, event types, scope, ordering, re-enable)",
      tags: ["webhooks"],
      action: "webhook.manage",
      params: WebhookParams,
      body: api.WebhookUpdate,
      headers: [
        {
          name: "If-Match",
          required: false,
          description: "ETag of the version you read",
          schema: z.string().min(1).max(200),
        },
      ],
      responses: {
        200: { description: "the subscription", schema: api.WebhookSubscription, headers: ["ETag"] },
        404: { description: "no such webhook" },
        412: { description: "changed since the ETag was read" },
        422: { description: "URL not allowed or unknown event" },
      },
      async handler({ c, p, params, body, json, requestId }) {
        if (body.url) await checkTarget(body.url);
        if (body.eventTypes) checkDataScopes(p, body.eventTypes);
        const r0 = await db.command(ctx(p, requestId), async (tx) => {
          const cur = await subOf(tx, p, params.webhookId, true);
          ifMatchOk(c, Number(cur.version));
          if (body.eventIds !== undefined) await checkEventIds(tx, p, body.eventIds);
          const newUrl = body.url !== undefined && body.url !== cur.url ? body.url : null;
          const target = newUrl ?? cur.url;
          // a new URL (or re-enabling one never verified) runs the handshake again
          const wantActive = body.status === "active" || (body.status === undefined && cur.status !== "disabled");
          const nextStatus =
            body.status === "disabled"
              ? "disabled"
              : wantActive && (newUrl || cur.verified_url !== target)
                ? "unverified"
                : wantActive
                  ? "active"
                  : cur.status;
          const sets: string[] = [];
          const vals: unknown[] = [p.tenantId, params.webhookId];
          const set = (col: string, v: unknown) => {
            vals.push(v);
            sets.push(`${col} = $${vals.length}`);
          };
          if (body.url !== undefined) set("url", body.url);
          if (body.eventTypes !== undefined) set("event_types", [...new Set(body.eventTypes)]);
          if (body.eventIds !== undefined) set("event_ids", body.eventIds ? [...new Set(body.eventIds)] : null);
          if (body.description !== undefined) set("description", body.description);
          if (body.ordering !== undefined) set("ordering", body.ordering);
          if (nextStatus !== cur.status || body.status !== undefined) {
            set("status", nextStatus);
            set(
              "disabled_reason",
              nextStatus === "disabled"
                ? body.status === "disabled"
                  ? "disabled through the API"
                  : cur.disabled_reason
                : null,
            );
            if (nextStatus !== "disabled") sets.push("consecutive_dead = 0");
          }
          if (!sets.length) return cur;
          const row = (
            await tx.q(
              `update webhook_subscription set ${sets.join(", ")}, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2 returning ${SUB_COLS}`,
              vals,
            )
          ).rows[0];
          if (body.status === "disabled") {
            await tx.q(
              "update webhook_delivery set status = 'dead', next_attempt_at = null, lease_token = null, lease_until = null, last_error = coalesce(last_error, 'endpoint_disabled') where tenant_id = $1 and subscription_id = $2 and status in ('pending', 'retrying')",
              [p.tenantId, params.webhookId],
            );
          }
          await tx.audit("webhook.updated", "webhook_subscription", params.webhookId, {
            fields: Object.keys(body).sort(),
            ...(body.url ? { host: new URL(body.url).host } : {}),
            ...(body.status ? { status: body.status } : {}),
          });
          return row;
        });
        if (r0.status === "unverified") await verify(p, requestId, params.webhookId);
        const r = await db.command(ctx(p, requestId), (tx) => subOf(tx, p, params.webhookId));
        return json(200, api.WebhookSubscription, toSub(p, r), { etag: `"v${r.version}"` });
      },
    }),

    defineOp({
      method: "delete",
      path: "/v1/webhooks/{webhookId}",
      operationId: "deleteWebhook",
      summary: "Delete a webhook subscription",
      description:
        "Open deliveries are dead-lettered. The subscription and its delivery log are no longer served (404); the rows stay for the record until the workspace's retention removes them.",
      tags: ["webhooks"],
      action: "webhook.manage",
      params: WebhookParams,
      responses: { 204: { description: "deleted" }, 404: { description: "no such webhook" } },
      async handler({ p, params, requestId }) {
        await db.command(ctx(p, requestId), async (tx) => {
          await subOf(tx, p, params.webhookId, true);
          await tx.q(
            "update webhook_subscription set deleted_at = now(), status = 'disabled', disabled_reason = 'deleted', secret = '\\x00'::bytea, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
            [p.tenantId, params.webhookId],
          );
          await tx.q("delete from webhook_secret where tenant_id = $1 and subscription_id = $2", [
            p.tenantId,
            params.webhookId,
          ]);
          await tx.q(
            "update webhook_delivery set status = 'dead', next_attempt_at = null, lease_token = null, lease_until = null, last_error = coalesce(last_error, 'endpoint_deleted') where tenant_id = $1 and subscription_id = $2 and status in ('pending', 'retrying')",
            [p.tenantId, params.webhookId],
          );
          await tx.audit("webhook.deleted", "webhook_subscription", params.webhookId, {});
        });
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      },
    }),

    defineOp({
      method: "post",
      path: "/v1/webhooks/{webhookId}/rotate-secret",
      operationId: "rotateWebhookSecret",
      summary: "Rotate the signing secret",
      description:
        "Returns the new secret once. The secret it replaces keeps signing (one more signature on every delivery) for `overlapSeconds` (default 24 h); so does every earlier one still inside its own overlap, so a repeated or retried rotation never drops the secret a receiver still uses (at most 3 at a time: 409). `overlapSeconds: 0` stops every old secret at once. With an `Idempotency-Key`, a retry answers 409 `already_rotated` instead of rotating again.",
      tags: ["webhooks"],
      action: "webhook.manage",
      params: WebhookParams,
      body: api.WebhookRotate,
      headers: [
        {
          name: "Idempotency-Key",
          required: false,
          description: "a retry of the same rotation answers 409 already_rotated (the new secret is shown only once)",
          schema: IdempotencyKey,
        },
      ],
      responses: {
        200: { description: "the new secret", schema: api.WebhookSecret },
        404: { description: "no such webhook" },
        409: { description: "already rotated with this Idempotency-Key, or too many secrets still in their overlap" },
      },
      async handler({ c, p, params, body, json, requestId }) {
        const rawKey = c.req.header("idempotency-key");
        const key =
          rawKey === undefined
            ? null
            : IdempotencyKey.safeParse(rawKey).success
              ? rawKey
              : problem(400, "validation_failed", "invalid Idempotency-Key header");
        const scope = key
          ? {
              principal: p.ref,
              operation: `rotateWebhookSecret:${params.webhookId}`,
              key,
              requestHash: requestHash(body),
            }
          : null;
        const secret = newWebhookSecret();
        const r = await db.command(ctx(p, requestId), async (tx) => {
          await subOf(tx, p, params.webhookId, true);
          if (scope) {
            const claim = await claimIdempotency(tx, scope);
            if (claim.kind === "replay")
              problem(
                409,
                "already_rotated",
                "this rotation was done; the new secret was shown once (rotate again without this key if it was lost)",
              );
          }
          const cur = (
            await tx.q("select secret from webhook_subscription where tenant_id = $1 and id = $2", [
              p.tenantId,
              params.webhookId,
            ])
          ).rows[0];
          if (body.overlapSeconds > 0) {
            const live = (
              await tx.q(
                "select count(*)::int as n from webhook_secret where tenant_id = $1 and subscription_id = $2 and expires_at > now()",
                [p.tenantId, params.webhookId],
              )
            ).rows[0].n;
            if (live >= MAX_RETIRED_SECRETS)
              problem(
                409,
                "too_many_rotations",
                `at most ${MAX_RETIRED_SECRETS} old secrets can sign at the same time; wait for an overlap to end, or rotate with overlapSeconds 0`,
              );
            await tx.q(
              "insert into webhook_secret (tenant_id, subscription_id, secret, expires_at) values ($1, $2, $3, now() + ($4::int * interval '1 second'))",
              [p.tenantId, params.webhookId, cur.secret, body.overlapSeconds],
            );
          } else {
            await tx.q("delete from webhook_secret where tenant_id = $1 and subscription_id = $2", [
              p.tenantId,
              params.webhookId,
            ]);
          }
          await tx.q(
            "delete from webhook_secret where tenant_id = $1 and subscription_id = $2 and expires_at <= now()",
            [p.tenantId, params.webhookId],
          );
          const sealed = await keyring.seal(p.tenantId, SECRET_PURPOSE, params.webhookId, secret, tx.client);
          await tx.q(
            "update webhook_subscription set secret = $3, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
            [p.tenantId, params.webhookId, sealed],
          );
          await tx.audit("webhook.secret_rotated", "webhook_subscription", params.webhookId, {
            overlapSeconds: body.overlapSeconds,
          });
          if (scope) await completeIdempotency(tx, scope, params.webhookId, 200);
          return (
            await tx.q(
              "select max(expires_at) as e from webhook_secret where tenant_id = $1 and subscription_id = $2 and expires_at > now()",
              [p.tenantId, params.webhookId],
            )
          ).rows[0];
        });
        return json(200, api.WebhookSecret, { webhookId: params.webhookId, secret, previousSecretExpiresAt: iso(r.e) });
      },
    }),

    defineOp({
      method: "post",
      path: "/v1/webhooks/{webhookId}/verify",
      operationId: "verifyWebhook",
      summary: "Run the endpoint verification again",
      description:
        "Sends the `webhook.verification` challenge to an `unverified` subscription's URL; on success the subscription becomes active. An active subscription is returned as it is.",
      tags: ["webhooks"],
      action: "webhook.manage",
      params: WebhookParams,
      responses: {
        200: {
          description: "the subscription (status active when the endpoint answered the challenge)",
          schema: api.WebhookSubscription,
          headers: ["ETag"],
        },
        404: { description: "no such webhook" },
        409: { description: "the subscription is disabled (PATCH status=active)" },
      },
      async handler({ p, params, json, requestId }) {
        const cur = await db.command(ctx(p, requestId), (tx) => subOf(tx, p, params.webhookId));
        if (cur.status === "disabled")
          problem(409, "webhook_disabled", "re-enable the subscription first (PATCH status=active)");
        if (cur.status === "unverified") await verify(p, requestId, params.webhookId);
        const r = await db.command(ctx(p, requestId), (tx) => subOf(tx, p, params.webhookId));
        return json(200, api.WebhookSubscription, toSub(p, r), { etag: `"v${r.version}"` });
      },
    }),

    defineOp({
      method: "get",
      path: "/v1/webhooks/{webhookId}/deliveries",
      operationId: "listWebhookDeliveries",
      summary: "Delivery log of a subscription (newest first); status=dead is the dead-letter list",
      tags: ["webhooks"],
      action: "webhook.read",
      params: WebhookParams,
      query: api.DeliveryListQuery,
      responses: {
        200: { description: "a page of deliveries", schema: api.WebhookDeliveryPage },
        404: { description: "no such webhook" },
      },
      links: {
        200: {
          getDelivery: {
            operationId: "getWebhookDelivery",
            parameters: { webhookId: "$request.path.webhookId", deliveryId: "$response.body#/data/0/id" },
          },
        },
      },
      async handler({ p, params, query, json, requestId }) {
        const seq = query.cursor ? decodeSeqCursor(query.cursor, "deliveries") : null;
        const rows = await db.command(ctx(p, requestId), async (tx) => {
          await subOf(tx, p, params.webhookId);
          return tx.q(
            `select ${DELIVERY_COLS} from webhook_delivery d where d.tenant_id = $1 and d.subscription_id = $2 and ($3::text is null or d.status = $3) and ($4::bigint is null or d.seq < $4) order by d.seq desc limit $5`,
            [p.tenantId, params.webhookId, query.status ?? null, seq === null ? null : String(seq), query.limit + 1],
          );
        });
        const more = rows.rows.length > query.limit;
        const page = rows.rows.slice(0, query.limit);
        const last = page[page.length - 1];
        return json(200, api.WebhookDeliveryPage, {
          data: page.map(toDelivery),
          nextCursor: more && last ? encodeSeqCursor("deliveries", last.seq) : null,
        });
      },
    }),

    defineOp({
      method: "get",
      path: "/v1/webhooks/{webhookId}/deliveries/{deliveryId}",
      operationId: "getWebhookDelivery",
      summary: "A delivery with its attempt log and payload",
      tags: ["webhooks"],
      action: "webhook.read",
      params: DeliveryParams,
      responses: {
        200: { description: "the delivery", schema: api.WebhookDeliveryDetail },
        404: { description: "no such delivery" },
      },
      links: {
        200: {
          redeliver: {
            operationId: "redeliverWebhook",
            parameters: { webhookId: "$request.path.webhookId", deliveryId: "$response.body#/id" },
          },
        },
      },
      async handler({ p, params, json, requestId }) {
        const out = await db.command(ctx(p, requestId), async (tx) => {
          await subOf(tx, p, params.webhookId);
          const r = (
            await tx.q(
              `select ${DELIVERY_COLS}, o.type, o.payload, o.created_at as occurred_at from webhook_delivery d join outbox_event o on o.tenant_id = d.tenant_id and o.id = d.outbox_id where d.tenant_id = $1 and d.subscription_id = $2 and d.id = $3`,
              [p.tenantId, params.webhookId, params.deliveryId],
            )
          ).rows[0];
          if (!r) problem(404, "not_found", "no such delivery");
          const attempts = (
            await tx.q(
              "select attempt, at, status_code, error, latency_ms from webhook_attempt where tenant_id = $1 and delivery_id = $2 order by id limit 100",
              [p.tenantId, params.deliveryId],
            )
          ).rows;
          return { r, attempts };
        });
        const { r, attempts } = out;
        return json(200, api.WebhookDeliveryDetail, {
          ...toDelivery(r),
          attemptLog: attempts.map((a) => ({
            attempt: a.attempt,
            at: new Date(a.at).toISOString(),
            statusCode: a.status_code ?? null,
            error: a.error ?? null,
            latencyMs: a.latency_ms,
          })),
          payload: {
            id: r.event_id,
            type: r.type,
            timestamp: new Date(r.occurred_at).toISOString(),
            tenantId: p.tenantId,
            data: r.payload,
          },
        });
      },
    }),

    defineOp({
      method: "post",
      path: "/v1/webhooks/{webhookId}/deliveries/{deliveryId}/redeliver",
      operationId: "redeliverWebhook",
      summary: "Send a delivery again (manual redelivery)",
      description:
        "Creates a new delivery of the same event (same `webhook-id`, so receivers that deduplicate ignore it unless they dropped the first). Allowed once the original succeeded or was dead-lettered.",
      tags: ["webhooks"],
      action: "webhook.manage",
      params: DeliveryParams,
      responses: {
        202: { description: "the new delivery", schema: api.WebhookDelivery, headers: ["Location"] },
        404: { description: "no such delivery" },
        409: { description: "the delivery is still in progress, or the subscription is disabled" },
      },
      async handler({ p, params, json, requestId }) {
        const row = await db.command(ctx(p, requestId), async (tx) => {
          const sub = await subOf(tx, p, params.webhookId);
          if (sub.status !== "active")
            problem(409, "webhook_disabled", "re-enable the subscription first (PATCH status=active)");
          const orig = (
            await tx.q(
              "select id, status, outbox_id, event_id, event_type from webhook_delivery where tenant_id = $1 and subscription_id = $2 and id = $3 for update",
              [p.tenantId, params.webhookId, params.deliveryId],
            )
          ).rows[0];
          if (!orig) problem(404, "not_found", "no such delivery");
          if (orig.status !== "succeeded" && orig.status !== "dead")
            problem(409, "delivery_in_progress", "the delivery is still being attempted");
          const open = (
            await tx.q(
              "select 1 from webhook_delivery where tenant_id = $1 and redelivery_of = $2 and status in ('pending', 'delivering', 'retrying')",
              [p.tenantId, orig.id],
            )
          ).rowCount;
          if (open) problem(409, "delivery_in_progress", "a redelivery of this delivery is already in progress");
          const r = (
            await tx.q(
              `insert into webhook_delivery (tenant_id, subscription_id, outbox_id, event_id, event_type, next_attempt_at, redelivery_of)
               values ($1, $2, $3, $4, $5, now(), $6) returning ${DELIVERY_COLS.replaceAll("d.", "")}`,
              [p.tenantId, params.webhookId, orig.outbox_id, orig.event_id, orig.event_type, orig.id],
            )
          ).rows[0];
          await d.deliverer.schedule(tx, r.id, params.webhookId, sub.ordering);
          await tx.audit("webhook.redelivered", "webhook_delivery", r.id, { of: orig.id, eventType: orig.event_type });
          return r;
        });
        return json(202, api.WebhookDelivery, toDelivery(row), {
          location: `/v1/webhooks/${params.webhookId}/deliveries/${row.id}`,
        });
      },
    }),
  ];
}

const decodeCursor2 = (c: string) => decodeCursor(c, "webhooks");
const encodeCursor2 = (k: string, id: string) => encodeCursor("webhooks", k, id);
