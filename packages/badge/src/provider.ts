// @relation(REQ-F-023, scope=file)
// BadgeProvider seam (SPEC-13). One adapter per registration system; the server resolves badge ids
// through the provider configured for the event. Devices never hold provider credentials: they
// queue the raw id offline, and the server resolves it on sync.
import { z } from "zod";
import { CONTACT_FIELD_KEYS, type ContactFields } from "@leadfair/domain";

/** Visitor data as the provider returns it, already mapped to contact fields. */
export interface VisitorData {
  fields: ContactFields;
  /** provider reference for audit (order code, attendee id); never PII */
  ref?: string;
}

export type ResolveResult = { status: "resolved"; visitor: VisitorData } | { status: "not_found" };

/** Lookup failed for a reason that may go away (provider down, rate limit, timeout). */
export class BadgeLookupError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

export interface BadgeProvider {
  readonly kind: string;
  /** true when ids can be resolved from a local cache without the network (none in the MVP) */
  readonly supportsOffline: boolean;
  resolve(id: string, opts?: { signal?: AbortSignal }): Promise<ResolveResult>;
}

/** Minimal fetch signature, injectable for contract tests with fixtures. */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{
  status: number;
  json(): Promise<unknown>;
  headers?: { get(name: string): string | null };
}>;

/**
 * Secrets are referenced, never stored in config rows: "secret:<name>" names a write-only secret in
 * the tenant's encrypted store, bound to one host. Server env variables are never reachable.
 */
export type SecretResolver = (ref: string) => { value: string; allowedHost: string } | undefined;
export const SECRET_REF = /^secret:[a-z0-9_-]{1,64}$/;

// ---------------------------------------------------------------- configuration (per event)
export const PretixConfig = z.object({
  provider: z.literal("pretix"),
  baseUrl: z.url().refine((u) => /^https?:\/\//.test(u), "http(s) only"),
  organizer: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  event: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  /** how the badge QR identifies the attendee: pseudonymization id (exhibitor badges) or ticket secret */
  lookup: z.enum(["pseudonymization_id", "secret"]).default("pseudonymization_id"),
  tokenRef: z.string().regex(SECRET_REF),
});

export const HttpLookupConfig = z.object({
  provider: z.literal("http"),
  /** e.g. https://registration.example/api/badges/{id}; {id} is URL-encoded */
  urlTemplate: z.string().regex(/^https?:\/\/[^\s]+\{id\}[^\s]*$/),
  tokenRef: z.string().regex(SECRET_REF).optional(),
  /** contact field -> dot path into the JSON response */
  fieldMap: z.record(z.string(), z.string().regex(/^[A-Za-z0-9_.[\]-]{1,100}$/)),
});

export const FakeConfig = z.object({ provider: z.literal("fake") });

export const BadgePatternConfig = z.object({
  regex: z.string().min(1).max(500),
  group: z.number().int().min(0).max(9).optional(),
  provider: z.string().max(40).optional(),
});

export const BadgeProviderConfig = z.object({
  provider: z.discriminatedUnion("provider", [PretixConfig, HttpLookupConfig, FakeConfig]),
  patterns: z.array(BadgePatternConfig).max(20).default([]),
});
export type BadgeProviderConfig = z.infer<typeof BadgeProviderConfig>;

const CONTROL = /[\u0000-\u001f\u007f]/g;
/**
 * Provider answers are untrusted: keep only short, printable strings per contact field, a plausible
 * e-mail and an http(s) website (never copy raw provider JSON into a lead).
 */
export function sanitizeFields(f: Record<string, unknown>): ContactFields {
  const out: Record<string, string> = {};
  for (const k of CONTACT_FIELD_KEYS) {
    const v = f[k];
    if (typeof v !== "string") continue;
    const s = v
      .replace(CONTROL, " ")
      .trim()
      .slice(0, k === "email" ? 254 : 200);
    if (!s) continue;
    if (k === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) continue;
    if (k === "website" && !/^https?:\/\/[^\s]+$/i.test(s)) continue;
    out[k] = s;
  }
  return out as ContactFields;
}
