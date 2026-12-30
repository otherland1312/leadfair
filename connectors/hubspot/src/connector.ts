// The HubSpot CrmConnector (CRM v3/v4 API).
import {
  ConnectorError,
  HttpClient,
  createdId,
  er,
  type ActivityInput,
  type ActivityTarget,
  type BatchOps,
  type AccountListQuery,
  type AccountQuery,
  type BatchResult,
  type Clock,
  type CrmAccount,
  type CrmOwner,
  type DealInput,
  type NoteInput,
  type CrmConnector,
  type Fetch,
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
import {
  HUBSPOT_API,
  HUBSPOT_APP,
  EXTERNAL_ID_PROPERTY,
  ASSOC,
  CONVERSATION_PROPERTIES,
  HUBSPOT_LIMITS,
} from "./templates.ts";
import {
  obj,
  enc,
  ACCOUNT_PROPS,
  props,
  noteHtml,
  entryHtml,
  hubspotFieldType,
  classify,
  rateSignal,
  type HsAssociation,
  type HsObject,
  type HsOwner,
  type HsPage,
  type HsProperty,
} from "./format.ts";

/** assumed time until a new record is visible to CRM search (HubSpot does not document it) */
export const HUBSPOT_SEARCH_LAG_MS = 30_000;

export interface HubSpotOptions {
  tokens: TokenProvider;
  /** how long a fresh record may be missing from search results (default HUBSPOT_SEARCH_LAG_MS) */
  searchLagMs?: number;
  base?: string;
  fetch?: Fetch;
  limiter?: RateLimiter;
  clock?: Clock;
  timeoutMs?: number;
  // @relation(US-334, scope=range_start)
  /** HubSpot portal id (deep links) */
  portalId?: string | null;
  // @relation(US-334, scope=range_end)
  appBase?: string;
}

export class HubSpotConnector implements CrmConnector {
  readonly kind = "hubspot" as const;
  readonly http: HttpClient;
  private readonly lagMs: number;
  private readonly portalId: string | null;
  private readonly appBase: string;
  private readonly owners = new Map<string, { id: string | null; at: number }>();
  /** the portal's owners (users) by id, loaded in one paged read, cached for 10 minutes */
  private ownerDir: { at: number; byId: Map<string, CrmOwner> } | null = null;
  constructor(o: HubSpotOptions) {
    this.lagMs = o.searchLagMs ?? HUBSPOT_SEARCH_LAG_MS;
    this.portalId = o.portalId ?? null;
    this.appBase = o.appBase ?? HUBSPOT_APP;
    this.http = new HttpClient({
      name: "hubspot",
      base: o.base ?? HUBSPOT_API,
      tokens: o.tokens,
      ...(o.fetch ? { fetch: o.fetch } : {}),
      ...(o.limiter ? { limiter: o.limiter } : {}),
      ...(o.clock ? { clock: o.clock } : {}),
      ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
      classify,
      onResponse: rateSignal,
    });
  }

  limits() {
    return HUBSPOT_LIMITS;
  }

  /** consistent paths: GET by a unique property (leadfair_id, e-mail); everything else goes through the lagging search index */
  searchLagMs(object: string, q: SearchQuery, spec: SearchSpec): number {
    if (q.externalId && spec.externalIdField) return 0;
    if (object === "contacts" && q.email && spec.matchFields.email === "email") return 0;
    return this.lagMs;
  }

  async parentOf(person: RemoteRef, organizationObject: string): Promise<RemoteRef | null> {
    const a = await this.http.request<HsPage<HsAssociation>>({
      method: "GET",
      path: `/crm/v4/objects/${obj(person.object)}/${enc(person.id)}/associations/${obj(organizationObject)}`,
      query: { limit: 10 },
    });
    const first = (a.json?.results ?? [])[0];
    return first ? { object: organizationObject, id: String(first.toObjectId) } : null;
  }

  async describe(objects: readonly string[]): Promise<RemoteSchema> {
    const out: RemoteSchema = { objects: [], fetchedAt: new Date().toISOString() };
    for (const o of objects) {
      const r = await this.http.request<HsPage<HsProperty>>({
        method: "GET",
        path: `/crm/v3/properties/${obj(o)}`,
        query: { archived: "false" },
      });
      const fields: RemoteField[] = (r.json?.results ?? []).map((p: any): RemoteField => {
        const ro = Boolean(p.modificationMetadata?.readOnlyValue) || Boolean(p.calculated);
        return {
          name: p.name,
          label: p.label ?? p.name,
          type: hubspotFieldType(p),
          rawType: `${p.type}/${p.fieldType}`,
          required: false,
          createable: !ro,
          updateable: !ro,
          ...(Array.isArray(p.options) && p.options.length
            ? { picklist: p.options.filter((x: any) => !x.hidden).map((x: any) => String(x.value)), restricted: true }
            : {}),
          ...(p.hasUniqueValue ? { unique: true, externalId: true } : {}),
        };
      });
      out.objects.push({ name: o, label: o, fields });
    }
    return out;
  }

  /** Create the unique external-id property if missing (needs the schema-write scopes). */
  async ensureSchema(
    objects: readonly string[] = ["contacts", "companies"],
  ): Promise<{ object: string; status: "exists" | "created" | "forbidden" }[]> {
    const res: { object: string; status: "exists" | "created" | "forbidden" }[] = [];
    for (const o of objects) {
      try {
        await this.http.request({ method: "GET", path: `/crm/v3/properties/${obj(o)}/${EXTERNAL_ID_PROPERTY}` });
        res.push({ object: o, status: "exists" });
        continue;
      } catch (e) {
        if (!(e instanceof ConnectorError && e.status === 404)) throw e;
      }
      try {
        await this.http.request({
          method: "POST",
          path: `/crm/v3/properties/${obj(o)}`,
          json: {
            name: EXTERNAL_ID_PROPERTY,
            label: "leadfair id",
            type: "string",
            fieldType: "text",
            groupName: o === "companies" ? "companyinformation" : "contactinformation",
            hasUniqueValue: true,
            formField: false,
          },
        });
        res.push({ object: o, status: "created" });
      } catch (e) {
        if (e instanceof ConnectorError && (e.status === 403 || e.status === 401))
          res.push({ object: o, status: "forbidden" });
        else throw e;
      }
    }
    return res;
  }

  private toRecord(object: string, x: any): RemoteRecord {
    return { object, id: String(x.id), fields: { ...(x.properties ?? {}) } };
  }

  /** Consistent read by a unique property (not the search index). */
  private async getBy(
    object: string,
    value: string,
    idProperty: string,
    fields: readonly string[],
  ): Promise<RemoteRecord | null> {
    try {
      const r = await this.http.request<HsObject>({
        method: "GET",
        path: `/crm/v3/objects/${obj(object)}/${encodeURIComponent(value)}`,
        query: { idProperty, properties: fields.join(",") },
      });
      return this.toRecord(object, r.json);
    } catch (e) {
      if (e instanceof ConnectorError && e.status === 404) return null;
      throw e;
    }
  }

  async search(object: string, q: SearchQuery, spec: SearchSpec): Promise<RemoteRecord[]> {
    const mf = spec.matchFields;
    const found = new Map<string, RemoteRecord>();
    if (q.externalId && spec.externalIdField) {
      const r = await this.getBy(object, q.externalId, spec.externalIdField, spec.fields);
      if (r) found.set(r.id, r);
    }
    if (q.email && mf.email === "email" && object === "contacts") {
      const r = await this.getBy(object, q.email.trim().toLowerCase(), "email", spec.fields);
      // an e-mail hit is an identity anchor: no need to spend the (5/s) search quota on name variants
      if (r) return [...found.values(), ...(found.has(r.id) ? [] : [r])];
    }
    const groups: { propertyName: string; operator: string; value: string }[][] = [];
    const token = (s: string) => s.trim().split(/\s+/)[0]!;
    // blocking (SPEC-11): candidates for the scorer, which decides
    const eq = (p: string, v: string) => ({ propertyName: p, operator: "EQ", value: v.trim() });
    const tok = (p: string, v: string) => ({ propertyName: p, operator: "CONTAINS_TOKEN", value: token(v) });
    if (q.lastName && mf.lastName && q.company && mf.company)
      groups.push([eq(mf.lastName, q.lastName), tok(mf.company, q.company)]);
    if (q.lastName && mf.lastName && q.firstName && mf.firstName)
      groups.push([eq(mf.lastName, q.lastName), eq(mf.firstName, q.firstName)]);
    if (q.firstName && mf.firstName && q.company && mf.company)
      groups.push([eq(mf.firstName, q.firstName), tok(mf.company, q.company)]); // last-name typos
    if (q.lastName && mf.lastName && !q.firstName && !q.company) groups.push([eq(mf.lastName, q.lastName)]);
    if (q.name && mf.name) groups.push([{ propertyName: mf.name, operator: "CONTAINS_TOKEN", value: token(q.name) }]);
    if (q.domain && mf.domain) groups.push([{ propertyName: mf.domain, operator: "EQ", value: q.domain }]);
    if (q.email && mf.email && object !== "contacts")
      groups.push([{ propertyName: mf.email, operator: "EQ", value: q.email.trim().toLowerCase() }]);
    if (groups.length) {
      const r = await this.http.request<HsPage>({
        method: "POST",
        path: `/crm/v3/objects/${obj(object)}/search`,
        json: {
          filterGroups: groups.slice(0, 5).map((filters) => ({ filters })),
          properties: [...spec.fields],
          limit: Math.min(q.limit ?? 20, 100),
        },
        idempotent: true,
        bucket: "search",
      });
      for (const x of r.json?.results ?? [])
        if (!found.has(String(x.id))) found.set(String(x.id), this.toRecord(object, x));
    }
    return [...found.values()];
  }

  async get(object: string, id: string, fields: readonly string[]): Promise<RemoteRecord | null> {
    try {
      const r = await this.http.request<HsObject>({
        method: "GET",
        path: `/crm/v3/objects/${obj(object)}/${encodeURIComponent(id)}`,
        query: { properties: fields.join(",") },
      });
      return this.toRecord(object, r.json);
    } catch (e) {
      if (e instanceof ConnectorError && e.status === 404) return null;
      throw e;
    }
  }

  private assoc(parent?: RemoteRef) {
    return parent
      ? [
          {
            to: { id: parent.id },
            types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: ASSOC.contactToCompany }],
          },
        ]
      : undefined;
  }

  async create(object: string, fields: RemotePayload, opts: WriteOptions = {}): Promise<RemoteRef> {
    const properties = props({
      ...fields,
      ...(opts.externalId ? { [opts.externalId.field]: opts.externalId.value } : {}),
    });
    const associations = object === "contacts" ? this.assoc(opts.parent) : undefined;
    try {
      const r = await this.http.request<HsObject>({
        method: "POST",
        path: `/crm/v3/objects/${obj(object)}`,
        json: { properties, ...(associations ? { associations } : {}) },
      });
      return { object, id: createdId(r.json, `hubspot create ${object}`) };
    } catch (e) {
      // A unique-property conflict may come as 409 "Existing ID: n" or as a 400 validation error
      // without the id (both are reported): find the holder by a consistent read.
      if (
        e instanceof ConnectorError &&
        !e.duplicates.length &&
        opts.externalId &&
        (e.status === 409 ||
          (e.status === 400 && /unique|already (has|exists)|CONFLICTING_UNIQUE_VALUE/i.test(e.message)))
      ) {
        const holder = await this.getBy(object, opts.externalId.value, opts.externalId.field, [opts.externalId.field]);
        if (holder)
          throw new ConnectorError(e.message, false, 409, {
            code: "CONFLICT",
            details: e.details,
            duplicates: [{ object, id: holder.id, confidence: 100, rule: "unique property" }],
          });
      }
      throw e;
    }
  }

  async update(object: string, id: string, fields: RemotePayload, opts: Pick<WriteOptions, "parent"> = {}) {
    if (Object.keys(fields).length)
      await this.http.request({
        method: "PATCH",
        path: `/crm/v3/objects/${obj(object)}/${enc(id)}`,
        json: { properties: props(fields) },
      });
    if (opts.parent)
      await this.http.request({
        method: "PUT",
        path: `/crm/v4/objects/${obj(object)}/${enc(id)}/associations/default/${obj(opts.parent.object)}/${enc(opts.parent.id)}`,
      });
  }

  parentField(): string | null {
    return null;
  }

  // @relation(US-206-AC2, scope=range_start)
  /** A person-less conversation is matched on a company even when the mapping writes contacts only */
  accountLookup() {
    return {
      object: "companies",
      fields: [
        { target: "name", source: "contact.company", required: true },
        { target: "domain", source: "derived.domain" },
      ],
    };
  }
  // @relation(US-206-AC2, scope=range_end)

  async createActivity(on: ActivityTarget, a: ActivityInput, object = "notes"): Promise<RemoteRef> {
    const r = await this.http.request<HsObject>({
      method: "POST",
      path: `/crm/v3/objects/${obj(object)}`,
      json: { properties: { hs_timestamp: a.at, hs_note_body: noteHtml(a) }, associations: this.noteAssociations(on) },
    });
    return { object, id: createdId(r.json, `hubspot create ${object}`) };
  }

  async findActivity(on: ActivityTarget, marker: string, object = "notes"): Promise<RemoteRef | null> {
    // @relation(US-206-AC2, scope=range_start)
    // every associated note, page by page, newest last; read in chunks of 100. a
    // conversation without a person has its notes on the company only
    const anchor = on.person ?? on.organization;
    // @relation(US-206-AC2, scope=range_end)
    if (!anchor) return null;
    const ids: string[] = [];
    let after: string | undefined;
    for (let page = 0; page < 50; page++) {
      const a = await this.http.request<HsPage<HsAssociation>>({
        method: "GET",
        path: `/crm/v4/objects/${obj(anchor.object)}/${enc(anchor.id)}/associations/${obj(object)}`,
        query: { limit: 500, ...(after ? { after } : {}) },
      });
      ids.push(...(a.json?.results ?? []).map((x: any) => String(x.toObjectId)));
      after = a.json?.paging?.next?.after;
      if (!after) break;
    }
    for (let i = ids.length; i > 0; i -= 100) {
      const chunk = ids.slice(Math.max(0, i - 100), i);
      const r = await this.http.request<HsPage>({
        method: "POST",
        path: `/crm/v3/objects/${obj(object)}/batch/read`,
        json: { properties: ["hs_note_body"], inputs: chunk.map((id) => ({ id })) },
        idempotent: true,
      });
      const hit = (r.json?.results ?? []).find((x: any) => String(x.properties?.hs_note_body ?? "").includes(marker));
      if (hit) return { object, id: String(hit.id) };
    }
    return null;
  }

  // ---------------------------------------------------------------- write model
  async ensureConversationProperties(): Promise<{ name: string; status: "exists" | "created" | "forbidden" }[]> {
    const out: { name: string; status: "exists" | "created" | "forbidden" }[] = [];
    for (const p of CONVERSATION_PROPERTIES) {
      try {
        await this.http.request({ method: "GET", path: `/crm/v3/properties/contacts/${p.name}` });
        out.push({ name: p.name, status: "exists" });
        continue;
      } catch (e) {
        if (!(e instanceof ConnectorError && e.status === 404)) throw e;
      }
      try {
        const options =
          "options" in p
            ? p.options.map((v, i) => ({ label: v, value: v, displayOrder: i, hidden: false }))
            : undefined;
        await this.http.request({
          method: "POST",
          path: "/crm/v3/properties/contacts",
          json: {
            name: p.name,
            label: p.label,
            type: p.type,
            fieldType: p.fieldType,
            groupName: "contactinformation",
            formField: false,
            ...(options ? { options } : {}),
          },
        });
        out.push({ name: p.name, status: "created" });
      } catch (e) {
        if (e instanceof ConnectorError && (e.status === 403 || e.status === 401))
          out.push({ name: p.name, status: "forbidden" });
        else throw e;
      }
    }
    return out;
  }

  async updateActivity(ref: RemoteRef, a: ActivityInput) {
    await this.http.request({
      method: "PATCH",
      path: `/crm/v3/objects/${obj(ref.object)}/${enc(ref.id)}`,
      json: { properties: { hs_note_body: noteHtml(a) } },
    });
  }

  private noteAssociations(on: ActivityTarget) {
    const a: { to: { id: string }; types: { associationCategory: string; associationTypeId: number }[] }[] = [];
    if (on.person)
      a.push({
        to: { id: on.person.id },
        types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: ASSOC.noteToContact }],
      });
    if (on.organization)
      a.push({
        to: { id: on.organization.id },
        types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: ASSOC.noteToCompany }],
      });
    return a;
  }

  // @relation(US-210a-AC5, scope=range_start)
  /** One Note engagement per note entry, with author and time */
  async createNote(on: ActivityTarget, n: NoteInput): Promise<RemoteRef> {
    const r = await this.http.request<HsObject>({
      method: "POST",
      path: "/crm/v3/objects/notes",
      json: { properties: { hs_timestamp: n.at, hs_note_body: entryHtml(n) }, associations: this.noteAssociations(on) },
    });
    return { object: "notes", id: createdId(r.json, "hubspot create notes") };
  }
  // @relation(US-210a-AC5, scope=range_end)

  findNote(on: ActivityTarget, marker: string) {
    return this.findActivity(on, marker, "notes");
  }

  async updateNote(ref: RemoteRef, n: NoteInput) {
    await this.http.request({
      method: "PATCH",
      path: `/crm/v3/objects/notes/${enc(ref.id)}`,
      json: { properties: { hs_note_body: entryHtml(n) } },
    });
  }

  async deleteNote(ref: RemoteRef) {
    await this.archive("notes", ref.id);
  }

  /** One deal per person and intention; the marker sits in the deal name (findDeal) */
  async createDeal(on: ActivityTarget, d: DealInput, object = "deals"): Promise<RemoteRef> {
    if (!on.person) throw new ConnectorError("a deal needs a contact", false, 400, { code: "NO_PERSON" });
    const associations: { to: { id: string }; types: { associationCategory: string; associationTypeId: number }[] }[] =
      [
        {
          to: { id: on.person.id },
          types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: ASSOC.dealToContact }],
        },
      ];
    if (on.organization)
      associations.push({
        to: { id: on.organization.id },
        types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: ASSOC.dealToCompany }],
      });
    const r = await this.http.request<HsObject>({
      method: "POST",
      path: `/crm/v3/objects/${obj(object)}`,
      json: {
        properties: props({
          pipeline: "default",
          dealstage: "appointmentscheduled",
          ...d.fields,
          dealname: `${d.name.slice(0, 240)} [${d.marker}]`,
        }),
        associations,
      },
    });
    return { object, id: createdId(r.json, `hubspot create ${object}`) };
  }

  async findDeal(on: ActivityTarget, marker: string, object = "deals"): Promise<RemoteRef | null> {
    if (!on.person) return null;
    const a = await this.http.request<HsPage<HsAssociation>>({
      method: "GET",
      path: `/crm/v4/objects/${obj(on.person.object)}/${enc(on.person.id)}/associations/${obj(object)}`,
      query: { limit: 500 },
    });
    const ids = (a.json?.results ?? []).map((x: any) => String(x.toObjectId)).slice(-100);
    if (!ids.length) return null;
    const r = await this.http.request<HsPage>({
      method: "POST",
      path: `/crm/v3/objects/${obj(object)}/batch/read`,
      json: { properties: ["dealname"], inputs: ids.map((id: string) => ({ id })) },
      idempotent: true,
    });
    const hit = (r.json?.results ?? []).find((x: any) => String(x.properties?.dealname ?? "").includes(marker));
    return hit ? { object, id: String(hit.id) } : null;
  }

  /** routing: the HubSpot owner (user) id of an e-mail; cached for 10 minutes */
  async findOwner(email: string): Promise<string | null> {
    const k = email.trim().toLowerCase();
    const hit = this.owners.get(k);
    if (hit && Date.now() - hit.at < 600_000) return hit.id;
    const r = await this.http.request<HsPage<HsOwner>>({
      method: "GET",
      path: "/crm/v3/owners",
      query: { email: k, limit: 1 },
    });
    const id = r.json?.results?.[0]?.id ? String(r.json.results[0].id) : null;
    this.owners.set(k, { id, at: Date.now() });
    return id;
  }

  // ----------: account recognition (read only) ----------

  // @relation(US-210, scope=range_start)
  private toAccount(x: any, extra: readonly string[]): CrmAccount {
    const pr = (x.properties ?? {}) as Record<string, string | null>;
    return {
      id: String(x.id),
      object: "companies",
      name: String(pr.name ?? "").trim(),
      domain: er.websiteHost(pr.domain),
      ownerId: pr.hubspot_owner_id ? String(pr.hubspot_owner_id) : null,
      lastActivityAt: er.isoTime(pr.notes_last_updated) ?? er.isoTime(pr.hs_lastmodifieddate),
      city: pr.city ? String(pr.city).trim() : null,
      postcode: pr.zip ? String(pr.zip).trim() : null,
      fields: Object.fromEntries(extra.map((k) => [k, pr[k] ?? null])),
    };
  }
  // @relation(US-210, scope=range_end)

  private accountProps(extra: readonly string[]) {
    return [...new Set([...ACCOUNT_PROPS, ...extra])];
  }

  async findAccounts(q: AccountQuery): Promise<CrmAccount[]> {
    const groups: { propertyName: string; operator: string; value: string }[][] = [];
    const domain = er.websiteHost(q.domain);
    if (domain) groups.push([{ propertyName: "domain", operator: "EQ", value: domain }]);
    // the significant token as typed and, when it differs, folded ("Müller" / "mueller"); most recent first
    const tk = er.companySearchTokens(q.name)[0];
    if (tk)
      for (const value of new Set([tk.raw, tk.folded]))
        groups.push([{ propertyName: "name", operator: "CONTAINS_TOKEN", value }]);
    if (!groups.length) return [];
    const extra = q.fields ?? [];
    const r = await this.http.request<HsPage>({
      method: "POST",
      path: "/crm/v3/objects/companies/search",
      json: {
        filterGroups: groups.map((filters) => ({ filters })),
        sorts: [{ propertyName: "notes_last_updated", direction: "DESCENDING" }],
        properties: this.accountProps(extra),
        limit: Math.min(Math.max(q.limit ?? 10, 1), 50),
      },
      idempotent: true,
      bucket: "search",
    });
    return (r.json?.results ?? []).map((x: any) => this.toAccount(x, extra));
  }

  async listAccounts(q: AccountListQuery): Promise<CrmAccount[]> {
    const max = Math.min(Math.max(q.limit, 1), 1000);
    const extra = q.fields ?? [];
    const filters = q.where
      ? [{ propertyName: q.where.field, operator: "EQ", value: q.where.value }]
      : [{ propertyName: "hubspot_owner_id", operator: "HAS_PROPERTY" }];
    const out: CrmAccount[] = [];
    let after: string | undefined;
    while (out.length < max) {
      const r = await this.http.request<HsPage>({
        method: "POST",
        path: "/crm/v3/objects/companies/search",
        json: {
          filterGroups: [{ filters }],
          sorts: [{ propertyName: "notes_last_updated", direction: "DESCENDING" }],
          properties: this.accountProps(extra),
          limit: Math.min(100, max - out.length),
          ...(after ? { after } : {}),
        },
        idempotent: true,
        bucket: "search",
      });
      for (const x of r.json?.results ?? []) out.push(this.toAccount(x, extra));
      after = r.json?.paging?.next?.after;
      if (!after || !(r.json?.results ?? []).length) break;
    }
    return out.slice(0, max);
  }

  /** the company properties for the key-account field picker (label, type, options) */
  async accountFields(): Promise<RemoteField[]> {
    return (await this.describe(["companies"])).objects[0]?.fields ?? [];
  }

  async getOwners(ids: readonly string[]): Promise<CrmOwner[]> {
    if (!ids.length) return [];
    if (!this.ownerDir || Date.now() - this.ownerDir.at >= 600_000) {
      const byId = new Map<string, CrmOwner>();
      let after: string | undefined;
      for (let page = 0; page < 20; page++) {
        const r = await this.http.request<HsPage<HsOwner>>({
          method: "GET",
          path: "/crm/v3/owners",
          query: { limit: 500, archived: "false", ...(after ? { after } : {}) },
        });
        for (const o of r.json?.results ?? []) {
          const name = `${o.firstName ?? ""} ${o.lastName ?? ""}`.trim();
          byId.set(String(o.id), { id: String(o.id), name: name || null, email: o.email ? String(o.email) : null });
        }
        after = r.json?.paging?.next?.after;
        if (!after) break;
      }
      this.ownerDir = { at: Date.now(), byId };
    }
    const dir = this.ownerDir.byId;
    return [...new Set(ids)].map((id) => dir.get(id)).filter((o): o is CrmOwner => Boolean(o));
  }

  recordUrl(ref: RemoteRef): string | null {
    const type =
      ref.object === "contacts" ? "0-1" : ref.object === "companies" ? "0-2" : ref.object === "deals" ? "0-3" : null;
    if (!type || !this.portalId) return null;
    return `${this.appBase}/contacts/${encodeURIComponent(this.portalId)}/record/${type}/${encodeURIComponent(ref.id)}`;
  }

  async archive(object: string, id: string) {
    try {
      await this.http.request({ method: "DELETE", path: `/crm/v3/objects/${obj(object)}/${enc(id)}` });
    } catch (e) {
      if (!(e instanceof ConnectorError && e.status === 404)) throw e;
    }
  }

  // @relation(REQ-F-102, scope=range_start)
  /**
   * GDPR erasure of a person record (SPEC-24): HubSpot's GDPR delete endpoint for
   * contacts (permanent, unlike archive). Other objects are archived. An unknown record counts as done.
   */
  async gdprDelete(object: string, id: string) {
    if (obj(object) !== "contacts") return this.archive(object, id);
    try {
      await this.http.request({ method: "POST", path: "/crm/v3/objects/contacts/gdpr-delete", json: { objectId: id } });
    } catch (e) {
      if (!(e instanceof ConnectorError && e.status === 404)) throw e;
    }
  }
  // @relation(REQ-F-102, scope=range_end)

  readonly batch: BatchOps = {
    maxBatch: 100,
    searchByEmail: async (object, emails, spec) => {
      const out = new Map<string, RemoteRecord[]>();
      if (!emails.length) return out;
      const r = await this.http.request<HsPage>({
        method: "POST",
        path: `/crm/v3/objects/${obj(object)}/batch/read`,
        json: {
          idProperty: "email",
          properties: [...new Set([...spec.fields, "email"])],
          inputs: emails.map((id) => ({ id })),
        },
        idempotent: true,
      });
      for (const x of r.json?.results ?? []) {
        const e = String(x.properties?.email ?? "").toLowerCase();
        if (e) out.set(e, [...(out.get(e) ?? []), this.toRecord(object, x)]);
      }
      return out;
    },
    createMany: async (object, items) => {
      const inputs = items.map((it) => ({
        properties: props({
          ...it.fields,
          ...(it.opts?.externalId ? { [it.opts.externalId.field]: it.opts.externalId.value } : {}),
        }),
        ...(object === "contacts" && it.opts?.parent ? { associations: this.assoc(it.opts.parent) } : {}),
      }));
      try {
        const r = await this.http.request<HsPage>({
          method: "POST",
          path: `/crm/v3/objects/${obj(object)}/batch/create`,
          json: { inputs },
        });
        // Results are not guaranteed to be in input order: correlate by external id, then e-mail.
        const results: any[] = r.json?.results ?? [];
        return items.map((it, i): BatchResult => {
          const ext = it.opts?.externalId;
          const hit = ext
            ? results.find((x) => x.properties?.[ext.field] === ext.value)
            : it.fields.email
              ? results.find(
                  (x) => String(x.properties?.email ?? "").toLowerCase() === String(it.fields.email).toLowerCase(),
                )
              : results[i];
          return hit
            ? { ok: true, ref: { object, id: String(hit.id) }, created: true }
            : {
                ok: false,
                error: new ConnectorError("hubspot batch create: result missing for input", true, 207, {
                  ambiguous: true,
                }),
              };
        });
      } catch (e) {
        // One invalid input fails the whole HubSpot batch: report it per item, the caller retries singly.
        if (e instanceof ConnectorError && !e.retryable && !e.ambiguous)
          return items.map(() => ({ ok: false as const, error: e }));
        throw e;
      }
    },
    updateMany: async (object, items) => {
      const r = await this.http.request<HsPage>({
        method: "POST",
        path: `/crm/v3/objects/${obj(object)}/batch/update`,
        json: { inputs: items.map((it) => ({ id: it.id, properties: props(it.fields) })) },
        idempotent: true,
      });
      const ok = new Set((r.json?.results ?? []).map((x: any) => String(x.id)));
      return items.map((it): BatchResult =>
        ok.has(it.id)
          ? { ok: true, ref: { object, id: it.id } }
          : { ok: false, error: new ConnectorError(`hubspot batch update: ${it.id} not updated`, true, 207) },
      );
    },
  };
}
