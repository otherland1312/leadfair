// Connector errors. `retryable` decides between a job retry (with backoff) and the error queue.
// Details are optional; the basic constructor takes (message, retryable, status).

export interface CrmErrorDetail {
  /** CRM error code, e.g. REQUIRED_FIELD_MISSING (Salesforce) or VALIDATION_ERROR (HubSpot) */
  code?: string;
  message: string;
  fields?: string[];
}

/** A CRM-side duplicate rule rejected a create and named the records it matched. */
export interface DuplicateHint {
  object: string;
  id: string;
  /** the CRM's own confidence, 0..100 (Salesforce matchConfidence) */
  confidence?: number;
  rule?: string;
}

export interface ConnectorErrorOptions {
  code?: string;
  // @relation(REQ-NF-003, scope=range_start)
  /** 429 / quota: the CRM asked us to slow down. Time spent here is excluded. */
  rateLimited?: boolean;
  // @relation(REQ-NF-003, scope=range_end)
  retryAfterMs?: number;
  /** the request may have been processed (timeout or connection loss after sending a write) */
  ambiguous?: boolean;
  details?: CrmErrorDetail[];
  duplicates?: DuplicateHint[];
  /** not a failure: try again after this many ms without using an attempt (lease held, search index lag) */
  deferMs?: number;
}

export class ConnectorError extends Error {
  readonly retryable: boolean;
  readonly status?: number;
  readonly code?: string;
  readonly rateLimited: boolean;
  readonly retryAfterMs?: number;
  readonly ambiguous: boolean;
  readonly details: CrmErrorDetail[];
  readonly duplicates: DuplicateHint[];
  readonly deferMs?: number;
  constructor(message: string, retryable: boolean, status?: number, o: ConnectorErrorOptions = {}) {
    super(message);
    this.name = "ConnectorError";
    this.retryable = retryable;
    this.status = status;
    this.code = o.code;
    this.rateLimited = o.rateLimited ?? false;
    this.retryAfterMs = o.retryAfterMs;
    this.ambiguous = o.ambiguous ?? false;
    this.details = o.details ?? [];
    this.duplicates = o.duplicates ?? [];
    this.deferMs = o.deferMs;
  }

  /** mask secrets in the message and details; returns this */
  scrub(secrets: Iterable<string> = []): this {
    this.message = redactText(this.message, secrets);
    for (const d of this.details) d.message = redactText(d.message, secrets);
    return this;
  }
}

// ---------------------------------------------------------------- redaction
const TOKEN_PATTERNS: RegExp[] = [
  /(bearer\s+)[A-Za-z0-9._~+/=!-]{8,}/gi,
  /((?:access|refresh|id)_?token["'=:\s]+)[A-Za-z0-9._~+/=!-]{8,}/gi,
  /((?:client_secret|code_verifier|password)["'=:\s]+)[^\s"'&,;]{4,}/gi,
  /\b(pat-[a-z0-9]{2,4}-)[0-9a-f-]{20,}/gi, // HubSpot private-app tokens
  /(\/oauth\/v1\/(?:access|refresh)-tokens\/)[^\s/?"']+/gi,
  /\b(00D[A-Za-z0-9]{12,15}!)[A-Za-z0-9._-]{20,}/g, // Salesforce session ids
];

/** Mask known secret values and anything that looks like a credential. Used for every error text we store or show. */
export function redactText(text: string, secrets: Iterable<string> = []): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("[redacted]");
  for (const re of TOKEN_PATTERNS) out = out.replace(re, "$1[redacted]");
  return out;
}

/** Mapping / validation problems found before any CRM call. Never retryable. */
export class MappingError extends ConnectorError {
  constructor(message: string, details: CrmErrorDetail[] = []) {
    super(message, false, undefined, { code: "MAPPING", details });
    this.name = "MappingError";
  }
}
