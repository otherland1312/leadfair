// The Salesforce CrmConnector (REST API, Composite API, sObject Collections).
import {
  ConnectorError,
  HttpClient,
  createdId,
  er,
  type ActivityInput,
  type ActivityTarget,
  type AccountListQuery,
  type AccountQuery,
  type BatchOps,
  type BatchResult,
  type CrmAccount,
  type CrmOwner,
  type Clock,
  type CrmConnector,
  type DealInput,
  type NoteInput,
  type Fetch,
  type GraphNode,
  type RateLimiter,
  type RemoteField,
  type RemotePayload,
  type RemoteRecord,
  type RemoteRef,
  type RemoteSchema,
  type SearchQuery,
  type SearchSpec,
  type TokenProvider,
  type WriteOptions,
} from "@leadfair/connector-sdk";
import { SF_API_VERSION, assertSalesforceHost } from "./hosts.ts";
import { SALESFORCE_LIMITS } from "./templates.ts";
import {
  sfFieldType,
  soqlString,
  ident,
  ACCOUNT_FIELDS,
  websiteVariants,
  sfError,
  classify,
  rateSignal,
  clean,
} from "./format.ts";
import type { SfCompositeAnswer, SfDescribe, SfQueryResult, SfRecord, SfSaveResult } from "./format.ts";

export interface SalesforceOptions {
  tokens: TokenProvider;
  /** https://<my-domain>.my.salesforce.com (from the OAuth token response) */
  instanceUrl: string | (() => Promise<string>);
  apiVersion?: string;
  fetch?: Fetch;
  limiter?: RateLimiter;
  clock?: Clock;
  timeoutMs?: number;
}

export class SalesforceConnector implements CrmConnector {
  readonly kind = "salesforce" as const;
  readonly http: HttpClient;
  private readonly v: string;
  constructor(o: SalesforceOptions) {
    this.v = o.apiVersion ?? SF_API_VERSION;
    const base = o.instanceUrl;
    this.http = new HttpClient({
      name: "salesforce",
      // checked on every call: a stored or refreshed instance URL never sends the token elsewhere
      base: async () => assertSalesforceHost(typeof base === "string" ? base : await base()),
      tokens: o.tokens,
      ...(o.fetch ? { fetch: o.fetch } : {}),
      ...(o.limiter ? { limiter: o.limiter } : {}),
      ...(o.clock ? { clock: o.clock } : {}),
      ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
      classify,
      onResponse: rateSignal,
    });
  }
  private p(path: string) {
    return `/services/data/${this.v}${path}`;
  }

  limits() {
    return SALESFORCE_LIMITS;
  }

  async describe(objects: readonly string[]): Promise<RemoteSchema> {
    const out: RemoteSchema = { objects: [], fetchedAt: new Date().toISOString() };
    for (const o of objects) {
      const r = await this.http.request<SfDescribe>({ method: "GET", path: this.p(`/sobjects/${ident(o)}/describe`) });
      const fields: RemoteField[] = (r.json?.fields ?? []).map((f): RemoteField => {
        const type = sfFieldType(f.type);
        const picks = (f.picklistValues ?? []).filter((x) => x.active).map((x) => String(x.value));
        return {
          name: f.name,
          label: f.label,
          type,
          rawType: f.type,
          required: Boolean(f.createable && !f.nillable && !f.defaultedOnCreate && f.type !== "boolean"),
          createable: Boolean(f.createable),
          updateable: Boolean(f.updateable),
          ...(f.length ? { length: f.length } : {}),
          ...(picks.length ? { picklist: picks, restricted: Boolean(f.restrictedPicklist) } : {}),
          ...(f.externalId ? { externalId: true } : {}),
          ...(f.unique ? { unique: true } : {}),
        };
      });
      out.objects.push({ name: r.json?.name ?? o, label: r.json?.label ?? o, fields });
    }
    return out;
  }

  async query(soql: string): Promise<SfRecord[]> {
    const r = await this.http.request<SfQueryResult>({ method: "GET", path: this.p("/query"), query: { q: soql } });
    return r.json?.records ?? [];
  }

  private where(object: string, q: SearchQuery, spec: SearchSpec): string[] {
    const mf = spec.matchFields;
    const c: string[] = [];
    if (q.externalId && spec.externalIdField) c.push(`${ident(spec.externalIdField)} = ${soqlString(q.externalId)}`);
    if (q.email && mf.email) c.push(`${ident(mf.email)} = ${soqlString(q.email.trim().toLowerCase())}`);
    // the first word of a company or name, for a prefix LIKE; blank input adds no condition (LIKE '%' matches all)
    const prefix = (s?: string) => {
      const t = s?.trim().split(/\s+/)[0] ?? "";
      return t ? `${soqlString(t, true).slice(0, -1)}%'` : "";
    };
    const company = prefix(q.company);
    const name = prefix(q.name);
    if (q.lastName && mf.lastName) {
      const last = `${ident(mf.lastName)} = ${soqlString(q.lastName.trim())}`;
      if (company && mf.company) c.push(`(${last} AND ${ident(mf.company)} LIKE ${company})`);
      if (q.firstName && mf.firstName)
        c.push(`(${last} AND ${ident(mf.firstName)} = ${soqlString(q.firstName.trim())})`);
    }
    // catches last-name typos at the same company; the scorer decides
    if (q.firstName && mf.firstName && company && mf.company) {
      c.push(`(${ident(mf.firstName)} = ${soqlString(q.firstName.trim())} AND ${ident(mf.company)} LIKE ${company})`);
    }
    if (name && mf.name) c.push(`${ident(mf.name)} LIKE ${name}`);
    if (q.domain && mf.domain) c.push(`${ident(mf.domain)} LIKE '%${soqlString(q.domain, true).slice(1, -1)}%'`);
    void object;
    return c;
  }

  async search(object: string, q: SearchQuery, spec: SearchSpec): Promise<RemoteRecord[]> {
    const conds = this.where(object, q, spec);
    if (!conds.length) return [];
    const fields = [...new Set(["Id", ...spec.fields])].map(ident).join(", ");
    const converted = object === "Lead" ? " AND IsConverted = false" : "";
    const rows = await this.query(
      `SELECT ${fields} FROM ${ident(object)} WHERE (${conds.join(" OR ")})${converted} LIMIT ${Math.min(q.limit ?? 20, 200)}`,
    );
    return rows.map((r) => ({ object, id: r.Id, fields: clean(r) }));
  }

  async get(object: string, id: string, fields: readonly string[]): Promise<RemoteRecord | null> {
    try {
      const r = await this.http.request<SfRecord>({
        method: "GET",
        path: this.p(`/sobjects/${ident(object)}/${encodeURIComponent(id)}`),
        query: { fields: [...new Set(["Id", ...fields])].join(",") },
      });
      return { object, id: r.json?.Id ?? id, fields: clean(r.json) };
    } catch (e) {
      if (e instanceof ConnectorError && (e.status === 404 || e.code === "ENTITY_IS_DELETED")) return null;
      throw e;
    }
  }

  private dupHeader(o?: WriteOptions): Record<string, string> {
    return o?.allowDuplicate ? { "sforce-duplicate-rule-header": "allowSave=true" } : {};
  }

  async create(object: string, fields: RemotePayload, opts: WriteOptions = {}): Promise<RemoteRef> {
    // a create is always a plain insert, never an upsert: an existing record with our
    // external id is rejected by the unique field (DUPLICATE_VALUE) and then complemented, not overwritten
    const body = { ...fields, ...(opts.externalId ? { [ident(opts.externalId.field)]: opts.externalId.value } : {}) };
    const r = await this.http.request<SfSaveResult>({
      method: "POST",
      path: this.p(`/sobjects/${ident(object)}`),
      json: body,
      headers: this.dupHeader(opts),
    });
    return { object, id: createdId(r.json, `salesforce create ${object}`) };
  }

  async update(object: string, id: string, fields: RemotePayload) {
    if (!Object.keys(fields).length) return;
    await this.http.request({
      method: "PATCH",
      path: this.p(`/sobjects/${ident(object)}/${encodeURIComponent(id)}`),
      json: fields,
    });
  }

  parentField(object: string): string | null {
    return object === "Contact" ? "AccountId" : null;
  }

  // @relation(US-206-AC2, scope=range_start)
  /** Lead mode has no organization object in the mapping; a person-less conversation is matched on Accounts */
  accountLookup() {
    return {
      object: "Account",
      fields: [
        { target: "Name", source: "contact.company", required: true },
        { target: "Website", source: "contact.website" },
      ],
    };
  }
  // @relation(US-206-AC2, scope=range_end)

  private taskBody(on: ActivityTarget, a: ActivityInput) {
    return {
      Subject: a.subject.slice(0, 255),
      Description: a.body.slice(0, 32_000),
      ...(on.person ? { WhoId: on.person.id } : {}),
      // @relation(US-206-AC2, scope=range_start)
      // WhatId cannot be set when WhoId is a Lead; without a person the Task lies on the Account only
      ...(on.organization && (!on.person || on.person.object === "Contact") ? { WhatId: on.organization.id } : {}),
      // @relation(US-206-AC2, scope=range_end)
      ActivityDate: a.at.slice(0, 10),
      Status: "Completed",
      Priority: "Normal",
      ...(a.externalId ? { [a.externalId.field]: a.externalId.value } : {}),
    };
  }

  async createActivity(on: ActivityTarget, a: ActivityInput, object = "Task"): Promise<RemoteRef> {
    const r = await this.http.request<SfSaveResult>({
      method: "POST",
      path: this.p(`/sobjects/${ident(object)}`),
      json: this.taskBody(on, a),
    });
    return { object, id: createdId(r.json, `salesforce create ${object}`) };
  }

  async findActivity(
    on: ActivityTarget,
    marker: string,
    object = "Task",
    externalId?: { field: string; value: string },
  ): Promise<RemoteRef | null> {
    if (externalId) {
      const byExt = await this.query(
        `SELECT Id FROM ${ident(object)} WHERE ${ident(externalId.field)} = ${soqlString(externalId.value)} LIMIT 1`,
      );
      if (byExt[0]) return { object, id: byExt[0].Id };
    }
    const anchor = on.person
      ? `WhoId = ${soqlString(on.person.id)}`
      : on.organization
        ? `WhatId = ${soqlString(on.organization.id)} AND WhoId = NULL`
        : null;
    if (!anchor) return null;
    const rows = await this.query(
      `SELECT Id FROM ${ident(object)} WHERE ${anchor} AND Subject LIKE '%${soqlString(marker, true).slice(1, -1)}%' LIMIT 1`,
    );
    return rows[0] ? { object, id: rows[0].Id } : null;
  }

  // ---------------------------------------------------------------- write model
  async updateActivity(ref: RemoteRef, a: ActivityInput) {
    await this.update(ref.object, ref.id, { Subject: a.subject.slice(0, 255), Description: a.body.slice(0, 32_000) });
  }

  // @relation(US-210a-AC5, scope=range_start)
  /** One classic Note per note entry; the title carries author, time and the marker */
  private noteBody(n: NoteInput) {
    const head = `${n.author} · ${n.at.slice(0, 16).replace("T", " ")}${n.edited ? " (edited)" : ""}`;
    return { Title: `${head.slice(0, 80 - n.marker.length - 3)} [${n.marker}]`, Body: n.body.slice(0, 32_000) };
  }
  // @relation(US-210a-AC5, scope=range_end)
  async createNote(on: ActivityTarget, n: NoteInput): Promise<RemoteRef> {
    const parent = on.person ?? on.organization;
    if (!parent) throw new ConnectorError("a note needs a parent record", false, 400, { code: "NO_PARENT" });
    const r = await this.http.request<SfSaveResult>({
      method: "POST",
      path: this.p("/sobjects/Note"),
      json: { ParentId: parent.id, ...this.noteBody(n) },
    });
    return { object: "Note", id: createdId(r.json, "salesforce create Note") };
  }
  async findNote(on: ActivityTarget, marker: string): Promise<RemoteRef | null> {
    const parent = on.person ?? on.organization;
    if (!parent) return null;
    const rows = await this.query(
      `SELECT Id FROM Note WHERE ParentId = ${soqlString(parent.id)} AND Title LIKE '%${soqlString(marker, true).slice(1, -1)}%' LIMIT 1`,
    );
    return rows[0] ? { object: "Note", id: rows[0].Id } : null;
  }
  async updateNote(ref: RemoteRef, n: NoteInput) {
    await this.update("Note", ref.id, this.noteBody(n));
  }
  async deleteNote(ref: RemoteRef) {
    await this.archive("Note", ref.id);
  }

  /** One Opportunity per person and intention (Contact + Account mode), the marker in its name */
  async createDeal(on: ActivityTarget, d: DealInput, object = "Opportunity"): Promise<RemoteRef> {
    const close = new Date(Date.parse(d.at) + 30 * 86_400_000).toISOString().slice(0, 10);
    const body = {
      StageName: "Prospecting",
      CloseDate: close,
      ...d.fields,
      Name: `${d.name.slice(0, 120 - d.marker.length - 3)} [${d.marker}]`,
      ...(on.organization ? { AccountId: on.organization.id } : {}),
    };
    const r = await this.http.request<SfSaveResult>({
      method: "POST",
      path: this.p(`/sobjects/${ident(object)}`),
      json: body,
    });
    return { object, id: createdId(r.json, `salesforce create ${object}`) };
  }
  async findDeal(on: ActivityTarget, marker: string, object = "Opportunity"): Promise<RemoteRef | null> {
    const scope = on.organization ? `AccountId = ${soqlString(on.organization.id)} AND ` : "";
    const rows = await this.query(
      `SELECT Id FROM ${ident(object)} WHERE ${scope}Name LIKE '%${soqlString(marker, true).slice(1, -1)}%' LIMIT 1`,
    );
    return rows[0] ? { object, id: rows[0].Id } : null;
  }

  // ----------: account recognition (read only) ----------

  // @relation(US-210, scope=range_start)
  private accountSelect(extra: readonly string[]) {
    return [...new Set([...ACCOUNT_FIELDS, ...extra])].map(ident).join(", ");
  }
  // @relation(US-210, scope=range_end)

  private toAccount(x: any, extra: readonly string[]): CrmAccount {
    const owner =
      x.Owner && x.OwnerId
        ? {
            id: String(x.OwnerId),
            name: x.Owner.Name ? String(x.Owner.Name) : null,
            email: x.Owner.Email ? String(x.Owner.Email) : null,
          }
        : null;
    return {
      id: String(x.Id),
      object: "Account",
      name: String(x.Name ?? "").trim(),
      domain: er.websiteHost(x.Website),
      ownerId: x.OwnerId ? String(x.OwnerId) : null,
      lastActivityAt: er.isoTime(x.LastActivityDate) ?? er.isoTime(x.LastModifiedDate),
      owner,
      city: x.BillingCity ? String(x.BillingCity).trim() : null,
      postcode: x.BillingPostalCode ? String(x.BillingPostalCode).trim() : null,
      fields: Object.fromEntries(extra.map((k) => [k, (x[k] ?? null) as RemotePayload[string]])),
    };
  }

  async findAccounts(q: AccountQuery): Promise<CrmAccount[]> {
    const c: string[] = [];
    const domain = er.websiteHost(q.domain);
    // an indexable Website IN (the usual spellings of the domain), no leading wildcard
    if (domain) {
      c.push(
        `Website IN (${websiteVariants(domain)
          .map((v) => soqlString(v))
          .join(", ")})`,
      );
      // with a path ("https://www.muster.example/de"): prefix LIKEs, still without a leading wildcard
      for (const pre of ["", "http://", "https://"])
        for (const host of [domain, `www.${domain}`])
          c.push(`Website LIKE ${soqlString(`${pre}${host}/`, true).slice(0, -1)}%'`);
    }
    // the name's first word and its significant word as prefixes ("Dr. Oetker" -> Dr% or Oetker%), most recent first
    const first =
      String(q.name ?? "")
        .trim()
        .split(/[\s,.;&/()-]+/)
        .find((t) => t.length >= 2) ?? null;
    const token = er.companyNameToken(q.name);
    for (const t of new Set([token, first].filter((x): x is string => !!x)))
      c.push(`Name LIKE ${soqlString(t, true).slice(0, -1)}%'`);
    if (!c.length) return [];
    const extra = q.fields ?? [];
    const limit = Math.min(Math.max(q.limit ?? 10, 1), 50);
    const rows = await this.query(
      `SELECT ${this.accountSelect(extra)} FROM Account WHERE (${c.join(" OR ")}) ORDER BY LastActivityDate DESC NULLS LAST LIMIT ${limit * 2}`,
    );
    return rows
      .map((x) => this.toAccount(x, extra))
      .filter((a) => !domain || a.domain === domain || q.name)
      .slice(0, limit);
  }

  async listAccounts(q: AccountListQuery): Promise<CrmAccount[]> {
    const max = Math.min(Math.max(q.limit, 1), 1000);
    const extra = q.fields ?? [];
    const where = q.where ? `${ident(q.where.field)} = ${soqlString(q.where.value)}` : "OwnerId != NULL";
    // one batch: the REST query returns up to 2000 records before paging (nextRecordsUrl), max here is 1000
    const rows = await this.query(
      `SELECT ${this.accountSelect(extra)} FROM Account WHERE ${where} ORDER BY LastActivityDate DESC NULLS LAST LIMIT ${max}`,
    );
    return rows.map((x) => this.toAccount(x, extra));
  }

  /** the Account fields for the key-account field picker (label, type, picklist values) */
  async accountFields(): Promise<RemoteField[]> {
    return (await this.describe(["Account"])).objects[0]?.fields ?? [];
  }

  async getOwners(ids: readonly string[]): Promise<CrmOwner[]> {
    const want = [...new Set(ids)].filter((x) => /^[A-Za-z0-9]{15,18}$/.test(x));
    const byId = new Map<string, CrmOwner>();
    for (let i = 0; i < want.length; i += 200) {
      const chunk = want.slice(i, i + 200);
      const rows = await this.query(
        `SELECT Id, Name, Email FROM User WHERE Id IN (${chunk.map((x) => soqlString(x)).join(", ")})`,
      );
      for (const r of rows)
        byId.set(String(r.Id), {
          id: String(r.Id),
          name: r.Name ? String(r.Name) : null,
          email: r.Email ? String(r.Email) : null,
        });
    }
    return [...new Set(ids)].map((id) => byId.get(id)).filter((o): o is CrmOwner => Boolean(o));
  }

  private readonly owners = new Map<string, { id: string | null; at: number }>();
  /** routing: the active Salesforce user with this e-mail; cached for 10 minutes */
  async findOwner(email: string): Promise<string | null> {
    const k = email.trim().toLowerCase();
    const hit = this.owners.get(k);
    if (hit && Date.now() - hit.at < 600_000) return hit.id;
    const rows = await this.query(`SELECT Id FROM User WHERE Email = ${soqlString(k)} AND IsActive = TRUE LIMIT 1`);
    const id = rows[0]?.Id ? String(rows[0].Id) : null;
    this.owners.set(k, { id, at: Date.now() });
    return id;
  }

  async archive(object: string, id: string) {
    try {
      await this.http.request({
        method: "DELETE",
        path: this.p(`/sobjects/${ident(object)}/${encodeURIComponent(id)}`),
      });
    } catch (e) {
      if (!(e instanceof ConnectorError && (e.status === 404 || e.code === "ENTITY_IS_DELETED"))) throw e;
    }
  }

  /** Composite API: organization -> person -> Task in one request, allOrNone. */
  async createGraph(
    nodes: readonly GraphNode[],
    activity?: { object: string; input: ActivityInput; personRef: string; organizationRef?: string },
  ): Promise<Record<string, RemoteRef>> {
    const sub: any[] = nodes.map((n) => {
      const body: RemotePayload = { ...n.fields };
      const pf = this.parentField(n.object);
      if (n.parentRef && pf) body[pf] = `@{${n.parentRef}.id}`;
      if (n.opts?.externalId) body[ident(n.opts.externalId.field)] = n.opts.externalId.value;
      return { method: "POST", url: this.p(`/sobjects/${ident(n.object)}`), referenceId: n.ref, body };
    });
    if (activity) {
      const person = nodes.find((n) => n.ref === activity.personRef)!;
      const body = this.taskBody(
        {
          person: { object: person.object, id: `@{${activity.personRef}.id}` },
          ...(activity.organizationRef
            ? { organization: { object: "Account", id: `@{${activity.organizationRef}.id}` } }
            : {}),
        },
        activity.input,
      );
      sub.push({ method: "POST", url: this.p(`/sobjects/${ident(activity.object)}`), referenceId: "activity", body });
    }
    const r = await this.http.request<SfCompositeAnswer>({
      method: "POST",
      path: this.p("/composite"),
      json: { allOrNone: true, compositeRequest: sub },
    });
    const res = r.json?.compositeResponse ?? [];
    const failed = res.filter((x) => x.httpStatusCode >= 400);
    if (failed.length) {
      // the real cause; the others report PROCESSING_HALTED
      const cause =
        failed.find((x) => !(x.body ?? []).every((e: any) => e.errorCode === "PROCESSING_HALTED")) ?? failed[0];
      const causeObject =
        cause.referenceId === "activity" ? activity?.object : nodes.find((n) => n.ref === cause.referenceId)?.object;
      throw sfError(
        `salesforce composite ${cause.referenceId} -> ${cause.httpStatusCode}`,
        cause.httpStatusCode,
        cause.body,
        undefined,
        causeObject,
      );
    }
    const out: Record<string, RemoteRef> = {};
    for (const x of res) {
      const obj = x.referenceId === "activity" ? activity!.object : nodes.find((n) => n.ref === x.referenceId)!.object;
      out[x.referenceId] = { object: obj, id: x.body.id };
    }
    return out;
  }

  readonly batch: BatchOps = {
    maxBatch: 200,
    searchByEmail: async (object, emails, spec) => {
      const out = new Map<string, RemoteRecord[]>();
      const ef = spec.matchFields.email;
      if (!ef) return out;
      const fields = [...new Set(["Id", ef, ...spec.fields])].map(ident).join(", ");
      for (let i = 0; i < emails.length; i += 100) {
        const chunk = emails.slice(i, i + 100);
        const rows = await this.query(
          `SELECT ${fields} FROM ${ident(object)} WHERE ${ident(ef)} IN (${chunk.map((e) => soqlString(e.toLowerCase())).join(", ")})${object === "Lead" ? " AND IsConverted = false" : ""} LIMIT 2000`,
        );
        for (const r of rows) {
          const e = String(r[ef] ?? "").toLowerCase();
          out.set(e, [...(out.get(e) ?? []), { object, id: r.Id, fields: clean(r) }]);
        }
      }
      return out;
    },
    createMany: async (object, items) => {
      // inserts only: an existing external id fails that one record, it is never overwritten
      const records = items.map((it) => ({
        attributes: { type: object },
        ...it.fields,
        ...(it.opts?.externalId ? { [ident(it.opts.externalId.field)]: it.opts.externalId.value } : {}),
      }));
      const r = await this.http.request<SfSaveResult[]>({
        method: "POST",
        path: this.p("/composite/sobjects"),
        json: { allOrNone: false, records },
      });
      const res = r.json ?? [];
      return items.map((_, i): BatchResult => {
        const x = res[i];
        if (x?.success && x.id) return { ok: true, ref: { object, id: x.id }, created: x.created !== false };
        return {
          ok: false,
          error: sfError(
            `salesforce collections ${object}[${i}]`,
            400,
            x?.errors ?? [{ errorCode: "MISSING_RESULT", message: "no result" }],
            undefined,
            object,
          ),
        };
      });
    },
    updateMany: async (object, items) => {
      const r = await this.http.request<SfSaveResult[]>({
        method: "PATCH",
        path: this.p("/composite/sobjects"),
        json: {
          allOrNone: false,
          records: items.map((it) => ({ attributes: { type: object }, id: it.id, ...it.fields })),
        },
      });
      const res = r.json ?? [];
      return items.map((it, i): BatchResult =>
        res[i]?.success
          ? { ok: true, ref: { object, id: it.id } }
          : { ok: false, error: sfError(`salesforce collections update ${object}[${i}]`, 400, res[i]?.errors ?? []) },
      );
    },
  };
}
