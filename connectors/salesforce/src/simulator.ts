// Salesforce REST API simulator (sObjects, describe, SOQL subset, upsert by external id, Composite,
// sObject Collections, duplicate rules, OAuth web-server flow) for contract fixtures, chaos and
// latency tests. Error bodies follow the REST API's [{message, errorCode, fields}] shape.
// Modelled after the docs: standard duplicate rules are active by default with "alert" (the API
// refuses unless Sforce-Duplicate-Rule-Header allowSave=true) on create AND edit; external ids are
// case-insensitive and unique; collection error items carry statusCode/message/fields only (no
// duplicateResult: not documented for collections).
import { createHash } from "node:crypto";
import { EMAIL_RE, ieq, SimulatorBase, type SimRequest, type SimResponse } from "@leadfair/connector-sdk/simulator";

interface FieldDef {
  name: string;
  type: string;
  length?: number;
  nillable?: boolean;
  createable?: boolean;
  updateable?: boolean;
  defaultedOnCreate?: boolean;
  picklist?: string[];
  restricted?: boolean;
  externalId?: boolean;
  unique?: boolean;
  reference?: string[];
}
type Rec = Record<string, unknown> & { Id: string };

const f = (name: string, type = "string", o: Partial<FieldDef> = {}): FieldDef => ({
  name,
  type,
  nillable: true,
  createable: true,
  updateable: true,
  ...(type === "string" ? { length: 255 } : {}),
  ...o,
});
const ro = (name: string, type: string, o: Partial<FieldDef> = {}) =>
  f(name, type, { createable: false, updateable: false, ...o });
const LEADSOURCE = ["Web", "Phone Inquiry", "Partner Referral", "Purchased List", "Trade Show", "Other"];
const ADDR = (p: string) => [
  f(`${p}Street`, "textarea"),
  f(`${p}City`, "string", { length: 40 }),
  f(`${p}PostalCode`, "string", { length: 20 }),
  f(`${p}Country`, "string", { length: 80 }),
];

export const SF_OBJECTS: Record<string, { prefix: string; fields: FieldDef[] }> = {
  Lead: {
    prefix: "00Q",
    fields: [
      ro("Id", "id", { nillable: false, defaultedOnCreate: true }),
      f("FirstName", "string", { length: 40 }),
      f("LastName", "string", { length: 80, nillable: false }),
      f("Company", "string", { nillable: false }),
      f("Email", "email", { length: 80 }),
      f("Title", "string", { length: 128 }),
      f("Phone", "phone", { length: 40 }),
      f("MobilePhone", "phone", { length: 40 }),
      f("Website", "url"),
      f("Street", "textarea"),
      f("City", "string", { length: 40 }),
      f("PostalCode", "string", { length: 20 }),
      f("Country", "string", { length: 80 }),
      f("LeadSource", "picklist", { picklist: LEADSOURCE, restricted: false }),
      f("Status", "picklist", {
        picklist: ["Open - Not Contacted", "Working - Contacted", "Closed - Converted", "Closed - Not Converted"],
        restricted: true,
        nillable: false,
        defaultedOnCreate: true,
      }),
      f("Rating", "picklist", { picklist: ["Hot", "Warm", "Cold"], restricted: true }),
      f("NumberOfEmployees", "int"),
      f("AnnualRevenue", "currency"),
      f("Description", "textarea", { length: 32000 }),
      ro("IsConverted", "boolean", { nillable: false, defaultedOnCreate: true }),
      f("OwnerId", "reference", { nillable: false, defaultedOnCreate: true, reference: ["User"] }),
      ro("CreatedDate", "datetime", { nillable: false, defaultedOnCreate: true }),
    ],
  },
  Contact: {
    prefix: "003",
    fields: [
      ro("Id", "id", { nillable: false, defaultedOnCreate: true }),
      f("FirstName", "string", { length: 40 }),
      f("LastName", "string", { length: 80, nillable: false }),
      f("Email", "email", { length: 80 }),
      f("Title", "string", { length: 128 }),
      f("Phone", "phone", { length: 40 }),
      f("MobilePhone", "phone", { length: 40 }),
      ...ADDR("Mailing"),
      f("LeadSource", "picklist", { picklist: LEADSOURCE, restricted: false }),
      f("AccountId", "reference", { reference: ["Account"] }),
      f("Department", "string", { length: 80 }),
      f("Description", "textarea", { length: 32000 }),
      f("OwnerId", "reference", { nillable: false, defaultedOnCreate: true, reference: ["User"] }),
      ro("CreatedDate", "datetime", { nillable: false, defaultedOnCreate: true }),
    ],
  },
  Account: {
    prefix: "001",
    fields: [
      ro("Id", "id", { nillable: false, defaultedOnCreate: true }),
      f("Name", "string", { nillable: false }),
      f("Website", "url"),
      f("Phone", "phone", { length: 40 }),
      ...ADDR("Billing"),
      f("Industry", "picklist", {
        picklist: ["Machinery", "Manufacturing", "Technology", "Transportation", "Other"],
        restricted: false,
      }),
      f("NumberOfEmployees", "int"),
      f("AnnualRevenue", "currency"),
      f("OwnerId", "reference", { nillable: false, defaultedOnCreate: true, reference: ["User"] }),
      ro("CreatedDate", "datetime", { nillable: false, defaultedOnCreate: true }),
      // @relation(US-210, scope=range_start)
      // Account recognition (last activity, last change, the standard Type picklist for a key-account rule)
      f("Type", "picklist", {
        picklist: ["Prospect", "Customer - Direct", "Customer - Channel", "Key Account", "Other"],
        restricted: false,
      }),
      // @relation(US-210, scope=range_end)
      ro("LastActivityDate", "date"),
      ro("LastModifiedDate", "datetime", { nillable: false, defaultedOnCreate: true }),
    ],
  },
  Task: {
    prefix: "00T",
    fields: [
      ro("Id", "id", { nillable: false, defaultedOnCreate: true }),
      f("Subject", "combobox"),
      f("Description", "textarea", { length: 32000 }),
      f("WhoId", "reference", { reference: ["Contact", "Lead"] }),
      f("WhatId", "reference", { reference: ["Account"] }),
      f("ActivityDate", "date"),
      f("Status", "picklist", {
        picklist: ["Not Started", "In Progress", "Completed"],
        restricted: true,
        nillable: false,
        defaultedOnCreate: true,
      }),
      f("Priority", "picklist", {
        picklist: ["High", "Normal", "Low"],
        restricted: true,
        nillable: false,
        defaultedOnCreate: true,
      }),
      f("OwnerId", "reference", { nillable: false, defaultedOnCreate: true, reference: ["User"] }),
    ],
  },
  // classic Notes (one per note entry), Opportunities (one per person and intention), Users (owners)
  Note: {
    prefix: "002",
    fields: [
      ro("Id", "id", { nillable: false, defaultedOnCreate: true }),
      f("ParentId", "reference", { nillable: false, reference: ["Contact", "Lead", "Account"] }),
      f("Title", "string", { length: 80, nillable: false }),
      f("Body", "textarea", { length: 32000 }),
      f("OwnerId", "reference", { nillable: false, defaultedOnCreate: true, reference: ["User"] }),
    ],
  },
  Opportunity: {
    prefix: "006",
    fields: [
      ro("Id", "id", { nillable: false, defaultedOnCreate: true }),
      f("Name", "string", { length: 120, nillable: false }),
      f("StageName", "picklist", {
        picklist: ["Prospecting", "Qualification", "Closed Won", "Closed Lost"],
        restricted: true,
        nillable: false,
      }),
      f("CloseDate", "date", { nillable: false }),
      f("AccountId", "reference", { reference: ["Account"] }),
      f("Description", "textarea", { length: 32000 }),
      f("OwnerId", "reference", { nillable: false, defaultedOnCreate: true, reference: ["User"] }),
    ],
  },
  User: {
    prefix: "005",
    fields: [
      ro("Id", "id", { nillable: false, defaultedOnCreate: true }),
      f("Email", "email", { length: 80 }),
      f("Name", "string", { length: 121 }),
      f("IsActive", "boolean"),
    ],
  },
};

// ---------------------------------------------------------------- SOQL subset
type Tok = { t: "id" | "str" | "num" | "op" | "kw" | "p"; v: string };
function lex(s: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (/\s/.test(c)) i++;
    else if (c === "'") {
      let v = "";
      i++;
      while (i < s.length && s[i] !== "'") {
        if (s[i] === "\\") {
          const n = s[i + 1]!;
          v += n === "n" ? "\n" : n === "r" ? "\r" : n === "%" || n === "_" ? `\\${n}` : n;
          i += 2;
        } else v += s[i++];
      }
      i++;
      out.push({ t: "str", v });
    } else if ("(),".includes(c)) out.push({ t: "p", v: s[i++]! });
    else if (c === "!" && s[i + 1] === "=") {
      out.push({ t: "op", v: "!=" });
      i += 2;
    } else if ("=<>".includes(c)) out.push({ t: "op", v: s[i++]! });
    else {
      const m = /^[A-Za-z0-9_.]+/.exec(s.slice(i))![0];
      i += m.length;
      const u = m.toUpperCase();
      if (
        [
          "SELECT",
          "FROM",
          "WHERE",
          "AND",
          "OR",
          "NOT",
          "LIKE",
          "IN",
          "LIMIT",
          "TRUE",
          "FALSE",
          "NULL",
          "ORDER",
          "BY",
          "ASC",
          "DESC",
          "NULLS",
          "FIRST",
          "LAST",
        ].includes(u)
      )
        out.push({ t: "kw", v: u });
      else if (/^\d+$/.test(m)) out.push({ t: "num", v: m });
      else out.push({ t: "id", v: m });
    }
  }
  return out;
}
type Pred = (r: Rec) => boolean;
const likeRe = (pat: string) =>
  new RegExp(
    `^${pat.replace(/\\%|\\_|%|_|[.*+?^${}()|[\]\\]/g, (m) => (m === "%" ? ".*" : m === "_" ? "." : m === "\\%" ? "%" : m === "\\_" ? "_" : `\\${m}`))}$`,
    "is",
  );

export interface SoqlOrder {
  field: string;
  desc: boolean;
  /** SOQL default: NULLS FIRST for ASC, NULLS LAST for DESC */
  nullsLast: boolean;
}

export function parseSoql(q: string): {
  fields: string[];
  from: string;
  where: Pred;
  limit: number;
  order?: SoqlOrder;
} {
  const t = lex(q);
  let i = 0;
  const peek = () => t[i];
  const take = (v?: string) => {
    const x = t[i++];
    if (!x || (v !== undefined && x.v !== v)) throw new Error(`SOQL: expected ${v} at token ${i}`);
    return x;
  };
  take("SELECT");
  const fields: string[] = [];
  for (;;) {
    fields.push(take().v);
    if (peek()?.v !== ",") break;
    take(",");
  }
  take("FROM");
  const from = take().v;
  const value = (): unknown => {
    const x = take();
    if (x.t === "str") return x.v;
    if (x.t === "num") return Number(x.v);
    if (x.v === "TRUE") return true;
    if (x.v === "FALSE") return false;
    if (x.v === "NULL") return null;
    throw new Error(`SOQL: bad value ${x.v}`);
  };
  const atom = (): Pred => {
    if (peek()?.v === "(") {
      take("(");
      const e = expr();
      take(")");
      return e;
    }
    if (peek()?.v === "NOT") {
      take("NOT");
      const a = atom();
      return (r) => !a(r);
    }
    const field = take().v;
    const op = take();
    if (op.v === "IN") {
      take("(");
      const vals: unknown[] = [];
      for (;;) {
        vals.push(value());
        if (peek()?.v !== ",") break;
        take(",");
      }
      take(")");
      return (r) => vals.some((v) => ieq(r[field], v));
    }
    const v = value();
    if (op.v === "LIKE") {
      const re = likeRe(String(v));
      return (r) => re.test(String(r[field] ?? ""));
    }
    if (op.v === "=")
      return (r) =>
        v === null
          ? r[field] === null || r[field] === undefined
          : typeof v === "string"
            ? ieq(r[field], v)
            : r[field] === v;
    if (op.v === "!=")
      return (r) =>
        v === null
          ? r[field] !== null && r[field] !== undefined
          : typeof v === "string"
            ? !ieq(r[field], v)
            : r[field] !== v;
    throw new Error(`SOQL: unsupported operator ${op.v}`);
  };
  const and = (): Pred => {
    let a = atom();
    while (peek()?.v === "AND") {
      take("AND");
      const b = atom();
      const x = a;
      a = (r) => x(r) && b(r);
    }
    return a;
  };
  const expr = (): Pred => {
    let a = and();
    while (peek()?.v === "OR") {
      take("OR");
      const b = and();
      const x = a;
      a = (r) => x(r) || b(r);
    }
    return a;
  };
  let where: Pred = () => true;
  if (peek()?.v === "WHERE") {
    take("WHERE");
    where = expr();
  }
  // ORDER BY one field [ASC|DESC] [NULLS FIRST|LAST]
  let order: SoqlOrder | undefined;
  if (peek()?.v === "ORDER") {
    take("ORDER");
    take("BY");
    const field = take().v;
    let desc = false;
    if (peek()?.v === "ASC" || peek()?.v === "DESC") desc = take().v === "DESC";
    let nullsLast = desc;
    if (peek()?.v === "NULLS") {
      take("NULLS");
      nullsLast = take().v === "LAST";
    }
    order = { field, desc, nullsLast };
  }
  let limit = 2000;
  if (peek()?.v === "LIMIT") {
    take("LIMIT");
    limit = Number(take().v);
  }
  if (i !== t.length) throw new Error(`SOQL: unexpected token ${t[i]!.v}`);
  return { fields, from, where, limit, ...(order ? { order } : {}) };
}

// ---------------------------------------------------------------- simulator
export type DuplicateRuleMode = "off" | "alert" | "block";

export class SalesforceSimulator extends SimulatorBase {
  readonly instanceUrl: string;
  readonly orgId = "00D000000000SIMAAA";
  readonly clientId: string;
  readonly clientSecret: string;
  readonly schema: Record<string, { prefix: string; fields: FieldDef[] }> = structuredClone(SF_OBJECTS);
  readonly records: Record<string, Map<string, Rec>> = Object.fromEntries(
    Object.keys(SF_OBJECTS).map((k) => [k, new Map()]),
  );
  /** duplicate rules per object: match on e-mail, phone, or first + last name (+ company on Lead); Account on name */
  duplicateRules: Partial<Record<string, DuplicateRuleMode>> = { Lead: "alert", Contact: "alert", Account: "alert" };
  apiUsage = { used: 0, max: 15_000 };
  private codes = new Map<string, string>(); // code -> code_challenge
  private nextId = 1;

  private static instances = 0;
  private readonly tag = `o${++SalesforceSimulator.instances}`;
  constructor(
    o: {
      externalIdField?: string;
      taskExternalIdField?: string;
      clientId?: string;
      clientSecret?: string;
      instanceUrl?: string;
    } = {},
  ) {
    super();
    this.instanceUrl = o.instanceUrl ?? "https://sim.my.salesforce.com";
    this.clientId = o.clientId ?? "sim-sf-client";
    this.clientSecret = o.clientSecret ?? "sim-sf-secret";
    this.codes.set("sim-auth-code", "");
    if (o.externalIdField)
      for (const k of ["Lead", "Contact", "Account"])
        this.schema[k]!.fields.push(f(o.externalIdField, "string", { externalId: true, unique: true, length: 64 }));
    if (o.taskExternalIdField)
      this.schema.Task!.fields.push(f(o.taskExternalIdField, "string", { externalId: true, unique: true, length: 64 }));
  }

  protected ownsCode(code: string) {
    return this.codes.has(code) && code !== "sim-auth-code";
  }
  /** an authorization code, as the authorize redirect would deliver it (PKCE: bound to the challenge) */
  issueCode(codeChallenge = "") {
    const c = `sim-sf-code-${this.tag}-${++this.seq}`;
    this.codes.set(c, codeChallenge);
    return c;
  }
  /** test helper: a record that existed before the fair (no validation, no duplicate rules) */
  seed(object: string, fields: Record<string, unknown>): string {
    const now = new Date().toISOString();
    const rec: Rec = { CreatedDate: now, LastModifiedDate: now, ...fields, Id: this.newId(object) };
    this.records[object]!.set(rec.Id, rec);
    return rec.Id;
  }
  list(object: string) {
    return [...this.records[object]!.values()];
  }

  protected isPublic(r: SimRequest) {
    return r.path.startsWith("/services/oauth2/");
  }
  protected unauthorized(): SimResponse {
    return { status: 401, body: [{ message: "Session expired or invalid", errorCode: "INVALID_SESSION_ID" }] };
  }
  protected faultBody(status: number) {
    if (status === 403) return [{ message: "TotalRequests Limit exceeded.", errorCode: "REQUEST_LIMIT_EXCEEDED" }];
    if (status === 429) return [{ message: "Too many requests", errorCode: "REQUEST_LIMIT_EXCEEDED" }];
    return [{ message: "Service unavailable", errorCode: "SERVER_UNAVAILABLE" }];
  }
  protected extraHeaders() {
    return { "sforce-limit-info": `api-usage=${this.apiUsage.used}/${this.apiUsage.max}` };
  }
  protected opName(r: SimRequest) {
    const p = r.path.replace(/^\/services\/data\/v[\d.]+/, "");
    return `${r.method} ${p.replace(/\/(00Q|003|001|00T|002|006|005)[A-Za-z0-9]{12,15}$/, "/:id").replace(/^(\/sobjects\/\w+\/\w+__c)\/.+$/, "$1/:ext")}`;
  }

  protected route(r: SimRequest): SimResponse {
    if (r.path === "/services/oauth2/token" && r.method === "POST") return this.token(r.body ?? {});
    if (r.path === "/services/oauth2/revoke") {
      this.refreshTokens.delete(r.body?.token);
      this.accessTokens.delete(r.body?.token);
      return { status: 200 };
    }
    this.apiUsage.used++;
    const m = /^\/services\/data\/v[\d.]+(\/.*)$/.exec(r.path);
    if (!m)
      return { status: 404, body: [{ errorCode: "NOT_FOUND", message: "The requested resource does not exist" }] };
    const p = m[1]!;
    const seg = p.split("/").filter(Boolean);
    if (seg[0] === "query" && r.method === "GET") return this.query(r.query.get("q") ?? "");
    if (seg[0] === "composite" && seg.length === 1 && r.method === "POST") return this.composite(r);
    if (seg[0] === "composite" && seg[1] === "sobjects") return this.collections(r, seg[2], seg[3]);
    if (seg[0] === "sobjects") {
      const obj = seg[1]!;
      if (!this.schema[obj])
        return { status: 404, body: [{ errorCode: "NOT_FOUND", message: `The requested resource does not exist` }] };
      if (seg[2] === "describe" && r.method === "GET") return this.describe(obj);
      if (seg.length === 2 && r.method === "POST") return this.insert(obj, r.body, r.headers);
      if (seg.length === 3) {
        const rec = this.records[obj]!.get(seg[2]!);
        if (r.method === "GET")
          return rec
            ? { status: 200, body: this.project(obj, rec, (r.query.get("fields") ?? "").split(",").filter(Boolean)) }
            : this.notFound();
        if (r.method === "PATCH") return rec ? this.patch(obj, rec, r.body, r.headers) : this.notFound();
        if (r.method === "DELETE") {
          if (!rec) return this.notFound();
          this.records[obj]!.delete(rec.Id);
          return { status: 204 };
        }
      }
      if (seg.length === 4 && r.method === "PATCH") return this.upsert(obj, seg[2]!, seg[3]!, r.body, r.headers);
    }
    return { status: 404, body: [{ errorCode: "NOT_FOUND", message: "The requested resource does not exist" }] };
  }

  private token(f: Record<string, string>): SimResponse {
    if (f.client_id !== this.clientId || f.client_secret !== this.clientSecret)
      return { status: 400, body: { error: "invalid_client", error_description: "invalid client credentials" } };
    const ok = (access: string, refresh?: string) => ({
      status: 200,
      body: {
        access_token: access,
        ...(refresh ? { refresh_token: refresh } : {}),
        signature: "sim-signature",
        scope: "api refresh_token",
        instance_url: this.instanceUrl,
        id: `https://login.salesforce.com/id/${this.orgId}/005000000000SIMAAA`,
        token_type: "Bearer",
        issued_at: String(Date.now()),
      },
    });
    if (f.grant_type === "authorization_code") {
      if (!f.code || !this.codes.has(f.code))
        return { status: 400, body: { error: "invalid_grant", error_description: "invalid authorization code" } };
      const challenge = this.codes.get(f.code)!;
      if (
        challenge &&
        createHash("sha256")
          .update(f.code_verifier ?? "")
          .digest("base64url") !== challenge
      )
        return { status: 400, body: { error: "invalid_grant", error_description: "invalid code verifier" } };
      this.codes.delete(f.code);
      const t = this.issueTokens(`sf-${this.tag}`);
      return ok(t.access, t.refresh);
    }
    if (f.grant_type === "refresh_token") {
      if (!f.refresh_token || !this.refreshTokens.has(f.refresh_token))
        return { status: 400, body: { error: "invalid_grant", error_description: "expired access/refresh token" } };
      const access = `sf-at-${this.tag}-${++this.seq}`;
      this.accessTokens.add(access);
      return ok(access);
    }
    return { status: 400, body: { error: "unsupported_grant_type", error_description: "grant type not supported" } };
  }

  private notFound(): SimResponse {
    return { status: 404, body: [{ errorCode: "NOT_FOUND", message: "The requested resource does not exist" }] };
  }
  private err(code: string, message: string, fields: string[] = [], status = 400): SimResponse {
    return { status, body: [{ message, errorCode: code, fields }] };
  }

  private describe(obj: string): SimResponse {
    const s = this.schema[obj]!;
    return {
      status: 200,
      body: {
        name: obj,
        label: obj,
        keyPrefix: s.prefix,
        fields: s.fields.map((x) => ({
          name: x.name,
          label: x.name,
          type: x.type,
          length: x.length ?? 0,
          nillable: x.nillable ?? true,
          createable: x.createable ?? true,
          updateable: x.updateable ?? true,
          defaultedOnCreate: x.defaultedOnCreate ?? false,
          externalId: Boolean(x.externalId),
          unique: Boolean(x.unique),
          restrictedPicklist: Boolean(x.restricted),
          referenceTo: x.reference ?? [],
          picklistValues: (x.picklist ?? []).map((v) => ({ value: v, label: v, active: true, defaultValue: false })),
        })),
      },
    };
  }

  private project(obj: string, rec: Rec, fields: string[]) {
    const out: Record<string, unknown> = {
      attributes: { type: obj, url: `/services/data/v62.0/sobjects/${obj}/${rec.Id}` },
    };
    for (const k of fields.length ? fields : Object.keys(rec)) out[k] = rec[k] ?? null;
    out.Id = rec.Id;
    return out;
  }

  private query(q: string): SimResponse {
    let parsed;
    try {
      parsed = parseSoql(q);
    } catch (e) {
      return this.err("MALFORMED_QUERY", (e as Error).message);
    }
    const table = this.records[parsed.from];
    if (!table) return this.err("INVALID_TYPE", `sObject type '${parsed.from}' is not supported.`);
    const known = new Set(this.schema[parsed.from]!.fields.map((x) => x.name));
    // relationship fields `Owner.Name` / `Owner.Email` (the lookup `<Rel>Id` to User)
    const rel = (x: string) => {
      const [r, fld] = x.split(".");
      return r && fld && known.has(`${r}Id`) && this.schema.User!.fields.some((d) => d.name === fld)
        ? { r, fld }
        : null;
    };
    const bad = parsed.fields.find((x) => !known.has(x) && !rel(x));
    if (bad) return this.err("INVALID_FIELD", `No such column '${bad}' on entity '${parsed.from}'.`);
    if (parsed.order && !known.has(parsed.order.field))
      return this.err("INVALID_FIELD", `No such column '${parsed.order.field}' on entity '${parsed.from}'.`);
    let hits = [...table.values()].filter(parsed.where);
    const o = parsed.order;
    if (o) {
      hits = hits.sort((a, b) => {
        const x = a[o.field] ?? null;
        const y = b[o.field] ?? null;
        if (x === null || y === null) return x === y ? 0 : (x === null) === o.nullsLast ? 1 : -1;
        const c = String(x) < String(y) ? -1 : String(x) > String(y) ? 1 : 0;
        return o.desc ? -c : c;
      });
    }
    const plain = parsed.fields.filter((x) => !x.includes("."));
    const rels = parsed.fields.map(rel).filter((x): x is { r: string; fld: string } => Boolean(x));
    const rows = hits.slice(0, parsed.limit).map((rec) => {
      const out = this.project(parsed.from, rec, plain);
      for (const { r, fld } of rels) {
        const user = this.records.User!.get(String(rec[`${r}Id`] ?? ""));
        if (!user) out[r] = null;
        else {
          const cur = (out[r] as Record<string, unknown> | null | undefined) ?? {
            attributes: { type: "User", url: `/services/data/v62.0/sobjects/User/${user.Id}` },
          };
          cur[fld] = user[fld] ?? null;
          out[r] = cur;
        }
      }
      return out;
    });
    return { status: 200, body: { totalSize: rows.length, done: true, records: rows } };
  }

  /** field validation as the REST API does it; returns the error list (empty = ok) */
  private validate(obj: string, body: Record<string, unknown>, creating: boolean): any[] {
    const defs = new Map(this.schema[obj]!.fields.map((x) => [x.name, x]));
    const errs: any[] = [];
    for (const [k, v] of Object.entries(body)) {
      if (k === "attributes") continue;
      const d = defs.get(k);
      if (!d) {
        errs.push({
          message: `No such column '${k}' on sobject of type ${obj}`,
          errorCode: "INVALID_FIELD",
          fields: [],
        });
        continue;
      }
      if (creating ? !d.createable : !d.updateable)
        errs.push({
          message: `Unable to create/update fields: ${k}. Please check the security settings of this field.`,
          errorCode: "INVALID_FIELD_FOR_INSERT_UPDATE",
          fields: [k],
        });
      else if (v === null || v === "") continue;
      else if (d.type === "email" && !EMAIL_RE.test(String(v)))
        errs.push({ message: `Email: invalid email address: ${v}`, errorCode: "INVALID_EMAIL_ADDRESS", fields: [k] });
      else if (d.length && d.type !== "textarea" && String(v).length > d.length)
        errs.push({
          message: `${k}: data value too large: ${String(v).slice(0, 20)}... (max length=${d.length})`,
          errorCode: "STRING_TOO_LONG",
          fields: [k],
        });
      else if (d.type === "picklist" && d.restricted && !(d.picklist ?? []).includes(String(v)))
        errs.push({
          message: `${k}: bad value for restricted picklist field: ${v}`,
          errorCode: "INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST",
          fields: [k],
        });
      else if ((d.type === "int" || d.type === "currency" || d.type === "double") && Number.isNaN(Number(v)))
        errs.push({
          message: `${k}: value not of required type: ${v}`,
          errorCode: "INVALID_TYPE_ON_FIELD_IN_RECORD",
          fields: [k],
        });
      else if (d.type === "reference" && d.reference && !String(v).startsWith("@{")) {
        const target = d.reference.find((t) => this.records[t]?.has(String(v)));
        if (!target && !d.reference.includes("User"))
          errs.push({ message: `${k}: id value of incorrect type: ${v}`, errorCode: "MALFORMED_ID", fields: [k] });
      }
    }
    if (creating) {
      const missing = [...defs.values()]
        .filter(
          (d) =>
            d.createable &&
            !d.nillable &&
            !d.defaultedOnCreate &&
            d.type !== "boolean" &&
            (body[d.name] === undefined || body[d.name] === null || body[d.name] === ""),
        )
        .map((d) => d.name);
      if (missing.length)
        errs.push({
          message: `Required fields are missing: [${missing.join(", ")}]`,
          errorCode: "REQUIRED_FIELD_MISSING",
          fields: missing,
        });
    }
    if (obj === "Task" && body.WhatId && String(body.WhoId ?? "").startsWith("00Q"))
      errs.push({
        message: "When the WhoId is a lead, the WhatId must be empty.",
        errorCode: "FIELD_INTEGRITY_EXCEPTION",
        fields: ["WhatId"],
      });
    return errs;
  }

  private duplicates(obj: string, body: Record<string, unknown>, selfId?: string, allowSave = false): any[] {
    const mode = this.duplicateRules[obj] ?? "off";
    if (mode === "off" || (mode === "alert" && allowSave)) return [];
    const hits = [...this.records[obj]!.values()].filter((rec) => {
      if (rec.Id === selfId) return false;
      if (obj === "Account") return Boolean(body.Name && ieq(rec.Name, body.Name));
      if (body.Email && ieq(rec.Email, body.Email)) return true;
      // a phone rule, like many orgs add to the standard rules
      if (body.Phone && ieq(rec.Phone, body.Phone)) return true;
      return Boolean(
        body.LastName &&
        body.FirstName &&
        ieq(rec.LastName, body.LastName) &&
        ieq(rec.FirstName, body.FirstName) &&
        (obj !== "Lead" || ieq(rec.Company, body.Company)),
      );
    });
    if (!hits.length) return [];
    return [
      {
        message: "Use one of these records?",
        errorCode: "DUPLICATES_DETECTED",
        fields: [],
        duplicateResult: {
          allowSave: mode === "alert",
          duplicateRule: `Standard_${obj}_Duplicate_Rule`,
          duplicateRuleEntityType: obj,
          errorMessage: "You're creating a duplicate record. We recommend you use an existing record instead.",
          matchResults: [
            {
              entityType: obj,
              errors: [],
              matchEngine: "FuzzyMatchEngine",
              matchRecords: hits.map((h) => ({
                additionalInformation: [],
                fieldDiffs: [],
                matchConfidence: body.Email && ieq(h.Email, body.Email) ? 100 : 88,
                record: { attributes: { type: obj, url: `/services/data/v62.0/sobjects/${obj}/${h.Id}` }, Id: h.Id },
              })),
              rule: `Standard_${obj}_Match_Rule_v1_1`,
              size: hits.length,
              success: true,
            },
          ],
        },
      },
    ];
  }

  private newId(obj: string) {
    return `${this.schema[obj]!.prefix}${String(this.nextId++).padStart(12, "0")}AAA`;
  }

  private doInsert(
    obj: string,
    body: Record<string, unknown>,
    headers?: Headers,
  ): { ok: true; rec: Rec } | { ok: false; errors: any[] } {
    const { attributes: _a, ...fields } = body;
    const errs = this.validate(obj, fields, true);
    if (errs.length) return { ok: false, errors: errs };
    for (const d of this.schema[obj]!.fields.filter((x) => x.unique && fields[x.name])) {
      const holder = [...this.records[obj]!.values()].find((r) => ieq(r[d.name], fields[d.name]));
      if (holder)
        return {
          ok: false,
          errors: [
            {
              message: `duplicate value found: ${d.name} duplicates value on record with id: ${holder.Id}`,
              errorCode: "DUPLICATE_VALUE",
              fields: [d.name],
            },
          ],
        };
    }
    const dups = this.duplicates(
      obj,
      fields,
      undefined,
      (headers?.get("sforce-duplicate-rule-header") ?? "").includes("allowSave=true"),
    );
    if (dups.length) return { ok: false, errors: dups };
    const rec: Rec = {
      ...fields,
      Id: this.newId(obj),
      CreatedDate: new Date().toISOString(),
      ...(obj === "Lead" ? { IsConverted: false, Status: fields.Status ?? "Open - Not Contacted" } : {}),
      ...(obj === "Task" ? { Status: fields.Status ?? "Not Started" } : {}),
    };
    this.records[obj]!.set(rec.Id, rec);
    return { ok: true, rec };
  }

  private insert(obj: string, body: Record<string, unknown>, headers: Headers): SimResponse {
    const r = this.doInsert(obj, body, headers);
    return r.ok ? { status: 201, body: { id: r.rec.Id, success: true, errors: [] } } : { status: 400, body: r.errors };
  }

  /** convert a Lead (it then disappears from IsConverted = false searches) */
  convertLead(id: string) {
    const l = this.records.Lead!.get(id);
    if (l) Object.assign(l, { IsConverted: true, Status: "Closed - Converted" });
  }

  private patch(obj: string, rec: Rec, body: Record<string, unknown>, headers?: Headers): SimResponse {
    const errs = this.validate(obj, body, false);
    if (errs.length) return { status: 400, body: errs };
    const dups = this.duplicates(
      obj,
      { ...rec, ...body },
      rec.Id,
      (headers?.get("sforce-duplicate-rule-header") ?? "").includes("allowSave=true"),
    );
    if (dups.length) return { status: 400, body: dups };
    Object.assign(rec, body);
    return { status: 204 };
  }

  private upsert(
    obj: string,
    field: string,
    value: string,
    body: Record<string, unknown>,
    headers: Headers,
  ): SimResponse {
    const d = this.schema[obj]!.fields.find((x) => x.name === field);
    if (!d?.externalId)
      return this.err("NOT_FOUND", `Provided external ID field does not exist or is not accessible: ${field}`, [], 404);
    const hits = [...this.records[obj]!.values()].filter((r) => ieq(r[field], value));
    if (hits.length > 1) return { status: 300, body: hits.map((h) => `/services/data/v62.0/sobjects/${obj}/${h.Id}`) };
    if (hits[0]) {
      const res = this.patch(obj, hits[0], body, headers);
      return res.status === 204
        ? { status: 200, body: { id: hits[0].Id, success: true, errors: [], created: false } }
        : res;
    }
    const r = this.doInsert(obj, { ...body, [field]: value }, headers);
    return r.ok
      ? { status: 201, body: { id: r.rec.Id, success: true, errors: [], created: true } }
      : { status: 400, body: r.errors };
  }

  private composite(r: SimRequest): SimResponse {
    const subs: any[] = r.body?.compositeRequest ?? [];
    if (subs.length > 25) return this.err("INVALID_BATCH_REQUEST", "a composite request may hold up to 25 subrequests");
    const allOrNone = Boolean(r.body?.allOrNone);
    const snapshot = allOrNone
      ? Object.fromEntries(
          Object.entries(this.records).map(([k, v]) => [k, new Map([...v].map(([id, rec]) => [id, { ...rec }]))]),
        )
      : null;
    const refs = new Map<string, string>();
    const out: any[] = [];
    let failed = false;
    for (const s of subs) {
      if (failed && allOrNone) {
        out.push({
          body: [
            {
              errorCode: "PROCESSING_HALTED",
              message: "The transaction was rolled back since another operation in the same transaction failed.",
            },
          ],
          httpHeaders: {},
          httpStatusCode: 400,
          referenceId: s.referenceId,
        });
        continue;
      }
      const body = JSON.parse(
        JSON.stringify(s.body ?? {}).replace(/@\{(\w+)\.id\}/g, (_m, ref) => refs.get(ref) ?? "UNRESOLVED"),
      );
      const path = String(s.url).replace(/^\/services\/data\/v[\d.]+/, "");
      const seg = path.split("/").filter(Boolean);
      let res: SimResponse;
      if (s.method === "POST" && seg.length === 2) res = this.insert(seg[1]!, body, new Headers(s.httpHeaders ?? {}));
      else if (s.method === "PATCH" && seg.length === 4)
        res = this.upsert(seg[1]!, seg[2]!, seg[3]!, body, new Headers(s.httpHeaders ?? {}));
      else res = this.err("INVALID_URL", `unsupported composite subrequest ${s.method} ${path}`);
      if (res.status >= 400) failed = true;
      else if ((res.body as any)?.id) refs.set(s.referenceId, (res.body as any).id);
      out.push({ body: res.body ?? null, httpHeaders: {}, httpStatusCode: res.status, referenceId: s.referenceId });
    }
    if (failed && snapshot) {
      for (const [k, v] of Object.entries(snapshot)) this.records[k] = v as Map<string, Rec>;
      // earlier successes are rolled back too and reported as such
      for (const o of out)
        if (o.httpStatusCode < 400)
          Object.assign(o, {
            httpStatusCode: 400,
            body: [
              {
                errorCode: "PROCESSING_HALTED",
                message: "The transaction was rolled back since another operation in the same transaction failed.",
              },
            ],
          });
    }
    return { status: 200, body: { compositeResponse: out } };
  }

  private collections(r: SimRequest, obj?: string, extField?: string): SimResponse {
    const records: any[] = r.body?.records ?? [];
    if (records.length > 200) return this.err("EXCEEDED_ID_LIMIT", "record limit exceeded. Cannot exceed 200 records");
    const res = records.map((rec) => {
      const type = obj ?? rec.attributes?.type;
      if (!this.schema[type])
        return {
          success: false,
          errors: [{ statusCode: "INVALID_TYPE", message: `unknown type ${type}`, fields: [] }],
        };
      if (r.method === "POST") {
        const x = this.doInsert(type, rec, r.headers);
        return x.ok
          ? { id: x.rec.Id, success: true, errors: [] }
          : {
              success: false,
              errors: x.errors.map((e) => ({ statusCode: e.errorCode, message: e.message, fields: e.fields })),
            };
      }
      if (r.method === "PATCH" && extField) {
        const { attributes: _a, ...body } = rec;
        const value = String(body[extField] ?? "");
        delete body[extField];
        const x = this.upsert(type, extField, value, body, r.headers);
        return x.status < 300
          ? { id: (x.body as any).id, success: true, errors: [], created: x.status === 201 }
          : {
              success: false,
              errors: (x.body as any[]).map((e) => ({ statusCode: e.errorCode, message: e.message, fields: e.fields })),
            };
      }
      if (r.method === "PATCH") {
        const cur = this.records[type]!.get(rec.id);
        if (!cur)
          return {
            success: false,
            errors: [{ statusCode: "ENTITY_IS_DELETED", message: "entity is deleted", fields: [] }],
          };
        const { attributes: _a, id: _id, ...body } = rec;
        const x = this.patch(type, cur, body);
        return x.status === 204
          ? { id: cur.Id, success: true, errors: [] }
          : {
              success: false,
              errors: (x.body as any[]).map((e) => ({ statusCode: e.errorCode, message: e.message, fields: e.fields })),
            };
      }
      return {
        success: false,
        errors: [{ statusCode: "METHOD_NOT_ALLOWED", message: "method not allowed", fields: [] }],
      };
    });
    return { status: 200, body: res };
  }
}
