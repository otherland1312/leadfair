// @relation(REQ-F-003, REQ-F-004, REQ-F-063, scope=file)
// Mapping engine (SPEC-12): canonical lead -> remote payloads, the dry-run
// against a described schema, type compatibility, and the per-field update policy.
import { createHash } from "node:crypto";
import type {
  Answers,
  Consent,
  ContactFields,
  FieldMap,
  FieldPolicy,
  MappingDoc,
  MatchFieldMap,
  ObjectMapping,
  Question,
  Transform,
} from "@leadfair/domain";
import { domainOf, e164, orgDomain, type OrgKeys, type PersonKeys } from "./er.ts";
import type { FieldType, RemoteField, RemotePayload, RemoteSchema, RemoteValue } from "./types.ts";

/** Everything a mapping can read. Built by the app from the lead, its event and questionnaire. */
export interface CanonicalLead {
  id: string;
  contact: ContactFields;
  answers: Answers;
  questions: Pick<Question, "id" | "label" | "type" | "options">[];
  lead: {
    source: string;
    score?: number;
    capturedAt: string;
    capturedBy: string;
    completedAt?: string;
    /** @deprecated the old single notes field; the push sends note entries instead and never reads it */
    notes?: string;
    /** gut rating, contact type, intention (the flagged answer), owner e-mail + CRM user id. The rating
     *  is the CRM value of the level on the event's scale (Hot / Warm / Cold by default, A / B / C, or a custom value) */
    rating?: string;
    contactType?: string;
    intention?: string;
    owner?: string;
    ownerCrmId?: string;
  };
  event: { id: string; name: string; startsOn?: string };
  consent?: Consent;
  /** questionnaire answers as text (questionnaire-engine answerSummary) */
  answerSummary: string;
  /** full activity text: capture context, score, consent, answers, notes */
  activityBody: string;
}

type SourceValue = string | number | boolean | string[] | undefined;

export function resolveSource(path: string, l: CanonicalLead, constValue?: string): SourceValue {
  if (path === "const") return constValue;
  const [ns, key] = [path.slice(0, path.indexOf(".")), path.slice(path.indexOf(".") + 1)];
  switch (ns) {
    case "contact":
      return l.contact[key as keyof ContactFields];
    case "answers": {
      const v = l.answers[key];
      return v === undefined ? undefined : Array.isArray(v) ? v.map(String) : v;
    }
    case "lead":
      return key === "id" ? l.id : (l.lead as Record<string, SourceValue>)[key];
    case "event":
      return (l.event as Record<string, SourceValue>)[key];
    case "consent":
      return l.consent ? (l.consent as unknown as Record<string, SourceValue>)[key] : undefined;
    case "derived":
      if (key === "domain") return orgDomain(l.contact) || undefined;
      if (key === "fullName") return [l.contact.firstName, l.contact.lastName].filter(Boolean).join(" ") || undefined;
      if (key === "answerSummary") return l.answerSummary || undefined;
  }
  return undefined;
}

const isEmpty = (v: unknown) =>
  v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);

export function applyTransforms(v: SourceValue, ts: readonly Transform[]): RemoteValue | string[] | undefined {
  let x: SourceValue | RemoteValue = v;
  for (const t of ts) {
    if (t.op === "default") {
      if (isEmpty(x)) x = t.value;
      continue;
    }
    if (isEmpty(x)) continue;
    switch (t.op) {
      case "trim":
        x = typeof x === "string" ? x.trim() : x;
        break;
      case "lower":
        x = typeof x === "string" ? x.toLowerCase() : x;
        break;
      case "upper":
        x = typeof x === "string" ? x.toUpperCase() : x;
        break;
      case "truncate":
        x = typeof x === "string" ? x.slice(0, t.max) : x;
        break;
      case "e164":
        x = typeof x === "string" ? e164(x, t.defaultCountry) || x : x;
        break;
      case "map": {
        const one = (s: string) => t.values[s] ?? t.fallback;
        x = Array.isArray(x) ? x.map(one).filter((s): s is string => s !== undefined) : one(String(x));
        break;
      }
      case "join":
        x = Array.isArray(x) ? x.join(t.sep) : x;
        break;
      case "bool":
        x = typeof x === "boolean" ? (x ? t.true : t.false) : x;
        break;
      case "date": {
        const d: Date = new Date(String(x));
        if (Number.isNaN(d.getTime())) break;
        x =
          t.format === "date"
            ? d.toISOString().slice(0, 10)
            : t.format === "iso"
              ? d.toISOString()
              : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
        break;
      }
      case "domain":
        x = typeof x === "string" ? domainOf(x) || x : x;
        break;
      case "prefix":
        x = typeof x === "string" ? `${t.value}${x}` : x;
        break;
    }
  }
  return x as RemoteValue | string[] | undefined;
}

export interface MappedObject {
  role: "person" | "organization";
  object: string;
  fields: RemotePayload;
  policies: Record<string, FieldPolicy>;
  /** required targets whose value is empty for this lead */
  missingRequired: { target: string; source: string }[];
}

/** Apply one object mapping. Arrays are joined with ";" (Salesforce multipicklist format). */
export function mapObject(
  om: ObjectMapping,
  l: CanonicalLead,
  requiredTargets: ReadonlySet<string> = new Set(),
): MappedObject {
  const fields: RemotePayload = {};
  const policies: Record<string, FieldPolicy> = {};
  const missingRequired: MappedObject["missingRequired"] = [];
  for (const f of om.fields) {
    let v = applyTransforms(resolveSource(f.source, l, f.value), f.transforms ?? []);
    if (Array.isArray(v)) v = v.join(";");
    if (typeof v === "string") v = v.trim();
    if (isEmpty(v)) {
      if (f.required || requiredTargets.has(f.target)) missingRequired.push({ target: f.target, source: f.source });
      continue;
    }
    fields[f.target] = v as RemoteValue;
    policies[f.target] = f.policy ?? "fill_empty";
  }
  return { role: om.role, object: om.object, fields, policies, missingRequired };
}

export function mapLead(doc: MappingDoc, l: CanonicalLead, schema?: RemoteSchema) {
  const out: { person: MappedObject; organization?: MappedObject } = {} as never;
  for (const om of doc.objects) {
    const req = new Set(
      (schema?.objects.find((o) => o.name === om.object)?.fields ?? []).filter((f) => f.required).map((f) => f.name),
    );
    out[om.role] = mapObject(om, l, req);
  }
  return out;
}

// @relation(REQ-F-063, scope=range_start)
/**
 * Complement only, per field policy:
 *   fill_empty: write only where the CRM value is empty     overwrite: write when different
 *   never:      create only
 * `overwrite` (from a human merge decision) forces our value for the named targets.
 */
export function complementPatch(
  existing: Record<string, RemoteValue>,
  m: Pick<MappedObject, "fields" | "policies">,
  overwrite: ReadonlySet<string> = new Set(),
): RemotePayload {
  const patch: RemotePayload = {};
  for (const [target, value] of Object.entries(m.fields)) {
    const policy = overwrite.has(target) ? "overwrite" : (m.policies[target] ?? "fill_empty");
    const cur = existing[target];
    if (policy === "never") continue;
    if (policy === "overwrite") {
      if (String(cur ?? "") !== String(value ?? "")) patch[target] = value;
      continue;
    }
    if (isEmpty(cur)) patch[target] = value;
  }
  return patch;
}
// @relation(REQ-F-063, scope=range_end)

// ---------------------------------------------------------------- reverse mapping for matching
const PERSON_SOURCES: Record<string, keyof PersonKeys> = {
  "contact.email": "email",
  "contact.firstName": "firstName",
  "contact.lastName": "lastName",
  "contact.company": "company",
  "contact.phone": "phone",
  "contact.mobile": "mobile",
  "contact.website": "website",
  "contact.city": "city",
};
const ORG_SOURCES: Record<string, keyof OrgKeys> = {
  "contact.company": "name",
  "contact.website": "website",
  "derived.domain": "domain",
  "contact.city": "city",
};
// "default" only fills an empty value, so the mapped field still carries the source when there is one
const LOSSLESS = new Set(["trim", "lower", "upper", "e164", "truncate", "domain", "default"]);

/** Remote field names of the canonical match keys, from the mapping (first lossless mapping wins). */
export function matchFieldsOf(om: ObjectMapping): MatchFieldMap {
  const table: Record<string, string> = om.role === "person" ? PERSON_SOURCES : ORG_SOURCES;
  const out: Record<string, string> = {};
  for (const f of om.fields) {
    const key = table[f.source];
    if (!key || out[key]) continue;
    if ((f.transforms ?? []).every((t) => LOSSLESS.has(t.op))) out[key] = f.target;
  }
  if (om.role === "organization" && out.website && !out.domain) out.domain = out.website;
  return out as MatchFieldMap;
}

/** Remote record -> canonical keys for the scorer. */
export function keysOf(fields: Record<string, RemoteValue>, mf: MatchFieldMap): PersonKeys & OrgKeys {
  const out: Record<string, string> = {};
  for (const [k, remote] of Object.entries(mf)) {
    const v = fields[remote as string];
    if (v !== undefined && v !== null && String(v).trim() !== "") out[k] = String(v);
  }
  if (out.domain) out.domain = domainOf(out.domain);
  return out as PersonKeys & OrgKeys;
}

// @relation(REQ-F-004, scope=range_start)
// ---------------------------------------------------------------- dry-run
export type SourceType =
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
  | "owner";
// @relation(REQ-F-004, scope=range_end)

export function sourceType(
  f: Pick<FieldMap, "source" | "transforms">,
  questions: CanonicalLead["questions"] = [],
): SourceType {
  const p = f.source;
  let t: SourceType = "string";
  if (p === "contact.email") t = "email";
  else if (p === "contact.phone" || p === "contact.mobile") t = "phone";
  else if (p === "contact.website") t = "url";
  else if (p.startsWith("answers.")) {
    const q = questions.find((x) => x.id === p.slice(8));
    t =
      q?.type === "boolean"
        ? "boolean"
        : q?.type === "number"
          ? "number"
          : q?.type === "multi"
            ? "multipicklist"
            : q?.type === "single"
              ? "picklist"
              : "string";
  } else if (p === "lead.score") t = "number";
  else if (p === "lead.rating" || p === "lead.contactType") t = "picklist";
  else if (p === "lead.ownerCrmId") t = "owner";
  else if (p === "lead.capturedAt" || p === "lead.completedAt" || p === "consent.capturedAt") t = "datetime";
  else if (p === "event.startsOn") t = "date";
  else if (p === "lead.notes" || p === "derived.answerSummary") t = "textarea";
  else if (p === "consent.marketingEmail") t = "boolean";
  for (const tr of f.transforms ?? []) {
    if (tr.op === "bool" || tr.op === "join") t = "string";
    if (tr.op === "date") t = tr.format === "date" ? "date" : tr.format === "iso" ? "datetime" : "date";
    if (tr.op === "e164") t = "phone";
    if (tr.op === "map") t = t === "multipicklist" ? "multipicklist" : "picklist";
  }
  return t;
}

const ACCEPTS: Record<FieldType, readonly SourceType[]> = {
  string: [
    "string",
    "textarea",
    "email",
    "phone",
    "url",
    "picklist",
    "number",
    "date",
    "datetime",
    "multipicklist",
    "owner",
  ],
  textarea: ["string", "textarea", "email", "phone", "url", "picklist", "multipicklist", "number", "date", "datetime"],
  email: ["email", "string"],
  phone: ["phone", "string"],
  url: ["url", "string"],
  boolean: ["boolean"],
  number: ["number"],
  date: ["date"],
  datetime: ["datetime", "date"],
  picklist: ["picklist", "string", "owner"],
  multipicklist: ["multipicklist", "picklist"],
  // a CRM user id (Salesforce OwnerId); other references stay unmappable
  reference: ["owner"],
  id: [],
  other: ["string"],
};

// @relation(TST-004, scope=range_start)
/** Can a value of this source type be written into the remote field? */
export const compatible = (src: SourceType, f: Pick<RemoteField, "type">) => ACCEPTS[f.type].includes(src);
// @relation(TST-004, scope=range_end)

/** Remote fields of one object a source can be mapped to (mapping UI suggestions). */
export function compatibleTargets(src: SourceType, fields: readonly RemoteField[]) {
  return fields.filter((f) => (f.createable || f.updateable) && compatible(src, f)).map((f) => f.name);
}

export interface DryRunIssue {
  severity: "error" | "warning";
  object: string;
  field: string;
  source?: string;
  code:
    | "unknown_object"
    | "unknown_field"
    | "read_only"
    | "type_mismatch"
    | "picklist_value"
    | "required_unmapped"
    | "required_empty"
    | "length"
    | "duplicate_target"
    | "values_untranslated";
  /** values_untranslated: the answers the mapping would drop */
  values?: string[];
  message: string;
}

export interface DryRunResult {
  ok: boolean;
  issues: DryRunIssue[];
  /** exact payloads for the sample lead (preview) */
  payloads?: { object: string; role: string; fields: RemotePayload }[];
}

/** Values a source can take, when known up front (answer options, constants, bools). */
function possibleValues(
  f: FieldMap,
  questions: CanonicalLead["questions"],
  ratingValues: readonly string[] = RATINGS,
): string[] | null {
  let vals: string[] | null = null;
  if (f.source === "const") vals = f.value !== undefined ? [f.value] : null;
  else if (f.source.startsWith("answers.")) {
    const q = questions.find((x) => x.id === f.source.slice(8));
    if (q?.options?.length) vals = [...q.options];
    if (q?.type === "boolean") vals = ["true", "false"];
  } else if (f.source === "consent.marketingEmail") vals = ["true", "false"];
  else if (f.source === "lead.rating") vals = [...ratingValues];
  else if (f.source === "lead.contactType") vals = [...CONTACT_TYPES];
  if (!vals) return null;
  let out: (string | undefined)[] = vals;
  for (const t of f.transforms ?? []) {
    if (t.op === "map") out = out.map((v) => (v === undefined ? v : (t.values[v] ?? t.fallback)));
    if (t.op === "bool") out = out.map((v) => (v === "true" ? t.true : v === "false" ? t.false : v));
    if (t.op === "upper") out = out.map((v) => v?.toUpperCase());
    if (t.op === "lower") out = out.map((v) => v?.toLowerCase());
  }
  return out.filter((v): v is string => v !== undefined);
}

export function dryRun(
  doc: MappingDoc,
  schema: RemoteSchema,
  sample?: CanonicalLead,
  o: {
    connectorSets?: (object: string) => string[];
    questions?: CanonicalLead["questions"];
    ratingValues?: readonly string[];
  } = {},
): DryRunResult {
  const issues: DryRunIssue[] = [];
  // questionnaire context: answer types and options (picklist checks). Sample questions win.
  const questions = [
    ...(sample?.questions ?? []),
    ...(o.questions ?? []).filter((q) => !sample?.questions.some((x) => x.id === q.id)),
  ];
  for (const om of doc.objects) {
    const so = schema.objects.find((x) => x.name === om.object);
    if (!so) {
      issues.push({
        severity: "error",
        object: om.object,
        field: "*",
        code: "unknown_object",
        message: `object ${om.object} does not exist or is not accessible`,
      });
      continue;
    }
    const byName = new Map(so.fields.map((f) => [f.name, f]));
    const seen = new Set<string>();
    for (const f of om.fields) {
      const rf = byName.get(f.target);
      if (seen.has(f.target))
        issues.push({
          severity: "error",
          object: om.object,
          field: f.target,
          source: f.source,
          code: "duplicate_target",
          message: `${f.target} is mapped twice`,
        });
      seen.add(f.target);
      if (!rf) {
        issues.push({
          severity: "error",
          object: om.object,
          field: f.target,
          source: f.source,
          code: "unknown_field",
          message: `field ${f.target} does not exist on ${om.object}`,
        });
        continue;
      }
      if (!rf.createable && !rf.updateable) {
        issues.push({
          severity: "error",
          object: om.object,
          field: f.target,
          source: f.source,
          code: "read_only",
          message: `${f.target} is read-only`,
        });
        continue;
      }
      const st = sourceType(f, questions);
      if (!compatible(st, rf)) {
        issues.push({
          severity: "error",
          object: om.object,
          field: f.target,
          source: f.source,
          code: "type_mismatch",
          message: `${f.source} (${st}) cannot be written to ${f.target} (${rf.rawType})`,
        });
        continue;
      }
      // a value map without fallback silently drops the answers it does not list: refuse it
      if (f.source.startsWith("answers.")) {
        const q = questions.find((x) => x.id === f.source.slice(8));
        const maps = (f.transforms ?? []).filter((t): t is Extract<Transform, { op: "map" }> => t.op === "map");
        if (q?.options?.length && maps.length && !maps.some((m) => m.fallback !== undefined)) {
          const dropped = q.options.filter((o) => maps[0]!.values[o] === undefined);
          if (dropped.length)
            issues.push({
              severity: "error",
              object: om.object,
              field: f.target,
              source: f.source,
              code: "values_untranslated",
              values: dropped,
              message: `${f.target}: the answer(s) ${dropped.map((d) => JSON.stringify(d)).join(", ")} have no CRM value and would be dropped (add them to the value map or set a fallback)`,
            });
        }
      }
      // the same for the rating levels' CRM values of the workspace's events
      if (f.source === "lead.rating" && o.ratingValues?.length) {
        const maps = (f.transforms ?? []).filter((t): t is Extract<Transform, { op: "map" }> => t.op === "map");
        if (maps.length && !maps.some((m) => m.fallback !== undefined)) {
          const dropped = o.ratingValues.filter((v) => maps[0]!.values[v] === undefined);
          if (dropped.length)
            issues.push({
              severity: "error",
              object: om.object,
              field: f.target,
              source: f.source,
              code: "values_untranslated",
              values: dropped,
              message: `${f.target}: the rating value(s) ${dropped.map((d) => JSON.stringify(d)).join(", ")} have no CRM value and would be dropped (add them to the value map or set a fallback)`,
            });
        }
      }
      if ((rf.type === "picklist" || rf.type === "multipicklist") && rf.picklist) {
        const allowed = new Set(rf.picklist);
        const vals = possibleValues(f, questions, o.ratingValues?.length ? o.ratingValues : RATINGS);
        const bad = (vals ?? []).filter((v) => !allowed.has(v));
        if (bad.length) {
          issues.push({
            severity: rf.restricted === false ? "warning" : "error",
            object: om.object,
            field: f.target,
            source: f.source,
            code: "picklist_value",
            message: `${f.target}: value(s) ${bad.map((b) => JSON.stringify(b)).join(", ")} not in picklist (${rf.picklist.slice(0, 8).join(", ")}${rf.picklist.length > 8 ? ", ..." : ""})`,
          });
        }
      }
    }
    const setByConnector = new Set(o.connectorSets?.(om.object) ?? []);
    for (const rf of so.fields) {
      if (rf.required && rf.createable && !seen.has(rf.name) && !setByConnector.has(rf.name)) {
        issues.push({
          severity: "error",
          object: om.object,
          field: rf.name,
          code: "required_unmapped",
          message: `${om.object}.${rf.name} is required by the CRM and not mapped`,
        });
      }
    }
    if (sample) {
      const m = mapObject(om, sample, new Set(so.fields.filter((f) => f.required).map((f) => f.name)));
      for (const miss of m.missingRequired) {
        issues.push({
          severity: "warning",
          object: om.object,
          field: miss.target,
          source: miss.source,
          code: "required_empty",
          message: `${miss.target} is required but empty for the sample lead (push will be blocked)`,
        });
      }
      for (const [k, v] of Object.entries(m.fields)) {
        const rf = byName.get(k);
        if (rf?.length && typeof v === "string" && v.length > rf.length) {
          issues.push({
            severity: "warning",
            object: om.object,
            field: k,
            code: "length",
            message: `${k}: ${v.length} characters, the CRM allows ${rf.length} (add a truncate transform)`,
          });
        }
      }
    }
  }
  const payloads = sample
    ? doc.objects.map((om) => ({ object: om.object, role: om.role, fields: mapObject(om, sample).fields }))
    : undefined;
  return { ok: !issues.some((i) => i.severity === "error"), issues, ...(payloads ? { payloads } : {}) };
}

/** the rating values a mapping is checked with when the workspace's scales are not known (the CRM values of the presets) */
export const RATINGS = ["A", "B", "C"] as const;
export const CONTACT_TYPES = ["customer", "prospect", "competitor", "applicant", "press", "other"] as const;

// @relation(REQ-F-062, scope=range_start)
// ---------------------------------------------------------------- activity
/** Short marker written into the activity so a retry can find it again. */
export const activityMarker = (key: string) => `lc-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
// @relation(REQ-F-062, scope=range_end)

export function renderSubject(tpl: string, l: CanonicalLead) {
  return tpl.replace(/\{([a-zA-Z]+\.[A-Za-z0-9_-]+)\}/g, (_, p: string) => {
    const v = resolveSource(p, l);
    return v === undefined ? "" : Array.isArray(v) ? v.join(", ") : String(v);
  });
}
