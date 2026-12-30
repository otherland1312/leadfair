// @relation(US-210, scope=file)
// Recognise an existing customer: the conversation's company is looked up in the connected CRM's
// accounts (HubSpot companies, Salesforce Account) by organisation domain and by normalised company name, and the
// candidates are scored with the existing ER scorer (connector-sdk er.ts scoreOrg). Below ACCOUNT_MATCH_THRESHOLD:
// no label. A free-mail domain (gmail, web.de, gmx …) is never used (orgDomain), so it never matches by domain alone.
// No CRM, a CRM without account read, missing scope or an outage: status "off" with the reason, never an error.
// The owner (CRM user) is resolved to display name + e-mail and cached per event for 24 h (account_owner).
import type { Db, Queryable } from "@leadfair/db";
import {
  ConnectorError,
  er,
  scoreOrg,
  type CrmAccount,
  type CrmConnector,
  type CrmOwner,
  type FakeCrm,
} from "@leadfair/connector-sdk";
import { ACCOUNT_MATCH_THRESHOLD, OWNER_CACHE_MS, type AccountOffReason } from "@leadfair/domain";
import type { CrmResolver } from "../crm/resolver.ts";
import { fakeAccountSource } from "./fake.ts";

export type AccountSource = Required<Pick<CrmConnector, "findAccounts" | "listAccounts" | "getOwners">> &
  Pick<CrmConnector, "accountFields"> & { key: string };

export type SourceResult = { ok: true; src: AccountSource } | { ok: false; reason: AccountOffReason };

/** The account reader of a workspace, or why recognition is off. */
export async function accountSource(crm: CrmResolver, tenantId: string): Promise<SourceResult> {
  let r;
  try {
    r = await crm.resolve(tenantId);
  } catch {
    return { ok: false, reason: "crm_down" };
  }
  if (!r || "blocked" in r) return { ok: false, reason: "crm_not_connected" };
  if (r.kind === "fake")
    return { ok: true, src: { key: r.key, ...fakeAccountSource(crm.forTenant(tenantId) as FakeCrm) } };
  const c = r.connector;
  if (!c.findAccounts || !c.listAccounts || !c.getOwners) return { ok: false, reason: "scope_missing" };
  return {
    ok: true,
    src: {
      key: r.key,
      findAccounts: c.findAccounts.bind(c),
      listAccounts: c.listAccounts.bind(c),
      getOwners: c.getOwners.bind(c),
      ...(c.accountFields ? { accountFields: c.accountFields.bind(c) } : {}),
    },
  };
}

/** CRM errors -> off reason: no permission is "scope_missing", everything else "crm_down". */
export function offReason(e: unknown): AccountOffReason {
  if (e instanceof ConnectorError && (e.status === 401 || e.status === 403)) return "scope_missing";
  return "crm_down";
}

export interface CompanyKeys {
  company?: string | null;
  email?: string | null;
  website?: string | null;
  /** with the exact name these anchor a match when no domain is known */
  city?: string | null;
  zip?: string | null;
}

export type MatchResult =
  | { status: "matched"; account: CrmAccount; score: number }
  /** the company name alone (no domain, no city / postcode): shown as a question, never alerted */
  | { status: "possible"; account: CrmAccount; score: number }
  | { status: "none"; reason: "no_company" | "no_candidate" | "below_threshold" | "ambiguous" }
  | { status: "off"; reason: AccountOffReason };

/** Scores closer than this are a tie (several same-named accounts): never an automatic pick. */
const TIE = 0.02;

/**
 * Best CRM account for a company, scored; free-mail domains never count:
 *   - "matched" needs an anchor: the organisation domain (e-mail or website) equals the account's, or the exact
 *     normalised name with the same city or postcode and no conflicting domain;
 *   - the name alone is at most "possible" (staff confirm it with one tap); the owner is neither shown nor alerted;
 *   - several accounts at the top (same name, no anchor to tell them apart) or several anchored ones: "none ambiguous".
 */
export async function matchAccount(
  src: AccountSource,
  k: CompanyKeys,
  extraFields: readonly string[] = [],
): Promise<MatchResult> {
  const domain = er.orgDomain({ website: k.website ?? undefined, email: k.email ?? undefined }) || "";
  const name = (k.company ?? "").trim();
  if (!domain && !er.normCompany(name)) return { status: "none", reason: "no_company" };
  let cands: CrmAccount[];
  try {
    cands = await src.findAccounts({
      ...(domain ? { domain } : {}),
      ...(name ? { name } : {}),
      limit: 20,
      ...(extraFields.length ? { fields: extraFields } : {}),
    });
  } catch (e) {
    return { status: "off", reason: offReason(e) };
  }
  if (!cands.length) return { status: "none", reason: "no_candidate" };
  const zip = er.normPostcode(k.zip);
  const scored = cands
    .map((a) => {
      const sc = scoreOrg(
        { name, domain, city: k.city ?? undefined },
        { name: a.name, domain: a.domain ?? "", city: a.city ?? undefined },
      );
      const sameName = !!name && er.normCompany(name) === er.normCompany(a.name);
      const byZip =
        sameName && !!zip && zip === er.normPostcode(a.postcode) && !(domain && a.domain && domain !== a.domain);
      return { account: a, score: sc.score, anchor: sc.anchor || byZip };
    })
    .filter((x) => x.score >= ACCOUNT_MATCH_THRESHOLD);
  if (!scored.length) return { status: "none", reason: "below_threshold" };
  const anchored = scored.filter((x) => x.anchor);
  const pick = (xs: typeof scored) => {
    const top = Math.max(...xs.map((x) => x.score));
    const best = xs.filter((x) => top - x.score <= TIE);
    return new Set(best.map((x) => x.account.id)).size === 1 ? best[0]! : null;
  };
  if (anchored.length) {
    const a = pick(anchored);
    return a ? { status: "matched", account: a.account, score: a.score } : { status: "none", reason: "ambiguous" };
  }
  const p = pick(scored);
  return p ? { status: "possible", account: p.account, score: p.score } : { status: "none", reason: "ambiguous" };
}

/** Owner display name + e-mail, from the 24 h per-event cache or the CRM (one small request on a weak hall network). */
export async function resolveOwners(
  db: Db,
  tenantId: string,
  eventId: string,
  src: AccountSource,
  ownerIds: readonly string[],
  inline: readonly CrmOwner[] = [],
): Promise<Map<string, CrmOwner>> {
  const ids = [...new Set(ownerIds.filter(Boolean))];
  const out = new Map<string, CrmOwner>();
  if (!ids.length) return out;
  const cached = await db.read(tenantId, (q) =>
    q.query(
      "select owner_ref, display_name, email from account_owner where tenant_id = $1 and event_id = $2 and crm_key = $3 and owner_ref = any($4) and fetched_at > now() - $5 * interval '1 millisecond'",
      [tenantId, eventId, src.key, ids, OWNER_CACHE_MS],
    ),
  );
  for (const r of cached.rows) out.set(r.owner_ref, { id: r.owner_ref, name: r.display_name, email: r.email });
  const fresh: CrmOwner[] = inline.filter((o) => ids.includes(o.id) && !out.has(o.id));
  const missing = ids.filter((id) => !out.has(id) && !fresh.some((o) => o.id === id));
  if (missing.length) {
    try {
      fresh.push(...(await src.getOwners(missing)));
    } catch {
      // the label then shows without an owner name; the next request tries again
    }
  }
  if (fresh.length) {
    await db.command({ tenantId, actor: { type: "system", id: "accounts" } }, async (tx) => {
      for (const o of fresh) {
        await tx.q(
          `insert into account_owner (tenant_id, event_id, crm_key, owner_ref, display_name, email) values ($1, $2, $3, $4, $5, $6)
           on conflict (tenant_id, event_id, crm_key, owner_ref) do update set display_name = excluded.display_name, email = excluded.email, fetched_at = now()`,
          [
            tenantId,
            eventId,
            src.key,
            o.id.slice(0, 100),
            o.name?.slice(0, 200) ?? null,
            o.email?.slice(0, 320) ?? null,
          ],
        );
      }
    });
    for (const o of fresh) out.set(o.id, o);
  }
  return out;
}

/** The leadfair member whose sign-in e-mail is the CRM owner's (case-insensitive), with an active membership. */
export async function memberByEmail(q: Queryable, tenantId: string, email: string | null): Promise<string | null> {
  if (!email) return null;
  const r = await q.query(
    `select m.user_id from membership m join app_user u on u.id = m.user_id
     where m.tenant_id = $1 and lower(u.email) = lower($2) and m.pending_since is null and (m.access_until is null or m.access_until > now()) limit 1`,
    [tenantId, email.trim()],
  );
  return (r.rows[0]?.user_id as string | undefined) ?? null;
}

/** "Jonas Weber" -> "J. Weber" is the phone's call; the API hands the display name, else the e-mail's local part. */
export const ownerLabel = (o: CrmOwner | undefined | null): string | null =>
  o?.name?.trim() || (o?.email ? o.email.split("@")[0]! : null);
