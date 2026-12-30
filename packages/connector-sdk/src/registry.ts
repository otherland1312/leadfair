// Connector registry: each CRM package exports one `ConnectorDefinition`; the server registers the
// definitions it ships with at start-up and looks connectors up by kind. Nothing outside the
// connector package needs CRM-specific branches (templates, limits, OAuth, login hosts, deep links).
import type { MappingDocInput } from "@leadfair/domain";
import type { Fetch } from "./http.ts";
import type { Clock, RateLimiter } from "./ratelimit.ts";
import type { CrmConnector, OAuthApp, OAuthFlow, RateLimitPolicy, RemoteRef, TokenProvider } from "./types.ts";

/** A field of a mapping template (one entry of `objects[].fields`). */
export type MappingFieldInput = NonNullable<MappingDocInput["objects"][number]["fields"]>[number];

/**
 * Operator settings for one CRM kind (from the server configuration, not from the tenant).
 * All optional: a connector falls back to the public CRM endpoints.
 */
export interface ConnectorSettings {
  /** REST API base (tests and simulators point it at a local server) */
  apiBase?: string;
  /** web UI base for deep links and the OAuth consent page */
  appBase?: string;
  /** API version where the CRM versions its URLs (Salesforce "v62.0") */
  apiVersion?: string;
  /** default login host when the tenant gives none (Salesforce) */
  loginUrl?: string;
  /** how long a fresh record may be missing from search results */
  searchLagMs?: number;
}

/** What the server passes when it builds a connector for one integration. */
export interface ConnectorContext {
  tokens: TokenProvider;
  /** CRM account the token belongs to (HubSpot portal id, Salesforce org id) */
  accountId?: string | null;
  /** instance base URL, read per call (Salesforce: from the latest token set or the stored integration) */
  instanceUrl?: () => Promise<string>;
  settings?: ConnectorSettings;
  fetch?: Fetch;
  limiter?: RateLimiter;
  clock?: Clock;
}

/** Options for the OAuth flow of one connect or refresh. */
export interface OAuthContext {
  settings?: ConnectorSettings;
  /** tenant-chosen login host, already checked with `loginUrl.check` */
  loginUrl?: string;
  fetch?: Fetch;
  clock?: Clock;
}

export interface ConnectorDefinition {
  /** short identifier stored on the integration (lowercase letters, digits, "-", "_") */
  readonly kind: string;
  /** name shown in the console and in default integration names */
  readonly displayName: string;
  // @relation(REQ-F-003, scope=range_start)
  /** default mapping templates by mode */
  readonly templates: Readonly<Record<string, MappingDocInput>>;
  // @relation(REQ-F-003, scope=range_end)
  readonly defaultMode: string;
  /** default rate-limit policy; the operator can override it per kind */
  readonly limits: RateLimitPolicy;
  /** optional person fields (rating, contact type, intention) added when the CRM schema has them */
  conversationFields?(mode: string): readonly MappingFieldInput[];
  create(ctx: ConnectorContext): CrmConnector;
  /** absent: the CRM supports only token (private app) connections */
  oauth?(app: OAuthApp, ctx: OAuthContext): OAuthFlow;
  /** private-app tokens (HubSpot) are accepted as an auth kind */
  readonly privateAppTokens?: boolean;
  /** tenants may choose a login host (Salesforce sandboxes and My Domains) */
  readonly loginUrl?: {
    readonly default: string;
    /** human-readable list of the allowed hosts, for error messages */
    readonly allowed: string;
    /** returns the normalised origin, or throws a ConnectorError with code BAD_HOST */
    check(url: string): string;
  };
  /** one-time setup after a connect, e.g. create custom properties; errors are not fatal */
  prepare?(connector: CrmConnector): Promise<unknown>;
  /** deep link into the CRM UI; falls back to `connector.recordUrl` when absent */
  recordUrl?(ref: RemoteRef, instanceUrl?: string | null): string | null;
}

/** Holds the connector definitions of one server. Tests create their own instance. */
export class ConnectorRegistry {
  private readonly defs = new Map<string, ConnectorDefinition>();

  register(def: ConnectorDefinition): ConnectorDefinition {
    if (this.defs.has(def.kind)) throw new Error(`connector "${def.kind}" is already registered`);
    if (!def.templates[def.defaultMode])
      throw new Error(`connector "${def.kind}": default mode "${def.defaultMode}" has no template`);
    this.defs.set(def.kind, def);
    return def;
  }

  get(kind: string): ConnectorDefinition | undefined {
    return this.defs.get(kind);
  }

  /** like `get`, but throws for an unknown kind */
  require(kind: string): ConnectorDefinition {
    const d = this.defs.get(kind);
    if (!d) throw new Error(`no connector registered for "${kind}"`);
    return d;
  }

  has(kind: string): boolean {
    return this.defs.has(kind);
  }

  list(): ConnectorDefinition[] {
    return [...this.defs.values()];
  }

  kinds(): string[] {
    return [...this.defs.keys()];
  }
}

/** The process-wide registry the server uses. */
export const connectorRegistry = new ConnectorRegistry();

/** Register a connector in the process-wide registry. Throws when the kind is taken. */
export function registerConnector(def: ConnectorDefinition): ConnectorDefinition {
  return connectorRegistry.register(def);
}

export function getConnector(kind: string): ConnectorDefinition | undefined {
  return connectorRegistry.get(kind);
}

export function listConnectors(): ConnectorDefinition[] {
  return connectorRegistry.list();
}
