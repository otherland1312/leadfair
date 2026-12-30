// FakeCrm: in-memory, schema-configurable CrmConnector (ADR-012 testability seam). Used in tests and
// as the demo CRM when a tenant has no CRM connected (dev only). Keeps the FakeConnector surface
// the integration harness relies on: `contacts`, `notes`, `failNext`.
import type { ContactFields, MappingDocInput } from "@leadfair/domain";
import { ConnectorError } from "./errors.ts";
import { domainOf, normEmailCanonical } from "./er.ts";
import type {
  ActivityInput,
  ActivityTarget,
  CrmConnector,
  DealInput,
  NoteInput,
  RemoteField,
  RemotePayload,
  RemoteRecord,
  RemoteRef,
  RemoteSchema,
  SearchQuery,
  SearchSpec,
  WriteOptions,
} from "./types.ts";

export type FaultPoint = "before" | "after";
/** Fault hook: "before" fails without effect, "after" applies the write and then loses the response. */
export type FaultFn = (op: string, object: string) => FaultPoint | undefined;

const CONTACT_KEYS: (keyof ContactFields)[] = [
  "firstName",
  "lastName",
  "email",
  "company",
  "jobTitle",
  "phone",
  "mobile",
  "website",
  "street",
  "city",
  "zip",
  "country",
];

export const FAKE_TEMPLATE: MappingDocInput = {
  schemaVersion: 1,
  crm: "fake",
  mode: "contact_company",
  objects: [
    {
      role: "organization",
      object: "company",
      externalIdField: "leadfairId",
      fields: [
        { target: "name", source: "contact.company", required: true },
        { target: "domain", source: "derived.domain" },
        { target: "website", source: "contact.website" },
      ],
    },
    {
      role: "person",
      object: "contact",
      externalIdField: "leadfairId",
      fields: [
        ...CONTACT_KEYS.map((k) => ({ target: k, source: `contact.${k}` })),
        // @relation(US-114-AC2, scope=range_start)
        // rating, contact type, intention and owner are in the default mapping; on the
        // person they complement only (the first conversation's values stay), the activity carries each one's own
        { target: "rating", source: "lead.rating" },
        // @relation(US-114-AC2, scope=range_end)
        { target: "contactType", source: "lead.contactType" },
        { target: "intention", source: "lead.intention" },
        { target: "ownerId", source: "lead.ownerCrmId" },
        // complement only on the shared contact; later changes come from updateConsent (contact level)
        {
          target: "marketingOptIn",
          source: "consent.marketingEmail",
          transforms: [{ op: "bool", true: "yes", false: "no" }],
        },
      ],
    },
  ],
  activity: { enabled: true, object: "note", subject: "Trade show lead: {event.name}" },
  deal: {
    enabled: false,
    object: "deal",
    name: "{lead.intention}: {derived.fullName}",
    fields: [{ target: "ownerId", source: "lead.ownerCrmId" }],
  },
};

// @relation(US-206-AC2, scope=range_start)
/** an activity / note lies on the target's person, or (no person) on its organization only */
const anchoredOn = (x: { contactId?: string; companyId?: string }, on: ActivityTarget) =>
  on.person ? x.contactId === on.person.id : !x.contactId && x.companyId === on.organization?.id;
// @relation(US-206-AC2, scope=range_end)

export class FakeCrm implements CrmConnector {
  readonly kind = "fake" as const;
  readonly records = new Map<string, Map<string, RemotePayload & { _parent?: string }>>([
    ["contact", new Map()],
    ["company", new Map()],
  ]);
  readonly activities: {
    id: string;
    contactId?: string;
    companyId?: string;
    subject: string;
    body: string;
    marker: string;
  }[] = [];
  /** one note per note entry (author, time) */
  readonly entryNotes: {
    id: string;
    contactId?: string;
    companyId?: string;
    author: string;
    at: string;
    body: string;
    marker: string;
    edited?: boolean;
  }[] = [];
  readonly deals: {
    id: string;
    contactId: string;
    companyId?: string;
    name: string;
    fields: RemotePayload;
    marker: string;
  }[] = [];
  /** CRM users by e-mail (routing writes their id as the owner) */
  readonly owners = new Map<string, string>();
  /** outage simulation: every call fails like the CRM would (5xx, or a revoked token) */
  down: { status: 503 | 401 } | null = null;
  /** inject this many retryable failures (before any effect) */
  failNext = 0;
  faults?: FaultFn;
  calls = 0;
  private seq = 0;

  /** person records as ContactFields */
  get contacts(): Map<string, ContactFields & Record<string, unknown>> {
    return this.records.get("contact") as never;
  }
  get companies() {
    return this.records.get("company")!;
  }
  /** notes attached to contacts */
  get notes() {
    return this.activities.map((a) => ({ contactId: a.contactId, body: a.body }));
  }

  /** simulated CRM latency per operation (ms) */
  latency?: (op: string) => number;

  private async op<T>(name: string, object: string, fn: () => T): Promise<T> {
    this.calls++;
    const wait = this.latency?.(name) ?? 0;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (this.down) {
      if (this.down.status === 401)
        throw new ConnectorError("fake: 401 the token was revoked", false, 401, { code: "AUTH" });
      throw new ConnectorError(`fake ${name}: 503 service unavailable`, true, 503, { code: "UNAVAILABLE" });
    }
    if (this.failNext > 0) {
      this.failNext--;
      throw new ConnectorError("injected transient failure", true, 503);
    }
    const f = this.faults?.(name, object);
    if (f === "before") throw new ConnectorError(`fake ${name}: 503 (injected)`, true, 503, { code: "UNAVAILABLE" });
    const out = fn();
    if (f === "after")
      throw new ConnectorError(`fake ${name}: timeout after write (injected)`, true, undefined, {
        code: "TIMEOUT",
        ambiguous: true,
      });
    return out;
  }

  private table(object: string) {
    const t = this.records.get(object);
    if (!t) throw new ConnectorError(`fake: unknown object ${object}`, false, 404, { code: "NOT_FOUND" });
    return t;
  }

  limits() {
    return { buckets: { default: { capacity: 1000, refillPerSec: 1000 } }, maxInlineWaitMs: 1000 };
  }

  async describe(objects: readonly string[]): Promise<RemoteSchema> {
    const f = (name: string, type: RemoteField["type"] = "string"): RemoteField => ({
      name,
      label: name,
      type,
      rawType: type,
      required: false,
      createable: true,
      updateable: true,
    });
    const all: Record<string, RemoteField[]> = {
      contact: [
        ...CONTACT_KEYS.map((k) =>
          f(
            k,
            k === "email" ? "email" : k === "phone" || k === "mobile" ? "phone" : k === "website" ? "url" : "string",
          ),
        ),
        { ...f("leadfairId"), externalId: true, unique: true },
        // the presets' CRM values (A / B / C and Hot / Warm / Cold)
        { ...f("rating", "picklist"), picklist: ["A", "B", "C", "Hot", "Warm", "Cold"] },
        {
          ...f("contactType", "picklist"),
          picklist: ["customer", "prospect", "competitor", "applicant", "press", "other"],
        },
        f("intention"),
        f("ownerId"),
        { ...f("marketingOptIn", "picklist"), picklist: ["yes", "no"] },
      ],
      company: [f("name"), f("domain"), f("website", "url"), { ...f("leadfairId"), externalId: true, unique: true }],
      note: [f("subject"), f("body", "textarea")],
      deal: [f("name"), f("ownerId")],
    };
    return {
      objects: objects.filter((o) => all[o]).map((o) => ({ name: o, label: o, fields: all[o]! })),
      fetchedAt: new Date().toISOString(),
    };
  }

  async search(object: string, q: SearchQuery, spec: SearchSpec): Promise<RemoteRecord[]> {
    return this.op("search", object, () => {
      const mf = spec.matchFields;
      const lc = (v: unknown) =>
        String(v ?? "")
          .trim()
          .toLowerCase();
      const hits: RemoteRecord[] = [];
      for (const [id, r] of this.table(object)) {
        const m =
          (q.externalId && spec.externalIdField && r[spec.externalIdField] === q.externalId) ||
          (q.email && mf.email && normEmailCanonical(String(r[mf.email] ?? "")) === normEmailCanonical(q.email)) ||
          (q.lastName && mf.lastName && lc(r[mf.lastName]) === lc(q.lastName)) ||
          (q.name && mf.name && lc(r[mf.name]).split(" ")[0] === lc(q.name).split(" ")[0]) ||
          (q.domain && mf.domain && domainOf(String(r[mf.domain] ?? "")) === q.domain);
        if (m) hits.push({ object, id, fields: { ...r } });
      }
      return hits.slice(0, q.limit ?? 20);
    });
  }

  async get(object: string, id: string): Promise<RemoteRecord | null> {
    return this.op("get", object, () => {
      const r = this.table(object).get(id);
      return r ? { object, id, fields: { ...r } } : null;
    });
  }

  async create(object: string, fields: RemotePayload, opts: WriteOptions = {}): Promise<RemoteRef> {
    return this.op("create", object, () => {
      const t = this.table(object);
      if (opts.externalId) {
        for (const [id, r] of t) {
          if (r[opts.externalId.field] === opts.externalId.value)
            throw new ConnectorError(`fake: duplicate external id`, false, 409, {
              code: "DUPLICATE_VALUE",
              duplicates: [{ object, id, confidence: 100, rule: "external id" }],
            });
        }
      }
      const id = `fake-${object[0]}${++this.seq}`;
      t.set(id, {
        ...fields,
        ...(opts.externalId ? { [opts.externalId.field]: opts.externalId.value } : {}),
        ...(opts.parent ? { _parent: opts.parent.id } : {}),
      });
      return { object, id };
    });
  }

  async update(object: string, id: string, fields: RemotePayload, opts: Pick<WriteOptions, "parent"> = {}) {
    await this.op("update", object, () => {
      const t = this.table(object);
      const cur = t.get(id);
      if (!cur) throw new ConnectorError(`fake: no ${object} ${id}`, false, 404, { code: "NOT_FOUND" });
      t.set(id, { ...cur, ...fields, ...(opts.parent && !cur._parent ? { _parent: opts.parent.id } : {}) });
    });
  }

  parentField(): string | null {
    return null;
  }

  async createActivity(on: ActivityTarget, a: ActivityInput): Promise<RemoteRef> {
    return this.op("createActivity", "note", () => {
      const id = `fake-n${++this.seq}`;
      this.activities.push({
        id,
        ...(on.person ? { contactId: on.person.id } : {}),
        ...(on.organization ? { companyId: on.organization.id } : {}),
        subject: a.subject,
        body: a.body,
        marker: a.marker,
      });
      return { object: "note", id };
    });
  }

  async findActivity(on: ActivityTarget, marker: string): Promise<RemoteRef | null> {
    return this.op("findActivity", "note", () => {
      const a = this.activities.find((x) => anchoredOn(x, on) && x.marker === marker);
      return a ? { object: "note", id: a.id } : null;
    });
  }

  async archive(object: string, id: string) {
    await this.op("archive", object, () => {
      // the objects leadfair creates besides person / organization
      const list =
        object === "entry"
          ? this.entryNotes
          : object === "deal"
            ? this.deals
            : object === "note"
              ? this.activities
              : null;
      if (list) {
        const i = (list as { id: string }[]).findIndex((x) => x.id === id);
        if (i >= 0) list.splice(i, 1);
        return;
      }
      this.table(object).delete(id);
    });
  }

  // ---------------------------------------------------------------- write model: activities, note entries, deals
  async updateActivity(ref: RemoteRef, a: ActivityInput) {
    await this.op("updateActivity", "note", () => {
      const x = this.activities.find((n) => n.id === ref.id);
      if (!x) throw new ConnectorError(`fake: no activity ${ref.id}`, false, 404, { code: "NOT_FOUND" });
      x.subject = a.subject;
      x.body = a.body;
    });
  }

  async createNote(on: ActivityTarget, n: NoteInput): Promise<RemoteRef> {
    return this.op("createNote", "entry", () => {
      const id = `fake-e${++this.seq}`;
      this.entryNotes.push({
        id,
        ...(on.person ? { contactId: on.person.id } : {}),
        ...(on.organization ? { companyId: on.organization.id } : {}),
        author: n.author,
        at: n.at,
        body: n.body,
        marker: n.marker,
      });
      return { object: "entry", id };
    });
  }

  async findNote(on: ActivityTarget, marker: string): Promise<RemoteRef | null> {
    return this.op("findNote", "entry", () => {
      const x = this.entryNotes.find((n) => anchoredOn(n, on) && n.marker === marker);
      return x ? { object: "entry", id: x.id } : null;
    });
  }

  async updateNote(ref: RemoteRef, n: NoteInput) {
    await this.op("updateNote", "entry", () => {
      const x = this.entryNotes.find((e) => e.id === ref.id);
      if (!x) throw new ConnectorError(`fake: no note ${ref.id}`, false, 404, { code: "NOT_FOUND" });
      x.body = n.body;
      x.edited = Boolean(n.edited);
    });
  }

  async deleteNote(ref: RemoteRef) {
    await this.op("deleteNote", "entry", () => {
      const i = this.entryNotes.findIndex((e) => e.id === ref.id);
      if (i < 0) throw new ConnectorError(`fake: no note ${ref.id}`, false, 404, { code: "NOT_FOUND" });
      this.entryNotes.splice(i, 1);
    });
  }

  async createDeal(on: ActivityTarget, d: DealInput): Promise<RemoteRef> {
    if (!on.person) throw new ConnectorError("fake: a deal needs a person", false, 400, { code: "NO_PERSON" });
    const person = on.person;
    return this.op("createDeal", "deal", () => {
      const id = `fake-d${++this.seq}`;
      this.deals.push({
        id,
        contactId: person.id,
        ...(on.organization ? { companyId: on.organization.id } : {}),
        name: d.name,
        fields: { ...d.fields },
        marker: d.marker,
      });
      return { object: "deal", id };
    });
  }

  async findDeal(on: ActivityTarget, marker: string): Promise<RemoteRef | null> {
    return this.op("findDeal", "deal", () => {
      const x = this.deals.find((d) => d.contactId === on.person?.id && d.marker === marker);
      return x ? { object: "deal", id: x.id } : null;
    });
  }

  async findOwner(email: string): Promise<string | null> {
    return this.op("findOwner", "owner", () => this.owners.get(email.trim().toLowerCase()) ?? null);
  }

  recordUrl(ref: RemoteRef) {
    return `https://crm.fake.test/${encodeURIComponent(ref.object)}/${encodeURIComponent(ref.id)}`;
  }
}
