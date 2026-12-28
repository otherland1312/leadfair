// Salesforce request and response helpers: field types, SOQL literals and identifiers, account fields,
// error classification and rate-limit headers.
import {
  ConnectorError,
  detail,
  retryAfterMs,
  type DuplicateHint,
  type FieldType,
  type HttpRequest,
} from "@leadfair/connector-sdk";

export function sfFieldType(t: string): FieldType {
  switch (t) {
    case "string":
    case "encryptedstring":
    case "combobox":
      return "string";
    case "textarea":
      return "textarea";
    case "email":
      return "email";
    case "phone":
      return "phone";
    case "url":
      return "url";
    case "boolean":
      return "boolean";
    case "int":
    case "double":
    case "currency":
    case "percent":
    case "long":
      return "number";
    case "date":
      return "date";
    case "datetime":
      return "datetime";
    case "picklist":
      return "picklist";
    case "multipicklist":
      return "multipicklist";
    case "reference":
      return "reference";
    case "id":
      return "id";
    default:
      return "other";
  }
}

/** SOQL string literal (escapes backslash and quote; LIKE wildcards too when `like`). */
export function soqlString(v: string, like = false) {
  let s = v.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
  if (like) s = s.replace(/%/g, "\\%").replace(/_/g, "\\_");
  return `'${s}'`;
}
export const ident = (s: string) => {
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)?$/.test(s))
    throw new ConnectorError(`bad Salesforce field name ${s}`, false, undefined, { code: "MAPPING" });
  return s;
};

/** the Account fields account recognition reads (Owner.* through the OwnerId relationship) */
export const ACCOUNT_FIELDS = [
  "Id",
  "Name",
  "Website",
  "OwnerId",
  "Owner.Name",
  "Owner.Email",
  "LastActivityDate",
  "LastModifiedDate",
  "BillingCity",
  "BillingPostalCode",
] as const;
/** the Website values one domain is stored as (an indexable IN instead of a leading-wildcard LIKE) */
export function websiteVariants(domain: string): string[] {
  const out: string[] = [];
  for (const host of [domain, `www.${domain}`])
    for (const pre of ["", "http://", "https://"]) for (const post of ["", "/"]) out.push(`${pre}${host}${post}`);
  return out;
}

export const RETRYABLE_CODES = new Set([
  "UNABLE_TO_LOCK_ROW",
  "SERVER_UNAVAILABLE",
  "REQUEST_RUNNING_TOO_LONG",
  "QUERY_TIMEOUT",
]);

export function duplicatesOf(errs: any[]): DuplicateHint[] {
  const out: DuplicateHint[] = [];
  for (const e of errs) {
    const dr = e?.duplicateResult;
    if (!dr) continue;
    for (const mr of dr.matchResults ?? [])
      for (const rec of mr.matchRecords ?? []) {
        const id = rec.record?.Id;
        if (id)
          out.push({
            object: rec.record?.attributes?.type ?? mr.entityType,
            id,
            ...(rec.matchConfidence !== undefined ? { confidence: rec.matchConfidence } : {}),
            ...(dr.duplicateRule ? { rule: dr.duplicateRule } : {}),
          });
      }
  }
  return out;
}

export function sfError(
  where: string,
  status: number,
  errs: any[],
  headers?: Headers,
  object?: string,
): ConnectorError {
  const list = Array.isArray(errs) ? errs : errs ? [errs] : [];
  const first = list[0] ?? {};
  const code: string = first.errorCode ?? first.statusCode ?? first.error ?? "UNKNOWN";
  const msg =
    list
      .map((e) => `${e.errorCode ?? e.statusCode ?? e.error}: ${e.message ?? e.error_description ?? ""}`)
      .join("; ") || `HTTP ${status}`;
  const details = list.map((e) =>
    detail(e.errorCode ?? e.statusCode, String(e.message ?? e.error_description ?? ""), e.fields),
  );
  if (status === 403 && code === "REQUEST_LIMIT_EXCEEDED")
    return new ConnectorError(`${where}: ${msg}`, true, 403, {
      code,
      rateLimited: true,
      retryAfterMs: (headers && retryAfterMs(headers)) ?? 15 * 60_000,
      details,
    });
  if (status === 429)
    return new ConnectorError(`${where}: ${msg}`, true, 429, {
      code: "RATE_LIMIT",
      rateLimited: true,
      retryAfterMs: (headers && retryAfterMs(headers)) ?? 1_000,
      details,
    });
  if (code === "DUPLICATES_DETECTED")
    return new ConnectorError(`${where}: ${msg}`, false, status, { code, details, duplicates: duplicatesOf(list) });
  if (code === "DUPLICATE_VALUE") {
    // a unique (external id) field: "duplicate value found: X duplicates value on record with id: 00Q..."
    const id = /with id:\s*([a-zA-Z0-9]{15,18})/.exec(String(first.message ?? ""))?.[1];
    return new ConnectorError(`${where}: ${msg}`, false, status, {
      code,
      details,
      ...(id && object ? { duplicates: [{ object, id, confidence: 100, rule: "unique external id" }] } : {}),
    });
  }
  const retryable = status >= 500 || RETRYABLE_CODES.has(code);
  return new ConnectorError(`${where}: ${msg}`, retryable, status, { code: status === 401 ? "AUTH" : code, details });
}

export function classify(req: HttpRequest, status: number, body: any, text: string, headers: Headers): ConnectorError {
  const where = `salesforce ${req.method} ${req.path.split("?")[0]!.replace(/\/services\/data\/v[\d.]+/, "")} -> ${status}`;
  return sfError(
    where,
    status,
    body ?? [{ errorCode: "HTTP_ERROR", message: text.slice(0, 300) }],
    headers,
    /\/sobjects\/(\w+)/.exec(req.path)?.[1],
  );
}

export function rateSignal(res: Response, now: number) {
  const m = /api-usage=(\d+)\/(\d+)/.exec(res.headers.get("sforce-limit-info") ?? "");
  if (m && Number(m[1]) / Number(m[2]) >= 0.98)
    return { pauseUntilMs: now + 15 * 60_000, reason: `Sforce-Limit-Info ${m[1]}/${m[2]}` };
  return undefined;
}

export const clean = (r: any): Record<string, any> => {
  const { attributes: _a, ...rest } = r ?? {};
  return rest;
};

// ---------------------------------------------------------------- response shapes
// The parts of Salesforce REST answers this connector reads; other fields are ignored.
/** A record as the REST API returns it: fields by API name plus an `attributes` header. */
export type SfRecord = Record<string, any>;
export interface SfDescribe {
  name?: string;
  label?: string;
  fields?: SfFieldDescribe[];
}
export interface SfFieldDescribe {
  name: string;
  label: string;
  type: string;
  length?: number;
  createable?: boolean;
  updateable?: boolean;
  nillable?: boolean;
  defaultedOnCreate?: boolean;
  externalId?: boolean;
  unique?: boolean;
  restrictedPicklist?: boolean;
  picklistValues?: { value: string; active: boolean }[];
}
export interface SfQueryResult {
  records?: SfRecord[];
}
/** sObject create, and one entry of an sObject Collections answer */
export interface SfSaveResult {
  id?: string;
  success?: boolean;
  created?: boolean;
  errors?: unknown[];
}
export interface SfCompositeAnswer {
  compositeResponse?: { referenceId: string; httpStatusCode: number; body: any }[];
}
