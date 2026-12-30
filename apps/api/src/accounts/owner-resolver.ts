// @relation(US-229, US-248-AC4, US-248-AC5, scope=file)
// Key-account owner for the Teams card: a CRM owner who is not a leadfair member has no
// recipient id on the signal; the Teams channel asks this resolver (its `KeyAccountOwnerResolver` seam,
// teams/delivery.ts, wired as `registerTeamsJobs({ …, ownerResolver: keyAccountOwnerResolver(db) })`).
// Name and e-mail come from the 24 h owner cache only (privacy). Teams address: an owner who is a member
// of this workspace (lead_account.owner_user_id) gets their effective Teams address (own or admin-set,
// else the sign-in e-mail; none when switched off); an outside owner gets their CRM e-mail (the default).
import type { Db } from "@leadfair/db";
import { OWNER_CACHE_MS, type Signal } from "@leadfair/domain";
import { TEAMS_ADDRESS_SQL } from "../teams/address.ts";

export function keyAccountOwnerResolver(db: Db) {
  return async (
    tenantId: string,
    s: Pick<Signal, "id" | "sourceId" | "eventId" | "leadId">,
  ): Promise<{ name: string; teamsAddress: string | null } | null> => {
    if (!s.leadId) return null;
    const r = (
      await db.read(tenantId, (q) =>
        q.query(
          `select o.display_name, o.email, m.user_id as member, ${TEAMS_ADDRESS_SQL} as teams_address
           from lead_account la join account_owner o on o.tenant_id = la.tenant_id and o.event_id = la.event_id and o.crm_key = la.crm_key and o.owner_ref = la.owner_ref
             left join membership m on m.tenant_id = la.tenant_id and m.user_id = la.owner_user_id
             left join app_user u on u.id = m.user_id
           where la.tenant_id = $1 and la.lead_id = $2 and la.status = 'matched' and o.fetched_at > now() - $3 * interval '1 millisecond'`,
          [tenantId, s.leadId, OWNER_CACHE_MS],
        ),
      )
    ).rows[0];
    if (!r || (!r.display_name && !r.email)) return null;
    const teamsAddress = r.member ? ((r.teams_address as string | null) ?? null) : ((r.email as string | null) ?? null);
    return { name: (r.display_name as string | null) ?? String(r.email).split("@")[0]!, teamsAddress };
  };
}
