// Account recognition on the demo CRM (dev / tests, CRM_FALLBACK=fake): an account book per FakeCrm instance, kept
// beside it (the FakeCrm class in connector-sdk stays unchanged). Same semantics as the HubSpot / Salesforce
// connectors: findAccounts by exact domain or name token, listAccounts with an owner (or field = value), most recent
// activity first, getOwners by id; an outage of the fake CRM (`down`) fails these calls too.
import {
  ConnectorError,
  type AccountListQuery,
  type AccountQuery,
  type CrmAccount,
  type CrmOwner,
  type FakeCrm,
  type RemoteField,
  type RemoteValue,
} from "@leadfair/connector-sdk";
import { er } from "@leadfair/connector-sdk";

export interface FakeAccount {
  id: string;
  name: string;
  domain?: string | null;
  ownerId?: string | null;
  lastActivityAt?: string | null;
  city?: string | null;
  postcode?: string | null;
  fields?: Record<string, RemoteValue>;
}

interface Book {
  accounts: Map<string, FakeAccount>;
  owners: Map<string, CrmOwner>;
  /** tests: the account read scope is missing (403) */
  noScope: boolean;
}
const books = new WeakMap<FakeCrm, Book>();

export function fakeAccountBook(f: FakeCrm): Book {
  let b = books.get(f);
  if (!b) books.set(f, (b = { accounts: new Map(), owners: new Map(), noScope: false }));
  return b;
}

// the same significant token as the connectors (folded), most recent activity first
const token = (s: string) => er.companySearchTokens(s)[0]?.folded ?? "";
const toAccount = (a: FakeAccount, fields: readonly string[] = []): CrmAccount => ({
  id: a.id,
  object: "company",
  name: a.name,
  domain: a.domain ? a.domain.toLowerCase().replace(/^www\./, "") : null,
  ownerId: a.ownerId ?? null,
  lastActivityAt: a.lastActivityAt ?? null,
  city: a.city ?? null,
  postcode: a.postcode ?? null,
  fields: Object.fromEntries(fields.map((k) => [k, a.fields?.[k] ?? null])),
});

function guard(f: FakeCrm, b: Book) {
  if (f.down)
    throw new ConnectorError(
      f.down.status === 401 ? "demo CRM: token revoked" : "demo CRM: unavailable",
      f.down.status !== 401,
      f.down.status,
    );
  if (b.noScope) throw new ConnectorError("demo CRM: missing scope for accounts", false, 403);
}

/** The account-recognition methods of the demo CRM. */
export function fakeAccountSource(f: FakeCrm) {
  const b = fakeAccountBook(f);
  return {
    async findAccounts(q: AccountQuery): Promise<CrmAccount[]> {
      guard(f, b);
      const tk = q.name ? token(q.name) : "";
      const hits = [...b.accounts.values()].filter(
        (a) =>
          (q.domain && a.domain?.toLowerCase().replace(/^www\./, "") === q.domain) ||
          (tk && er.normCompany(a.name).split(" ").includes(tk)),
      );
      hits.sort((x, y) => (y.lastActivityAt ?? "").localeCompare(x.lastActivityAt ?? ""));
      return hits.slice(0, Math.min(q.limit ?? 10, 50)).map((a) => toAccount(a, q.fields));
    },
    async listAccounts(q: AccountListQuery): Promise<CrmAccount[]> {
      guard(f, b);
      const all = [...b.accounts.values()].filter((a) =>
        q.where ? String(a.fields?.[q.where.field] ?? "") === q.where.value : !!a.ownerId,
      );
      all.sort((x, y) => (y.lastActivityAt ?? "").localeCompare(x.lastActivityAt ?? ""));
      return all.slice(0, Math.min(q.limit, 1000)).map((a) => toAccount(a, q.fields));
    },
    async getOwners(ids: readonly string[]): Promise<CrmOwner[]> {
      guard(f, b);
      return ids.map((id) => b.owners.get(id)).filter((x): x is CrmOwner => !!x);
    },
    /** the demo CRM's account fields (the keys its accounts carry; values as picklist options) */
    async accountFields(): Promise<RemoteField[]> {
      guard(f, b);
      const vals = new Map<string, Set<string>>();
      for (const a of b.accounts.values())
        for (const [k, v] of Object.entries(a.fields ?? {}))
          if (v !== null) (vals.get(k) ?? vals.set(k, new Set()).get(k)!).add(String(v));
      return [...vals].map(([name, v]) => ({
        name,
        label: name === "type" ? "Company type" : name,
        type: "picklist",
        rawType: "enumeration/select",
        required: false,
        createable: true,
        updateable: true,
        picklist: [...v].sort().slice(0, 200),
      }));
    },
  };
}
