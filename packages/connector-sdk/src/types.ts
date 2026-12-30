// CrmConnector (ADR-012, SPEC-12): what every CRM adapter implements. The sync logic (mapping,
// entity resolution, complement-only, idempotency journal, batching) is written once in this
// package against this interface; adapters only speak their CRM's API.
import type { CrmKind, MatchFieldMap } from "@leadfair/domain";
import { ConnectorError } from "./errors.ts";

export type FieldType =
  | "string"
  | "textarea"
  | "email"
  | "phone"
  | "url"
  | "boolean"
  | "number"
  | "date"
  | "datetime"
  | "picklist"
  | "multipicklist"
  | "reference"
  | "id"
  | "other";

export interface RemoteField {
  name: string;
  label: string;
  type: FieldType;
  /** The CRM's own type name (Salesforce `type`, HubSpot `type/fieldType`) */
  rawType: string;
  /** must be set on create (not nillable, no default) */
  required: boolean;
  createable: boolean;
  updateable: boolean;
  length?: number;
  /** active picklist values */
  picklist?: string[];
  /** restricted picklist: other values are rejected by the CRM */
  restricted?: boolean;
  externalId?: boolean;
  unique?: boolean;
}

export interface RemoteObjectSchema {
  name: string;
  label: string;
  fields: RemoteField[];
}

export interface RemoteSchema {
  objects: RemoteObjectSchema[];
  fetchedAt: string;
}

export type RemoteValue = string | number | boolean | null;
export type RemotePayload = Record<string, RemoteValue>;

export interface RemoteRef {
  object: string;
  id: string;
}

export interface RemoteRecord extends RemoteRef {
  fields: Record<string, RemoteValue>;
}

/** What the entity resolver wants to find. Connectors translate it into their query language. */
export interface SearchQuery {
  externalId?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  /** organizations */
  name?: string;
  domain?: string;
  limit?: number;
}

export interface SearchSpec {
  /** remote fields to return */
  fields: readonly string[];
  /** remote field names of the canonical match keys for this object */
  matchFields: MatchFieldMap;
  externalIdField?: string;
}

export interface WriteOptions {
  // @relation(REQ-F-062, scope=range_start)
  /** Set this external id on create (field + value) */
  externalId?: { field: string; value: string };
  // @relation(REQ-F-062, scope=range_end)
  /** link the new/updated person to this organization (Salesforce AccountId, HubSpot association) */
  parent?: RemoteRef;
  /** a human decided "not a duplicate": bypass CRM duplicate rules where the CRM allows it */
  allowDuplicate?: boolean;
}

export interface ActivityInput {
  subject: string;
  /** plain text; connectors convert (HubSpot notes are HTML) */
  body: string;
  /** short unique marker, written into the activity so a retry can find it (idempotency) */
  marker: string;
  at: string;
  /** remote field holding our external id, when the CRM has one for activities */
  externalId?: { field: string; value: string };
}

// @relation(US-210a, scope=range_start)
/** One CRM note per note entry of a conversation, with author and time. */
export interface NoteInput {
  /** plain text (connectors render author + time + text) */
  body: string;
  author: string;
  /** ISO time of the entry */
  at: string;
  // @relation(REQ-F-062, scope=range_start)
  /** short unique marker so a retry finds the note again */
  marker: string;
  // @relation(REQ-F-062, scope=range_end)
  edited?: boolean;
}
// @relation(US-210a, scope=range_end)

/** One deal per person and intention. */
export interface DealInput {
  name: string;
  fields: RemotePayload;
  marker: string;
  at: string;
}

// @relation(US-206-AC2, scope=range_start)
/**
 * Where an activity / note lands. Usually the person (+ its organization). a
 * conversation without a person lands on the matching organization only (`person` absent). Deals always need a person.
 */
export interface ActivityTarget {
  person?: RemoteRef;
  organization?: RemoteRef;
}
// @relation(US-206-AC2, scope=range_end)

// @relation(US-206-AC2, scope=range_start)
/**
 * The organization lookup a CRM offers when the active mapping has no organization object (Salesforce
 * Lead mode still has Accounts). Same shape as a mapping object; parsed by the SDK.
 */
export interface AccountLookup {
  object: string;
  fields: { target: string; source: string; required?: boolean }[];
}
// @relation(US-206-AC2, scope=range_end)

/** Token bucket per integration (and named sub-buckets, e.g. HubSpot search). */
export interface RateLimitPolicy {
  buckets: Record<string, { capacity: number; refillPerSec: number }>;
  /** requests per rolling day, if the CRM has a daily quota */
  daily?: number;
  /** wait at most this long inline; longer waits reschedule the job */
  maxInlineWaitMs: number;
  notes?: string;
}

/** One create in a composite graph (Salesforce Composite API): later nodes may reference earlier ones. */
export interface GraphNode {
  ref: string;
  object: string;
  fields: RemotePayload;
  opts?: WriteOptions;
  /** reference to an earlier node used as parent (AccountId / association) */
  parentRef?: string;
}

export type BatchResult = { ok: true; ref: RemoteRef; created?: boolean } | { ok: false; error: ConnectorError };

export interface BatchOps {
  maxBatch: number;
  /** records per email (lower-cased) for many emails in one call */
  searchByEmail(object: string, emails: readonly string[], spec: SearchSpec): Promise<Map<string, RemoteRecord[]>>;
  createMany(object: string, items: readonly { fields: RemotePayload; opts?: WriteOptions }[]): Promise<BatchResult[]>;
  updateMany(
    object: string,
    items: readonly { id: string; fields: RemotePayload; opts?: Pick<WriteOptions, "parent"> }[],
  ): Promise<BatchResult[]>;
}

export interface CrmConnector {
  readonly kind: CrmKind;
  limits(): RateLimitPolicy;
  // @relation(REQ-F-002, REQ-F-004, scope=range_start)
  /** objects, fields, types, picklists, required (discovery, dry-run) */
  describe(objects: readonly string[]): Promise<RemoteSchema>;
  // @relation(REQ-F-002, REQ-F-004, scope=range_end)
  search(object: string, q: SearchQuery, spec: SearchSpec): Promise<RemoteRecord[]>;
  get(object: string, id: string, fields: readonly string[]): Promise<RemoteRecord | null>;
  create(object: string, fields: RemotePayload, opts?: WriteOptions): Promise<RemoteRef>;
  update(object: string, id: string, fields: RemotePayload, opts?: Pick<WriteOptions, "parent">): Promise<void>;
  /** Remote field that links a person to its organization (Salesforce Contact.AccountId); null = association API */
  parentField(object: string): string | null;
  createActivity(on: ActivityTarget, a: ActivityInput, object: string): Promise<RemoteRef>;
  findActivity(
    on: ActivityTarget,
    marker: string,
    object: string,
    externalId?: { field: string; value: string },
  ): Promise<RemoteRef | null>;
  /** delete/archive (connection test records only) */
  archive(object: string, id: string): Promise<void>;
  // @relation(REQ-F-102, scope=range_start)
  /**
   * SPEC-24: erase a person record leadfair created, for a data-subject erasure.
   * Absent: the erasure job uses `archive` (Salesforce REST DELETE). A missing record counts as done.
   */
  gdprDelete?(object: string, id: string): Promise<void>;
  // @relation(REQ-F-102, scope=range_end)
  /**
   * How long a record created now may stay invisible to `search` with this query (eventually
   * consistent search index, HubSpot). 0 / absent: the lookup is read-your-write consistent.
   */
  searchLagMs?(object: string, q: SearchQuery, spec: SearchSpec): number;
  /** The organization a person record is linked to, when the CRM keeps that outside the record (HubSpot association) */
  parentOf?(person: RemoteRef, organizationObject: string): Promise<RemoteRef | null>;
  /** optional: several dependent creates in one round trip, all or nothing */
  createGraph?(
    nodes: readonly GraphNode[],
    activity?: { object: string; input: ActivityInput; personRef: string; organizationRef?: string },
  ): Promise<Record<string, RemoteRef>>;
  batch?: BatchOps;
  // ---------- write model. All optional: the sync skips what a connector lacks. ----------
  /** rewrite the conversation activity (rating, answers or owner changed after the push) */
  updateActivity?(ref: RemoteRef, a: ActivityInput): Promise<void>;
  /** note entries: HubSpot Note engagements, Salesforce Notes */
  createNote?(on: ActivityTarget, n: NoteInput): Promise<RemoteRef>;
  findNote?(on: ActivityTarget, marker: string): Promise<RemoteRef | null>;
  updateNote?(ref: RemoteRef, n: NoteInput): Promise<void>;
  /** absent: the note is rewritten as "deleted by author" */
  deleteNote?(ref: RemoteRef): Promise<void>;
  createDeal?(on: ActivityTarget, d: DealInput, object: string): Promise<RemoteRef>;
  findDeal?(on: ActivityTarget, marker: string, object: string): Promise<RemoteRef | null>;
  /** The CRM user id of an owner, by e-mail (routing writes it as the record owner) */
  findOwner?(email: string): Promise<string | null>;
  // @relation(US-334, scope=range_start)
  /** deep link into the CRM UI */
  recordUrl?(ref: RemoteRef): string | null;
  // @relation(US-334, scope=range_end)
  // @relation(US-206-AC2, scope=range_start)
  /** The organization object to match a person-less conversation on when the mapping has none */
  accountLookup?(): AccountLookup | null;
  // @relation(US-206-AC2, scope=range_end)
  // @relation(US-210, US-229, scope=range_start)
  // ----------: account recognition. Read only; optional: no label without them. ----------
  /** candidate accounts (HubSpot companies, Salesforce Account) by exact domain and/or name token; the ER scorer decides */
  findAccounts?(q: AccountQuery): Promise<CrmAccount[]>;
  // @relation(US-210, US-229, scope=range_end)
  /** top accounts for the phone's offline cache: with an owner (or `where` field = value), most recent activity first */
  listAccounts?(q: AccountListQuery): Promise<CrmAccount[]>;
  /** account owners (CRM users) by id: display name + e-mail; unknown ids are left out */
  getOwners?(ids: readonly string[]): Promise<CrmOwner[]>;
  /** The account object's fields (label, type, picklist values) for the console's key-account field picker */
  accountFields?(): Promise<RemoteField[]>;
}

// @relation(US-210, scope=range_start)
/** An account (organization) record as account recognition needs it. */
export interface CrmAccount {
  id: string;
  /** The remote object (companies / Account) */
  object: string;
  name: string;
  /** organization domain (HubSpot `domain`, Salesforce `Website` reduced to its host), lower case, no www. */
  domain: string | null;
  /** CRM user id of the account owner */
  ownerId: string | null;
  /** last activity (HubSpot notes_last_updated / hs_lastmodifieddate, Salesforce LastActivityDate / LastModifiedDate), ISO */
  lastActivityAt: string | null;
  /** owner display name + e-mail when the CRM returns them inline (Salesforce Owner.Name / Owner.Email) */
  owner?: CrmOwner | null;
  /** The account's city and postcode (HubSpot city / zip, Salesforce BillingCity / BillingPostalCode): with an
   *  exact name they anchor a match when no domain is known */
  city?: string | null;
  postcode?: string | null;
  /** The extra remote fields asked for (key-account field rule), raw values */
  fields: Record<string, RemoteValue>;
}
// @relation(US-210, scope=range_end)

export interface CrmOwner {
  id: string;
  /** "Jonas Weber"; null when the CRM has no name */
  name: string | null;
  email: string | null;
}

export interface AccountQuery {
  /** exact organization domain (lower case) */
  domain?: string;
  /** company name; connectors search by its first significant token, the scorer decides */
  name?: string;
  /** default 10, max 50 */
  limit?: number;
  /** extra remote fields to return in `fields` */
  fields?: readonly string[];
}

export interface AccountListQuery {
  /** max accounts (the phone cache keeps at least 200); connectors page as needed, cap 1000 */
  limit: number;
  /** only accounts whose remote field equals this value (key-account rule "CRM field"); default: accounts with an owner */
  where?: { field: string; value: string };
  fields?: readonly string[];
}

/**
 * The CRM consent field update. The app wraps every resolved connector with it
 * (apps/api/src/crm.ts), using the active mapping's consent.* fields.
 */
export interface ConsentUpdate {
  marketingEmail: boolean;
  doiConfirmedAt: string | null;
  withdrawnAt: string | null;
  textVersion: string | null;
  language: string | null;
}

/** Source of the bearer token. Implementations refresh OAuth tokens centrally. */
export interface TokenProvider {
  get(): Promise<string>;
  /** called after a 401 with the token the CRM rejected; returns a fresh token or throws */
  refresh(rejected?: string): Promise<string>;
}

export class StaticToken implements TokenProvider {
  private readonly token: string;
  constructor(token: string) {
    this.token = token;
  }
  async get() {
    return this.token;
  }
  async refresh(): Promise<string> {
    throw new ConnectorError("token rejected and cannot be refreshed (private-app token)", false, 401, {
      code: "AUTH",
    });
  }
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** ISO time; absent when the CRM does not say (Salesforce) */
  expiresAt?: string;
  /** Salesforce instance URL */
  instanceUrl?: string;
  /** HubSpot portal id / Salesforce org id */
  accountId?: string;
  scopes?: string[];
}

export interface OAuthApp {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

// @relation(REQ-F-002, scope=range_start)
/** OAuth 2.0 authorization-code flow. PKCE where the CRM supports it. */
export interface OAuthFlow {
  readonly kind: CrmKind;
  authorizeUrl(o: { state: string; codeChallenge: string }): string;
  exchange(code: string, codeVerifier: string): Promise<TokenSet>;
  refresh(refreshToken: string): Promise<TokenSet>;
  revoke?(token: string): Promise<void>;
}
// @relation(REQ-F-002, scope=range_end)
