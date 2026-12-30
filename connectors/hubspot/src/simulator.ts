// HubSpot API simulator (CRM v3 objects/properties/search/batch, v4 associations, OAuth v1) for the
// contract fixtures, chaos and latency tests. Response shapes follow the public API reference.
// Documented behaviour modelled: e-mail conflicts answer 409 "Contact already exists. Existing ID: n";
// search is eventually consistent (indexLagMs, default 1 s) and search responses carry no rate-limit
// headers; the portal id comes from /account-info/v3/details. Unverified assumption: a unique custom-property
// conflict is answered here as a 400 validation error WITHOUT the holder's id (the harder case; reports
// differ), so the connector must find the holder itself.
import { EMAIL_RE, ieq, SimulatorBase, type SimRequest, type SimResponse } from "@leadfair/connector-sdk/simulator";

interface Prop {
  name: string;
  label: string;
  type: string;
  fieldType: string;
  options?: { label: string; value: string; hidden: boolean }[];
  readOnly?: boolean;
  hasUniqueValue?: boolean;
  calculated?: boolean;
}
interface Obj {
  id: string;
  properties: Record<string, string>;
  createdAt: number;
  archived?: boolean;
}

const opt = (...v: string[]) => v.map((value) => ({ label: value, value, hidden: false }));
const p = (name: string, type = "string", fieldType = "text", extra: Partial<Prop> = {}): Prop => ({
  name,
  label: name,
  type,
  fieldType,
  ...extra,
});

const STANDARD: Record<string, Prop[]> = {
  contacts: [
    p("firstname"),
    p("lastname"),
    p("email"),
    p("company"),
    p("jobtitle"),
    p("phone", "string", "phonenumber"),
    p("mobilephone", "string", "phonenumber"),
    p("website"),
    p("address"),
    p("city"),
    p("zip"),
    p("country"),
    p("state"),
    p("lifecyclestage", "enumeration", "radio", {
      options: opt(
        "subscriber",
        "lead",
        "marketingqualifiedlead",
        "salesqualifiedlead",
        "opportunity",
        "customer",
        "evangelist",
        "other",
      ),
    }),
    p("hs_lead_status", "enumeration", "select", {
      options: opt(
        "NEW",
        "OPEN",
        "IN_PROGRESS",
        "OPEN_DEAL",
        "UNQUALIFIED",
        "ATTEMPTED_TO_CONTACT",
        "CONNECTED",
        "BAD_TIMING",
      ),
    }),
    p("hs_object_id", "number", "number", { readOnly: true }),
    p("createdate", "datetime", "date", { readOnly: true }),
    p("lastmodifieddate", "datetime", "date", { readOnly: true }),
    // custom properties of the simulated test portal
    p("budget_eur", "number", "number"),
    p("booth_interest", "enumeration", "checkbox", { options: opt("Drives", "Sensors", "Software") }),
    p("hubspot_owner_id", "enumeration", "select"),
  ],
  companies: [
    p("name"),
    p("domain"),
    p("website"),
    p("city"),
    p("country"),
    p("phone", "string", "phonenumber"),
    p("industry", "enumeration", "select", {
      options: opt("MACHINERY", "AUTOMOTIVE", "COMPUTER_SOFTWARE", "LOGISTICS_AND_SUPPLY_CHAIN"),
    }),
    p("numberofemployees", "number", "number"),
    p("annualrevenue", "number", "number"),
    p("hubspot_owner_id", "enumeration", "select"),
    p("hs_object_id", "number", "number", { readOnly: true }),
    p("createdate", "datetime", "date", { readOnly: true }),
    // @relation(US-210, scope=range_start)
    // Last activity (calculated by HubSpot; writable here so tests can seed it) and last change
    p("notes_last_updated", "datetime", "date"),
    // @relation(US-210, scope=range_end)
    p("hs_lastmodifieddate", "datetime", "date", { readOnly: true }),
    p("type", "enumeration", "select", {
      options: opt("PROSPECT", "PARTNER", "RESELLER", "VENDOR", "OTHER", "KEY_ACCOUNT"),
    }),
  ],
  notes: [
    p("hs_timestamp", "datetime", "date"),
    p("hs_note_body", "string", "html"),
    p("hubspot_owner_id", "enumeration", "select"),
    p("hs_object_id", "number", "number", { readOnly: true }),
  ],
  deals: [
    p("dealname"),
    p("pipeline", "enumeration", "select", { options: opt("default") }),
    p("dealstage", "enumeration", "radio", {
      options: opt("appointmentscheduled", "qualifiedtobuy", "closedwon", "closedlost"),
    }),
    p("amount", "number", "number"),
    p("closedate", "datetime", "date"),
    p("hubspot_owner_id", "enumeration", "select"),
    p("hs_object_id", "number", "number", { readOnly: true }),
  ],
};
const NOTE_TYPES: Record<number, string> = { 202: "contacts", 190: "companies" };
const DEAL_TYPES: Record<number, string> = { 3: "contacts", 341: "companies" };
const assocTarget = (type: string, typeId: number) =>
  type === "notes" ? NOTE_TYPES[typeId] : type === "deals" ? DEAL_TYPES[typeId] : "companies";

export class HubSpotSimulator extends SimulatorBase {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly hubId = 4242;
  /** records created less than this many ms ago are not yet in the search index */
  indexLagMs = 1_000;
  /** schema-write scope granted (ensureSchema may create properties) */
  schemaWrite = true;
  /** requests per 10 s window (0 = unlimited) */
  tenSecondLimit = 0;
  readonly props: Record<string, Prop[]> = structuredClone(STANDARD);
  readonly objects: Record<string, Map<string, Obj>> = {
    contacts: new Map(),
    companies: new Map(),
    notes: new Map(),
    deals: new Map(),
  };
  /** scopes granted to this app; owners and deals endpoints are refused without theirs */
  grantedScopes = new Set([
    "oauth",
    "crm.objects.contacts.read",
    "crm.objects.contacts.write",
    "crm.objects.companies.read",
    "crm.objects.companies.write",
    "crm.schemas.contacts.read",
    "crm.schemas.companies.read",
    "crm.schemas.contacts.write",
    "crm.schemas.companies.write",
    "crm.objects.owners.read",
    "crm.objects.deals.read",
    "crm.objects.deals.write",
  ]);
  /** CRM users (GET /crm/v3/owners) */
  readonly owners: { id: string; email: string; firstName?: string; lastName?: string }[] = [];
  /** ids removed through the GDPR delete endpoint */
  readonly gdprDeleted: string[] = [];
  /** "<type>:<id>" -> set of "<type>:<id>" */
  readonly assoc = new Map<string, Set<string>>();
  private window: number[] = [];
  private nextId = 1000;
  private codes = new Set<string>(["sim-auth-code"]);

  private static instances = 0;
  private readonly tag = `p${++HubSpotSimulator.instances}`;
  constructor(o: { clientId?: string; clientSecret?: string; externalIdProperty?: boolean } = {}) {
    super();
    this.clientId = o.clientId ?? "sim-client";
    this.clientSecret = o.clientSecret ?? "sim-secret";
    if (o.externalIdProperty)
      for (const t of ["contacts", "companies"])
        this.props[t]!.push(p("leadfair_id", "string", "text", { hasUniqueValue: true }));
  }

  protected ownsCode(code: string) {
    return this.codes.has(code);
  }
  issueCode() {
    const c = `sim-code-${this.tag}-${++this.seq}`;
    this.codes.add(c);
    return c;
  }

  /** test helper: a record that existed before the fair (already in the search index), no validation */
  seed(type: string, properties: Record<string, string>): string {
    const id = String(++this.nextId);
    this.objects[type]!.set(id, { id, properties: { ...properties }, createdAt: Date.now() - 30 * 86_400_000 });
    return id;
  }

  /** live records of a type (test helper) */
  list(type: string) {
    return [...(this.objects[type]?.values() ?? [])].filter((o) => !o.archived);
  }
  notesOf(contactId: string) {
    return [...(this.assoc.get(`contacts:${contactId}`) ?? [])]
      .filter((x) => x.startsWith("notes:"))
      .map((x) => this.objects.notes!.get(x.slice(6))!)
      .filter((n) => n && !n.archived);
  }

  protected isPublic(r: SimRequest) {
    return r.path.startsWith("/oauth/");
  }
  protected unauthorized(): SimResponse {
    return {
      status: 401,
      body: {
        status: "error",
        message: "The OAuth token used to make this call expired 1 second(s) ago.",
        correlationId: this.cid(),
        category: "EXPIRED_AUTHENTICATION",
      },
    };
  }
  protected faultBody(status: number) {
    if (status === 429)
      return {
        status: "error",
        message: "You have reached your ten_secondly_rolling limit.",
        errorType: "RATE_LIMIT",
        correlationId: this.cid(),
        policyName: "TEN_SECONDLY_ROLLING",
      };
    return {
      status: "error",
      message: status >= 500 ? "internal error" : "error",
      correlationId: this.cid(),
      category: status >= 500 ? "INTERNAL_ERROR" : "VALIDATION_ERROR",
    };
  }
  protected extraHeaders() {
    const now = Date.now();
    this.window = this.window.filter((t) => now - t < 10_000);
    const max = this.tenSecondLimit || 100;
    return {
      "x-hubspot-ratelimit-interval-milliseconds": "10000",
      "x-hubspot-ratelimit-max": String(max),
      "x-hubspot-ratelimit-remaining": String(Math.max(0, max - this.window.length)),
      "x-hubspot-ratelimit-daily": "250000",
      "x-hubspot-ratelimit-daily-remaining": "249000",
    };
  }
  protected opName(r: SimRequest) {
    return `${r.method} ${r.path.replace(/\/\d+(?=\/|$)/g, "/:id").replace(/\/objects\/(contacts|companies|notes|deals)\/[^/]+$/, "/objects/$1/:id")}`;
  }
  private cid() {
    return `sim-${(++this.seq).toString(16)}`;
  }

  protected route(r: SimRequest): SimResponse {
    if (!this.isPublic(r) && this.tenSecondLimit) {
      const now = Date.now();
      this.window = this.window.filter((t) => now - t < 10_000);
      if (this.window.length >= this.tenSecondLimit) return { status: 429, body: this.faultBody(429) };
      this.window.push(now);
    }
    const seg = r.path.split("/").filter(Boolean);
    // ---- OAuth
    if (r.path === "/oauth/v1/token" && r.method === "POST") return this.token(r.body ?? {});
    if (seg[0] === "oauth" && seg[2] === "access-tokens" && r.method === "GET") {
      const t = seg.slice(3).join("/");
      if (!this.accessTokens.has(t))
        return { status: 404, body: { status: "error", message: "access token not found" } };
      return {
        status: 200,
        body: {
          token: t,
          user: "sim@example.org",
          hub_domain: "sim.hubspot.example",
          scopes: [...this.grantedScopes],
          hub_id: this.hubId,
          app_id: 1,
          expires_in: 1800,
          user_id: 7,
          token_type: "access",
        },
      };
    }
    if (r.path === "/account-info/v3/details" && r.method === "GET") {
      if (!r.token || !this.accessTokens.has(r.token)) return this.unauthorized();
      return {
        status: 200,
        body: {
          portalId: this.hubId,
          accountType: "DEVELOPER_TEST",
          timeZone: "Europe/Berlin",
          companyCurrency: "EUR",
          additionalCurrencies: [],
          utcOffset: "+01:00",
          utcOffsetMilliseconds: 3600000,
          uiDomain: "app-eu1.hubspot.com",
          dataHostingLocation: "eu1",
        },
      };
    }
    if (seg[0] === "oauth" && seg[2] === "refresh-tokens" && r.method === "DELETE") {
      this.refreshTokens.delete(seg.slice(3).join("/"));
      return { status: 204 };
    }
    // ---- properties
    if (seg[0] === "crm" && seg[1] === "v3" && seg[2] === "properties") {
      const list = this.props[seg[3]!];
      if (!list) return this.notFound();
      if (seg.length === 4 && r.method === "GET")
        return { status: 200, body: { results: list.map((x) => this.propJson(x)) } };
      if (seg.length === 5 && r.method === "GET") {
        const x = list.find((y) => y.name === seg[4]);
        return x
          ? { status: 200, body: this.propJson(x) }
          : {
              status: 404,
              body: { status: "error", message: `Unable to find property ${seg[4]}`, category: "OBJECT_NOT_FOUND" },
            };
      }
      if (seg.length === 4 && r.method === "POST") {
        if (!this.schemaWrite)
          return {
            status: 403,
            body: {
              status: "error",
              message: "This app hasn't been granted all required scopes to make this call.",
              category: "MISSING_SCOPES",
            },
          };
        if (list.some((y) => y.name === r.body.name))
          return {
            status: 409,
            body: {
              status: "error",
              message: `Property named '${r.body.name}' already exists.`,
              category: "OBJECT_ALREADY_EXISTS",
            },
          };
        const np = p(r.body.name, r.body.type, r.body.fieldType, {
          label: r.body.label,
          hasUniqueValue: Boolean(r.body.hasUniqueValue),
          ...(Array.isArray(r.body.options)
            ? {
                options: r.body.options.map((o: any) => ({
                  label: String(o.label),
                  value: String(o.value),
                  hidden: false,
                })),
              }
            : {}),
        });
        list.push(np);
        return { status: 201, body: this.propJson(np) };
      }
    }
    // ---- scope checks
    const need =
      r.path === "/crm/v3/owners"
        ? "crm.objects.owners.read"
        : seg[0] === "crm" && seg[1] === "v3" && seg[2] === "objects" && seg[3] === "deals"
          ? r.method === "GET" || seg[5] === "read" || seg[4] === "search"
            ? "crm.objects.deals.read"
            : "crm.objects.deals.write"
          : null;
    if (need && !this.grantedScopes.has(need))
      return {
        status: 403,
        body: {
          status: "error",
          message: `This app hasn't been granted all required scopes to make this call. Missing: ${need}`,
          category: "MISSING_SCOPES",
          errors: [{ message: need }],
        },
      };
    // ---- owners (users)
    if (r.path === "/crm/v3/owners" && r.method === "GET") {
      const email = (r.query.get("email") ?? "").toLowerCase();
      const hits = this.owners.filter((o) => !email || o.email.toLowerCase() === email);
      // paging (limit max 500, `after` cursor) and the owner's names
      const limit = Math.min(Number(r.query.get("limit") ?? 100), 500);
      const start = Number(r.query.get("after") ?? 0);
      const page = hits.slice(start, start + limit);
      return {
        status: 200,
        body: {
          results: page.map((o) => ({
            id: o.id,
            email: o.email,
            firstName: o.firstName ?? "",
            lastName: o.lastName ?? "",
            type: "PERSON",
            archived: false,
          })),
          ...(start + limit < hits.length ? { paging: { next: { after: String(start + limit) } } } : {}),
        },
      };
    }
    // ---- v4 associations
    if (seg[0] === "crm" && seg[1] === "v4" && seg[2] === "objects") {
      const [, , , from, id, , kind, toType, toId] = seg;
      if (seg[5] !== "associations") return this.notFound();
      if (r.method === "PUT" && kind === "default" && toType && toId) {
        if (!this.live(from!, id!) || !this.live(toType, toId)) return this.notFound();
        this.link(from!, id!, toType, toId);
        return {
          status: 200,
          body: {
            status: "COMPLETE",
            results: [
              {
                from: { id },
                to: { id: toId },
                associationSpec: { associationCategory: "HUBSPOT_DEFINED", associationTypeId: 279 },
              },
            ],
          },
        };
      }
      if (r.method === "GET" && seg.length === 7) {
        const to = seg[6]!;
        const ids = [...(this.assoc.get(`${from}:${id}`) ?? [])]
          .filter((x) => x.startsWith(`${to}:`))
          .map((x) => x.slice(to.length + 1))
          .filter((x) => this.live(to, x));
        const limit = Math.min(Number(r.query.get("limit") ?? 500), 500);
        const start = Number(r.query.get("after") ?? 0);
        const page = ids.slice(start, start + limit);
        return {
          status: 200,
          body: {
            results: page.map((x) => ({
              toObjectId: Number(x),
              associationTypes: [{ category: "HUBSPOT_DEFINED", typeId: 202, label: null }],
            })),
            ...(start + limit < ids.length ? { paging: { next: { after: String(start + limit) } } } : {}),
          },
        };
      }
      return this.notFound();
    }
    // ---- v3 objects
    if (seg[0] === "crm" && seg[1] === "v3" && seg[2] === "objects") {
      const type = seg[3]!;
      if (!this.objects[type]) return this.notFound();
      if (seg.length === 4 && r.method === "POST") return this.createOne(type, r.body);
      if (seg[4] === "search" && r.method === "POST") return { ...this.search(type, r.body), noExtraHeaders: true };
      if (seg[4] === "batch") return this.batch(type, seg[5]!, r.body);
      // @relation(REQ-F-102, scope=range_start)
      // GDPR delete: permanent, contacts only; the record and its history are gone
      if (seg[4] === "gdpr-delete" && r.method === "POST" && type === "contacts" && seg.length === 5) {
        const o = this.find(
          type,
          String(r.body?.objectId ?? ""),
          typeof r.body?.idProperty === "string" ? r.body.idProperty : undefined,
        );
        if (!o) return this.notFound();
        this.objects[type]!.delete(o.id);
        this.gdprDeleted.push(o.id);
        return { status: 204 };
      }
      // @relation(REQ-F-102, scope=range_end)
      if (seg.length === 5) {
        const o = this.find(type, seg[4]!, r.query.get("idProperty") ?? undefined);
        if (r.method === "GET")
          return o
            ? { status: 200, body: this.objJson(type, o, (r.query.get("properties") ?? "").split(",").filter(Boolean)) }
            : this.notFound();
        if (r.method === "PATCH") {
          if (!o) return this.notFound();
          const bad = this.validate(type, r.body.properties ?? {}, o.id);
          if (bad) return bad;
          Object.assign(o.properties, r.body.properties);
          return { status: 200, body: this.objJson(type, o, Object.keys(r.body.properties)) };
        }
        if (r.method === "DELETE") {
          if (o) o.archived = true;
          return { status: 204 };
        }
      }
    }
    return this.notFound();
  }

  private token(f: Record<string, string>): SimResponse {
    if (f.client_id !== this.clientId || f.client_secret !== this.clientSecret)
      return { status: 400, body: { status: "BAD_CLIENT_ID", message: "missing or invalid client credentials" } };
    if (f.grant_type === "authorization_code") {
      if (!f.code || !this.codes.has(f.code))
        return { status: 400, body: { status: "BAD_AUTH_CODE", message: "missing or unknown auth code" } };
      this.codes.delete(f.code);
    } else if (f.grant_type === "refresh_token") {
      if (!f.refresh_token || !this.refreshTokens.has(f.refresh_token))
        return { status: 400, body: { status: "BAD_REFRESH_TOKEN", message: "missing or unknown refresh token" } };
      const access = `hs-at-${this.tag}-${++this.seq}`;
      this.accessTokens.add(access);
      return {
        status: 200,
        body: { token_type: "bearer", refresh_token: f.refresh_token, access_token: access, expires_in: 1800 },
      };
    } else return { status: 400, body: { status: "BAD_GRANT_TYPE", message: "unsupported grant type" } };
    const t = this.issueTokens(`hs-${this.tag}`);
    return {
      status: 200,
      body: { token_type: "bearer", refresh_token: t.refresh, access_token: t.access, expires_in: 1800 },
    };
  }

  private notFound(): SimResponse {
    return {
      status: 404,
      body: {
        status: "error",
        message: "Object not found.  objectId are usually numeric.",
        correlationId: this.cid(),
        category: "OBJECT_NOT_FOUND",
      },
    };
  }
  private propJson(x: Prop) {
    return {
      name: x.name,
      label: x.label,
      type: x.type,
      fieldType: x.fieldType,
      options: x.options ?? [],
      hasUniqueValue: Boolean(x.hasUniqueValue),
      calculated: Boolean(x.calculated),
      hidden: false,
      modificationMetadata: { archivable: true, readOnlyDefinition: false, readOnlyValue: Boolean(x.readOnly) },
    };
  }
  private live(type: string, id: string) {
    const o = this.objects[type]?.get(id);
    return o && !o.archived ? o : undefined;
  }
  private find(type: string, idOrValue: string, idProperty?: string) {
    if (!idProperty || idProperty === "hs_object_id") return this.live(type, idOrValue);
    return [...this.objects[type]!.values()].find((o) => !o.archived && ieq(o.properties[idProperty], idOrValue));
  }
  private link(t1: string, id1: string, t2: string, id2: string) {
    const add = (a: string, b: string) => this.assoc.set(a, new Set([...(this.assoc.get(a) ?? []), b]));
    add(`${t1}:${id1}`, `${t2}:${id2}`);
    add(`${t2}:${id2}`, `${t1}:${id1}`);
  }
  private objJson(type: string, o: Obj, want: string[]) {
    const properties: Record<string, string | null> = {
      hs_object_id: o.id,
      createdate: new Date(o.createdAt).toISOString(),
      lastmodifieddate: new Date(o.createdAt).toISOString(),
    };
    for (const k of want)
      properties[k] = o.properties[k] ?? (k === "hs_lastmodifieddate" ? properties.lastmodifieddate! : null);
    if (type === "notes" && !want.length) Object.assign(properties, o.properties);
    return {
      id: o.id,
      properties,
      createdAt: new Date(o.createdAt).toISOString(),
      updatedAt: new Date(o.createdAt).toISOString(),
      archived: false,
    };
  }

  private invalid(errors: { message: string; error: string; name: string }[]): SimResponse {
    return {
      status: 400,
      body: {
        status: "error",
        message: `Property values were not valid: ${JSON.stringify(errors.map((e) => ({ isValid: false, ...e })))}`,
        correlationId: this.cid(),
        category: "VALIDATION_ERROR",
      },
    };
  }

  /** property validation + uniqueness, as HubSpot does on create/update */
  private validate(type: string, props: Record<string, string>, selfId?: string): SimResponse | undefined {
    const defs = this.props[type]!;
    const errors: { message: string; error: string; name: string }[] = [];
    for (const [k, v] of Object.entries(props)) {
      const d = defs.find((x) => x.name === k);
      if (!d) errors.push({ message: `Property "${k}" does not exist`, error: "PROPERTY_DOESNT_EXIST", name: k });
      else if (d.readOnly)
        errors.push({
          message: `"${k}" is a read only property; its value cannot be set.`,
          error: "READ_ONLY_VALUE",
          name: k,
        });
      else if (k === "email" && v !== "" && !EMAIL_RE.test(v))
        errors.push({ message: `Email address ${v} is invalid`, error: "INVALID_EMAIL", name: k });
      else if (d.type === "number" && v !== "" && Number.isNaN(Number(v)))
        errors.push({ message: `${v} is not a valid number`, error: "INVALID_DECIMAL", name: k });
      else if (d.type === "enumeration" && v !== "") {
        // the owner property's options are the portal's owners (users)
        const allowed = new Set(
          k === "hubspot_owner_id" ? this.owners.map((o) => o.id) : (d.options ?? []).map((x) => x.value),
        );
        const vals = d.fieldType === "checkbox" ? v.split(";") : [v];
        const bad = vals.filter((x) => !allowed.has(x));
        if (bad.length)
          errors.push({
            message: `${bad.join(";")} was not one of the allowed options: [${[...allowed].join(", ")}]`,
            error: "INVALID_OPTION",
            name: k,
          });
      }
    }
    if (type === "notes" && selfId === undefined && !props.hs_timestamp)
      errors.push({ message: "hs_timestamp is required", error: "REQUIRED_PROPERTY", name: "hs_timestamp" });
    if (errors.length) return this.invalid(errors);
    for (const d of defs) {
      const v = props[d.name];
      if (!(d.hasUniqueValue || (type === "contacts" && d.name === "email")) || !v) continue;
      const clash = [...this.objects[type]!.values()].find(
        (o) => !o.archived && o.id !== selfId && ieq(o.properties[d.name], v),
      );
      if (clash) {
        if (d.name === "email")
          return {
            status: 409,
            body: {
              status: "error",
              message: `Contact already exists. Existing ID: ${clash.id}`,
              correlationId: this.cid(),
              category: "CONFLICT",
            },
          };
        return this.invalid([{ message: `${v} already has that value.`, error: "INVALID_UNIQUE_VALUE", name: d.name }]);
      }
    }
    return undefined;
  }

  private insert(type: string, body: any): Obj {
    const o: Obj = { id: String(++this.nextId), properties: { ...(body.properties ?? {}) }, createdAt: Date.now() };
    if (type === "contacts" && o.properties.email) o.properties.email = o.properties.email.toLowerCase();
    this.objects[type]!.set(o.id, o);
    for (const a of body.associations ?? []) {
      const typeId = a.types?.[0]?.associationTypeId as number;
      const toType = assocTarget(type, typeId);
      if (toType && this.live(toType, String(a.to.id))) this.link(type, o.id, toType, String(a.to.id));
    }
    return o;
  }

  private createOne(type: string, body: any): SimResponse {
    for (const a of body.associations ?? []) {
      const toType = assocTarget(type, a.types?.[0]?.associationTypeId);
      if (!toType || !this.live(toType, String(a.to.id)))
        return {
          status: 400,
          body: {
            status: "error",
            message: `One or more associations are invalid: ${a.to.id}`,
            category: "VALIDATION_ERROR",
          },
        };
    }
    const bad = this.validate(type, body.properties ?? {});
    if (bad) return bad;
    const o = this.insert(type, body);
    return { status: 201, body: this.objJson(type, o, Object.keys(o.properties)) };
  }

  private search(type: string, body: any): SimResponse {
    const now = Date.now();
    if (
      (body.filterGroups ?? []).some(
        (g: any) => !Array.isArray(g?.filters) || g.filters.length === 0 || g.filters.length > 6,
      )
    ) {
      return {
        status: 400,
        body: {
          status: "error",
          message: "Invalid input JSON on line 1: each filter group needs 1 to 6 filters",
          category: "VALIDATION_ERROR",
        },
      };
    }
    const groups: { propertyName: string; operator: string; value: string }[][] = (body.filterGroups ?? []).map(
      (g: any) => g.filters,
    );
    if (groups.length > 5)
      return {
        status: 400,
        body: { status: "error", message: "too many filter groups", category: "VALIDATION_ERROR" },
      };
    const ok = (o: Obj, f: { propertyName: string; operator: string; value: string }) => {
      const v = o.properties[f.propertyName] ?? "";
      if (f.operator === "EQ") return ieq(v, f.value);
      if (f.operator === "HAS_PROPERTY") return v !== "";
      if (f.operator === "NOT_HAS_PROPERTY") return v === "";
      if (f.operator === "CONTAINS_TOKEN")
        return v
          .toLowerCase()
          .split(/[\s,.;-]+/)
          .includes(String(f.value).toLowerCase());
      return false;
    };
    const res = [...this.objects[type]!.values()].filter(
      (o) =>
        !o.archived &&
        now - o.createdAt >= this.indexLagMs &&
        (groups.length === 0 || groups.some((g) => g.every((f) => ok(o, f)))),
    );
    // sorts (one property; missing values last) and `after` paging; HubSpot caps a search page at 200
    const sort = (body.sorts ?? [])[0] as { propertyName: string; direction?: string } | undefined;
    if (sort) {
      const dir = sort.direction === "DESCENDING" ? -1 : 1;
      res.sort((a, b) => {
        const x = a.properties[sort.propertyName] ?? "";
        const y = b.properties[sort.propertyName] ?? "";
        if (!x || !y) return x ? -1 : y ? 1 : 0;
        return x < y ? -dir : x > y ? dir : 0;
      });
    }
    const limit = Math.min(Number(body.limit ?? 10), 200);
    const start = Number(body.after ?? 0);
    const page = res.slice(start, start + limit);
    return {
      status: 200,
      body: {
        total: res.length,
        results: page.map((o) => this.objJson(type, o, body.properties ?? [])),
        ...(start + limit < res.length ? { paging: { next: { after: String(start + limit) } } } : {}),
      },
    };
  }

  private batch(type: string, op: string, body: any): SimResponse {
    const inputs: any[] = body.inputs ?? [];
    if (inputs.length > 100)
      return {
        status: 400,
        body: { status: "error", message: "batch size limit is 100", category: "VALIDATION_ERROR" },
      };
    if (op === "read") {
      const found: Obj[] = [];
      const missing: string[] = [];
      for (const i of inputs) {
        const o = this.find(type, String(i.id), body.idProperty);
        if (o) found.push(o);
        else missing.push(String(i.id));
      }
      const results = found.map((o) => this.objJson(type, o, body.properties ?? []));
      return missing.length
        ? {
            status: 207,
            body: {
              status: "COMPLETE",
              results,
              numErrors: 1,
              errors: [
                {
                  status: "error",
                  category: "OBJECT_NOT_FOUND",
                  message: "Could not get some objects, they may be deleted or not exist.",
                  context: { ids: missing },
                },
              ],
            },
          }
        : { status: 200, body: { status: "COMPLETE", results } };
    }
    if (op === "create") {
      for (const i of inputs) {
        const bad = this.validate(type, i.properties ?? {});
        if (bad) return bad;
      }
      for (const d of this.props[type]!.filter(
        (x) => x.hasUniqueValue || (type === "contacts" && x.name === "email"),
      )) {
        const vals = inputs.map((i) => String(i.properties?.[d.name] ?? "").toLowerCase()).filter(Boolean);
        if (new Set(vals).size !== vals.length)
          return {
            status: 400,
            body: {
              status: "error",
              message: `Duplicate values for unique property ${d.name} in batch input`,
              category: "VALIDATION_ERROR",
            },
          };
      }
      const created = inputs.map((i) => this.insert(type, i));
      // HubSpot does not promise input order in batch results
      return {
        status: 201,
        body: {
          status: "COMPLETE",
          results: created.reverse().map((o) => this.objJson(type, o, Object.keys(o.properties))),
        },
      };
    }
    if (op === "update") {
      for (const i of inputs) {
        const o = this.live(type, String(i.id));
        if (!o) return this.notFound();
        const bad = this.validate(type, i.properties ?? {}, o.id);
        if (bad) return bad;
      }
      const res = inputs.map((i) => {
        const o = this.live(type, String(i.id))!;
        Object.assign(o.properties, i.properties);
        return this.objJson(type, o, Object.keys(i.properties ?? {}));
      });
      return { status: 200, body: { status: "COMPLETE", results: res } };
    }
    return this.notFound();
  }
}
