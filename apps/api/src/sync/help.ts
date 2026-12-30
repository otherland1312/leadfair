// @relation(US-247, scope=file)
// "Need help at the booth": the sync upload's help requests and answers (sync contract 1.6 §4).
//   help_request: one tap + optional topic, to chosen colleagues (the event team only; others dropped) or everyone
//                 on duty (targets null); asked from a conversation or the Team tab; expires 15 min after the server
//                 took it (a request queued offline expires 15 min after it reached the server, never earlier than
//                 the phone could show it). Audited.
//   help_answer:  "On my way": the first answer wins (closes the request for the others); a later one is refused
//                 as `closed` with who is on the way; an expired request is `closed` too. Audited.
// The requester and the answerer must hold team.read in the event (the event team); device keys cannot.
import type { Tx } from "@leadfair/db";
import { can } from "@leadfair/policy";
import type { Applied, Mutation, Refusal, SimpleEntityStore } from "@leadfair/sync-core";
import type { Principal } from "../auth/principal.ts";
import { UUID } from "../http/index.ts";

export const HELP_TTL_MS = 15 * 60_000;

const ok = (m: Mutation): Applied => ({
  mutation_id: m.mutation_id,
  id: m.id,
  version: 1,
  created: true,
  conflicts: 0,
  dropped: [],
  replayed: false,
});

async function whoAmI(tx: Tx, p: Principal): Promise<{ userId: string | null; label: string }> {
  const userId = /^user:[0-9a-f-]{36}$/.test(p.ref) ? p.ref.slice(5) : null;
  const u = userId
    ? (await tx.q("select coalesce(display_name, email) as l from app_user where id = $1", [userId])).rows[0]
    : null;
  return { userId, label: String(u?.l ?? p.label ?? p.ref).slice(0, 200) };
}

export function helpStores(
  tx: Tx,
  p: Principal,
  deviceId: string,
): { help_request: SimpleEntityStore; help_answer: SimpleEntityStore } {
  const t = tx.ctx.tenantId;
  const get = (m: Mutation, path: string) => m.patches.find((x) => x.path === path)?.value;
  return {
    help_request: {
      async apply(m): Promise<Applied | Refusal> {
        const known = new Set(["eventId", "leadId", "topic", "targets"]);
        if (m.patches.some((x) => !known.has(x.path)))
          return { code: "invalid", reason: "unknown help request path", retryable: false };
        const eventId = get(m, "eventId");
        const leadId = get(m, "leadId") ?? null;
        const topicRaw = get(m, "topic") ?? null;
        const targetsRaw = get(m, "targets") ?? null;
        if (typeof eventId !== "string" || !UUID.test(eventId))
          return { code: "invalid", reason: "eventId must be an event id", retryable: false };
        if (leadId !== null && (typeof leadId !== "string" || !UUID.test(leadId)))
          return { code: "invalid", reason: "leadId must be a uuid", retryable: false };
        if (topicRaw !== null && (typeof topicRaw !== "string" || topicRaw.length > 200))
          return { code: "invalid", reason: "topic: text up to 200 characters", retryable: false };
        if (
          targetsRaw !== null &&
          (!Array.isArray(targetsRaw) ||
            targetsRaw.length > 50 ||
            targetsRaw.some((x) => typeof x !== "string" || !UUID.test(x)))
        )
          return { code: "invalid", reason: "targets: up to 50 user ids", retryable: false };
        if (!can(p, "team.read", { eventId }).allow)
          return { code: "forbidden", reason: "only the event team asks for help", retryable: false };
        const ev = (
          await tx.q("select id from event where tenant_id = $1 and id = $2 and deleted_at is null", [t, eventId])
        ).rows[0];
        if (!ev)
          return { code: "unknown_event", reason: "the event does not exist in this workspace", retryable: false };
        const lead = leadId
          ? (
              await tx.q(
                "select id from lead where tenant_id = $1 and id = $2 and event_id = $3 and erased_at is null",
                [t, leadId, eventId],
              )
            ).rows[0]
          : null;
        const me = await whoAmI(tx, p);
        // targets: event team members only (the same team as the strip and the mentions), never the requester
        let targets: string[] | null = null;
        if (targetsRaw && (targetsRaw as string[]).length) {
          const r = await tx.q(
            `select m.user_id from membership m where m.tenant_id = $1 and m.user_id = any($2::uuid[]) and m.role in ('booth_staff', 'expert', 'event_manager')
               and (m.event_scopes is null or $3::uuid = any(m.event_scopes)) and m.pending_since is null and (m.access_until is null or m.access_until > now())`,
            [t, targetsRaw, eventId],
          );
          targets = r.rows.map((x) => x.user_id as string).filter((x) => x !== me.userId);
          if (!targets.length)
            return {
              code: "forbidden",
              reason: "none of the chosen colleagues is on this event's team",
              retryable: false,
            };
        }
        const topic = typeof topicRaw === "string" && topicRaw.trim() ? topicRaw.trim() : null;
        const r = await tx.q(
          `insert into help_request (tenant_id, id, event_id, lead_id, requester_principal, requester_user_id, requester_label, topic, targets, expires_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + $10 * interval '1 millisecond') on conflict (tenant_id, id) do nothing`,
          [t, m.id, eventId, lead ? leadId : null, p.ref, me.userId, me.label, topic, targets, HELP_TTL_MS],
        );
        if (r.rowCount)
          await tx.audit("help.requested", "help_request", m.id, {
            eventId,
            leadId: lead ? leadId : null,
            targets: targets?.length ?? "all",
            topic: !!topic,
            device: deviceId,
          });
        return ok(m);
      },
    },
    help_answer: {
      async apply(m): Promise<Applied | Refusal> {
        if (get(m, "onMyWay") !== true || m.patches.length !== 1)
          return { code: "invalid", reason: "an answer is onMyWay: true", retryable: false };
        const h = (
          await tx.q(
            "select event_id, requester_principal, targets, answered_by_label, answered_at, expires_at <= now() as expired from help_request where tenant_id = $1 and id = $2 for update",
            [t, m.id],
          )
        ).rows[0];
        if (!h) return { code: "unknown_lead", reason: "this workspace has no such help request", retryable: false };
        if (!can(p, "team.read", { eventId: h.event_id }).allow)
          return { code: "forbidden", reason: "only the event team answers", retryable: false };
        if (h.requester_principal === p.ref)
          return { code: "invalid", reason: "the requester cannot answer their own request", retryable: false };
        if (h.answered_at)
          return { code: "closed", reason: `${h.answered_by_label} is already on the way`, retryable: false };
        if (h.expired) return { code: "closed", reason: "the request expired (15 minutes)", retryable: false };
        const me = await whoAmI(tx, p);
        await tx.q(
          "update help_request set answered_by_user_id = $3, answered_by_label = $4, answered_at = now() where tenant_id = $1 and id = $2",
          [t, m.id, me.userId, me.label],
        );
        await tx.audit("help.answered", "help_request", m.id, { by: me.userId ?? p.ref, device: deviceId });
        return ok(m);
      },
    },
  };
}
