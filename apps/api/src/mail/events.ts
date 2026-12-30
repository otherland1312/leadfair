// @relation(US-343, scope=file)
// Bounce and complaint notifications (anti-abuse): a permanent bounce or a complaint puts
// the address on the tenant's suppression list; a complaint also withdraws the marketing consent.
//   POST /mail/events/ses/:secret      Amazon SES -> SNS HTTPS subscription (Notification envelope;
//                                      the message tags lc_tenant / lc_message name tenant and message)
//   POST /mail/events/generic/:secret  {events: [{type: "bounce"|"complaint", permanent?, tenant, message, ref}]}
// MAIL_EVENTS_SECRET authenticates the URL (an SNS signature check is still open).
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import type { App } from "../http/index.ts";
import { log } from "../obs/log.ts";
import { queueCrmConsent } from "./doi.ts";
import { parseUnsubscribe } from "./tokens.ts";
import { tenantHashKey } from "../repo.ts";
import { UUID } from "../http/index.ts";

export interface MailEvent {
  kind: "bounce_permanent" | "bounce_transient" | "complaint" | "delivery";
  tenantId: string;
  messageId: string;
  ref: string | null;
}
const REF = /^[A-Za-z0-9._:@<>+-]{1,200}$/;

const Generic = z.object({
  events: z
    .array(
      z.object({
        type: z.enum(["bounce", "complaint", "delivery"]),
        permanent: z.boolean().optional(),
        tenant: z.string(),
        message: z.string(),
        ref: z.string().max(200).optional(),
      }),
    )
    .max(100),
});

/**
 * SES via SNS. Event publishing of the configuration set (MAIL_SES_CONFIGURATION_SET, `eventType`) carries
 * the message tags; identity notifications (`notificationType`) carry no tags, then the X-LC-Ref header
 * (an authenticated reference) in `mail.headers` names tenant and message.
 */
export function parseSes(
  body: any,
  refOf: (ref: string) => { tenantId: string; messageId: string } | null = () => null,
): MailEvent[] | "subscription" | "invalid" {
  if (body?.Type === "SubscriptionConfirmation") return "subscription";
  let msg: any;
  try {
    msg = typeof body?.Message === "string" ? JSON.parse(body.Message) : body;
  } catch {
    return "invalid";
  }
  const t = msg?.notificationType ?? msg?.eventType;
  const tags = msg?.mail?.tags ?? {};
  let tenantId = tags.lc_tenant?.[0];
  let messageId = tags.lc_message?.[0];
  if (!tenantId || !messageId) {
    const h = (Array.isArray(msg?.mail?.headers) ? msg.mail.headers : []).find(
      (x: any) => String(x?.name).toLowerCase() === "x-lc-ref",
    );
    const r = h ? refOf(String(h.value)) : null;
    if (r) ({ tenantId, messageId } = r);
  }
  if (!tenantId || !messageId) return [];
  const kind =
    t === "Bounce"
      ? msg.bounce?.bounceType === "Permanent"
        ? "bounce_permanent"
        : "bounce_transient"
      : t === "Complaint"
        ? "complaint"
        : t === "Delivery"
          ? "delivery"
          : null;
  if (!kind) return [];
  const ref = msg.bounce?.feedbackId ?? msg.complaint?.feedbackId ?? msg.mail?.messageId ?? null;
  return [{ kind, tenantId, messageId, ref }];
}

export async function applyMailEvent(
  d: { db: Db; jobs: JobRunner },
  provider: string,
  e: MailEvent,
): Promise<"applied" | "unknown" | "duplicate"> {
  if (!UUID.test(e.tenantId) || !UUID.test(e.messageId)) return "unknown";
  const ref = e.ref && REF.test(e.ref) ? e.ref : `${e.messageId}:${e.kind}`;
  return d.db.command(
    { tenantId: e.tenantId, actor: { type: "system", id: `mail.events.${provider}` } },
    async (tx) => {
      const m = (
        await tx.q("select id, lead_id, recipient_hash from email_message where tenant_id = $1 and id = $2", [
          e.tenantId,
          e.messageId,
        ])
      ).rows[0];
      if (!m) return "unknown";
      const ins = await tx.q(
        "insert into mail_event (tenant_id, message_id, kind, provider, provider_ref) values ($1, $2, $3, $4, $5) on conflict do nothing returning id",
        [e.tenantId, m.id, e.kind, provider, ref],
      );
      if (!ins.rowCount) return "duplicate";
      if (e.kind === "bounce_permanent") {
        await tx.q(
          "insert into suppression (tenant_id, subject_hash, reason) values ($1, $2, 'bounced') on conflict do nothing",
          [e.tenantId, m.recipient_hash],
        );
        await tx.q(
          "update email_message set bounced_at = coalesce(bounced_at, now()) where tenant_id = $1 and id = $2",
          [e.tenantId, m.id],
        );
      }
      if (e.kind === "complaint") {
        await tx.q(
          "insert into suppression (tenant_id, subject_hash, reason) values ($1, $2, 'complained') on conflict do nothing",
          [e.tenantId, m.recipient_hash],
        );
        await tx.q(
          "update email_message set complained_at = coalesce(complained_at, now()) where tenant_id = $1 and id = $2",
          [e.tenantId, m.id],
        );
        const w = await tx.q(
          "update consent_record set withdrawn_at = now(), updated_at = now() where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email' and withdrawn_at is null",
          [e.tenantId, m.lead_id],
        );
        if (w.rowCount) {
          await tx.q(
            "insert into consent_history (tenant_id, lead_id, purpose, change, method) values ($1, $2, 'marketing_email', 'withdrawn', 'complaint')",
            [e.tenantId, m.lead_id],
          );
          await queueCrmConsent(tx, d.jobs, e.tenantId, m.lead_id, "withdrawn");
        }
      }
      await tx.audit(`mail.${e.kind}`, "lead", m.lead_id, { messageId: m.id, provider });
      return "applied";
    },
  );
}

export function registerMailEventRoutes(app: App, d: { db: Db; jobs: JobRunner; hashSecret?: string }) {
  const ok = (s: string) => {
    const want = process.env.MAIL_EVENTS_SECRET;
    if (!want || want.length < 24) return false;
    const a = Buffer.from(want);
    const b = Buffer.from(s);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  app.post("/mail/events/:provider/:secret", async (c) => {
    const provider = c.req.param("provider");
    if (!["ses", "generic"].includes(provider) || !ok(c.req.param("secret")))
      return c.json({ error: "not found" }, 404);
    const topic = process.env.MAIL_SES_TOPIC_ARN;
    let body: any;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return c.json({ error: "invalid body" }, 400);
    }
    let events: MailEvent[];
    if (provider === "ses") {
      if (topic && body?.TopicArn !== topic) return c.json({ error: "unknown topic" }, 403);
      const p = parseSes(body, (ref) =>
        d.hashSecret ? parseUnsubscribe(ref, (t) => tenantHashKey(d.hashSecret!, t)) : null,
      );
      if (p === "invalid") return c.json({ error: "invalid message" }, 400);
      if (p === "subscription") {
        // confirmed by the operator in the AWS console (no outbound call from this endpoint)
        log("warn", "SNS subscription confirmation received; confirm it in the AWS console", {
          topic: String(body?.TopicArn ?? "").slice(0, 200),
        });
        return c.json({ ok: true, subscription: "pending_manual_confirmation" });
      }
      events = p;
    } else {
      const g = Generic.safeParse(body);
      if (!g.success) return c.json({ error: "invalid body" }, 400);
      events = g.data.events.map((x) => ({
        kind: x.type === "bounce" ? (x.permanent === false ? "bounce_transient" : "bounce_permanent") : x.type,
        tenantId: x.tenant,
        messageId: x.message,
        ref: x.ref ?? null,
      }));
    }
    const results = [];
    for (const e of events) results.push(await applyMailEvent(d, provider, e));
    // an unmatched notification is logged (and visible as a count), never silently dropped
    const unmatched =
      (events.length === 0 && provider === "ses" ? 1 : 0) + results.filter((r) => r === "unknown").length;
    if (unmatched) log("warn", "mail notification without a matching message", { provider, unmatched });
    return c.json({ ok: true, results });
  });
}
