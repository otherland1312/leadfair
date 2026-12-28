// HubSpot request and response helpers: URL-safe object names, property values, note HTML,
// field types, error classification and rate-limit headers.
import {
  ConnectorError,
  detail,
  retryAfterMs,
  type ActivityInput,
  type NoteInput,
  type FieldType,
  type HttpRequest,
  type RemotePayload,
} from "@leadfair/connector-sdk";

/** object names and ids go into URL paths; only plain names, ids are encoded */
export const OBJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
export function obj(name: string) {
  if (!OBJECT_NAME.test(name))
    throw new ConnectorError(`invalid HubSpot object name ${JSON.stringify(name.slice(0, 40))}`, false, undefined, {
      code: "MAPPING",
    });
  return name;
}
export const enc = (id: string) => encodeURIComponent(id);
/** the company properties account recognition reads */
export const ACCOUNT_PROPS = [
  "name",
  "domain",
  "hubspot_owner_id",
  "notes_last_updated",
  "hs_lastmodifieddate",
  "city",
  "zip",
] as const;

export const str = (v: unknown) =>
  v === null || v === undefined ? "" : typeof v === "boolean" ? (v ? "true" : "false") : String(v);
export const props = (f: RemotePayload) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, str(v)]));
export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const noteHtml = (a: Pick<ActivityInput, "subject" | "body">) =>
  `<p><strong>${esc(a.subject)}</strong></p><p>${esc(a.body).replace(/\n/g, "<br>")}</p>`;
/** a note entry: author and time as the heading, the marker last (findNote) */
export const entryHtml = (n: NoteInput) =>
  `<p><strong>${esc(n.author)} · ${esc(n.at.slice(0, 16).replace("T", " "))}${n.edited ? " (edited)" : ""}</strong></p><p>${esc(n.body).replace(/\n/g, "<br>")}</p><p>Ref: ${esc(n.marker)}</p>`;

export function hubspotFieldType(p: { name: string; type: string; fieldType: string }): FieldType {
  if (p.type === "bool" || p.fieldType === "booleancheckbox") return "boolean";
  if (p.type === "number") return "number";
  if (p.type === "date") return "date";
  if (p.type === "datetime") return "datetime";
  if (p.type === "enumeration") return p.fieldType === "checkbox" ? "multipicklist" : "picklist";
  if (p.fieldType === "textarea" || p.fieldType === "html") return "textarea";
  if (p.fieldType === "phonenumber" || p.type === "phone_number") return "phone";
  if (p.name === "email" || p.name === "work_email") return "email";
  if (p.name === "website") return "url";
  if (p.type === "string") return "string";
  return "other";
}

export function classify(req: HttpRequest, status: number, body: any, text: string, headers: Headers): ConnectorError {
  const msg = typeof body?.message === "string" ? body.message : text.slice(0, 300);
  const where = `hubspot ${req.method} ${req.path.split("?")[0]} -> ${status}`;
  if (status === 429) {
    const policy = String(body?.policyName ?? "");
    const wait =
      retryAfterMs(headers) ??
      (policy === "DAILY"
        ? 3_600_000
        : policy === "SECONDLY"
          ? 1_000
          : Number(headers.get("x-hubspot-ratelimit-interval-milliseconds") ?? 10_000));
    return new ConnectorError(`${where}: ${msg}`, true, 429, {
      code: "RATE_LIMIT",
      rateLimited: true,
      retryAfterMs: wait,
    });
  }
  if (status === 409) {
    const id = /Existing ID:\s*(\d+)/i.exec(msg)?.[1];
    const object = /\/objects\/([a-z_]+)/.exec(req.path)?.[1] ?? "contacts";
    return new ConnectorError(`${where}: ${msg}`, false, 409, {
      code: "CONFLICT",
      details: [detail("CONFLICT", msg)],
      ...(id ? { duplicates: [{ object, id, confidence: 100, rule: "unique property" }] } : {}),
    });
  }
  if (status >= 500) return new ConnectorError(`${where}: ${msg}`, true, status, { code: "UNAVAILABLE" });
  const details = Array.isArray(body?.errors)
    ? body.errors.map((e: any) =>
        detail(e.code ?? e.error, String(e.message ?? ""), e.context?.propertyName ?? (e.name ? [e.name] : undefined)),
      )
    : [detail(body?.category, msg)];
  // "Property values were not valid: [{...}]" carries the per-property reasons as JSON
  const inner = /Property values were not valid: (\[.*\])/s.exec(msg)?.[1];
  if (inner) {
    try {
      for (const x of JSON.parse(inner))
        details.push(detail(x.error, String(x.message), x.name ? [x.name] : undefined));
    } catch {
      /* nothing to do */
    }
  }
  const code =
    status === 401
      ? "AUTH"
      : status === 403
        ? "FORBIDDEN"
        : status === 404
          ? "NOT_FOUND"
          : (body?.category ?? "VALIDATION_ERROR");
  return new ConnectorError(`${where}: ${code}: ${msg}`, false, status, { code, details });
}

export function rateSignal(res: Response, now: number) {
  const rem = res.headers.get("x-hubspot-ratelimit-remaining");
  const interval = Number(res.headers.get("x-hubspot-ratelimit-interval-milliseconds") ?? 10_000);
  if (rem !== null && Number(rem) <= 0)
    return { pauseUntilMs: now + interval, reason: "X-HubSpot-RateLimit-Remaining: 0" };
  const daily = res.headers.get("x-hubspot-ratelimit-daily-remaining");
  if (daily !== null && Number(daily) <= 0) return { pauseUntilMs: now + 3_600_000, reason: "daily quota used up" };
  return undefined;
}

// ---------------------------------------------------------------- response shapes
// The parts of HubSpot API answers this connector reads; other fields are ignored.
export interface HsObject {
  id: string;
  properties?: Record<string, string | null | undefined>;
}
export interface HsPage<T = HsObject> {
  results?: T[];
  paging?: { next?: { after?: string } };
}
export interface HsAssociation {
  toObjectId: string | number;
}
export interface HsProperty {
  name: string;
  label?: string;
  type: string;
  fieldType: string;
  calculated?: boolean;
  hasUniqueValue?: boolean;
  modificationMetadata?: { readOnlyValue?: boolean };
  options?: { value: string; hidden?: boolean }[];
}
export interface HsOwner {
  id: string | number;
  firstName?: string;
  lastName?: string;
  email?: string;
}
