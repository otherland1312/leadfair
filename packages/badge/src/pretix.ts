// pretix adapter (the first technical badge adapter). Resolves the id printed in the badge
// QR through the pretix REST API:
//   GET {baseUrl}/api/v1/organizers/{organizer}/events/{event}/orderpositions/?{lookup}={id}
//   Authorization: Token <API token of a pretix team with "view orders">
// `lookup` is `pseudonymization_id` for exhibitor badges (pretix prints it for lead scanning so the
// admission secret is not exposed), or `secret` when the organiser prints ticket secrets.
// Verified against recorded fixtures only (contract test); not yet against a live pretix sandbox.
import type { ContactFields } from "@leadfair/domain";
import { egressFetch } from "@leadfair/egress";
import {
  BadgeLookupError,
  sanitizeFields,
  type BadgeProvider,
  type FetchLike,
  type ResolveResult,
} from "./provider.ts";

export interface PretixOptions {
  baseUrl: string;
  organizer: string;
  event: string;
  lookup?: "pseudonymization_id" | "secret";
  token: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

interface PretixPosition {
  order?: string;
  positionid?: number;
  attendee_name?: string | null;
  attendee_name_parts?: { given_name?: string; family_name?: string } | null;
  attendee_email?: string | null;
  company?: string | null;
  street?: string | null;
  zipcode?: string | null;
  city?: string | null;
  country?: string | null;
  answers?: { question_identifier?: string; answer?: string }[];
}

const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function mapPretixPosition(p: PretixPosition): ContactFields {
  const parts = p.attendee_name_parts ?? {};
  let firstName = s(parts.given_name);
  let lastName = s(parts.family_name);
  if (!firstName && !lastName && s(p.attendee_name)) {
    const words = s(p.attendee_name)!.split(/\s+/);
    lastName = words.pop();
    firstName = words.length ? words.join(" ") : undefined;
  }
  const answer = (re: RegExp) => s(p.answers?.find((a) => re.test(a.question_identifier ?? ""))?.answer);
  const f: ContactFields = {
    firstName,
    lastName,
    email: s(p.attendee_email),
    company: s(p.company),
    jobTitle: answer(/job|title|position/i),
    phone: answer(/phone|tel/i),
    street: s(p.street),
    zip: s(p.zipcode),
    city: s(p.city),
    country: s(p.country),
  };
  return sanitizeFields(Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)));
}

export class PretixProvider implements BadgeProvider {
  readonly kind = "pretix";
  readonly supportsOffline = false;
  private readonly o: Required<Omit<PretixOptions, "fetch">> & { fetch: FetchLike };

  constructor(o: PretixOptions) {
    if (!o.token) throw new Error("pretix token missing");
    this.o = {
      lookup: "pseudonymization_id",
      timeoutMs: 8000,
      ...o,
      baseUrl: o.baseUrl.replace(/\/+$/, ""),
      fetch: o.fetch ?? egressFetch(),
    };
  }

  async resolve(id: string, opts: { signal?: AbortSignal } = {}): Promise<ResolveResult> {
    const { baseUrl, organizer, event, lookup, token } = this.o;
    const url = `${baseUrl}/api/v1/organizers/${encodeURIComponent(organizer)}/events/${encodeURIComponent(event)}/orderpositions/?${lookup}=${encodeURIComponent(id)}`;
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await this.o.fetch(url, {
        headers: { authorization: `Token ${token}`, accept: "application/json" },
        signal: opts.signal ?? AbortSignal.timeout(this.o.timeoutMs),
      });
    } catch (e) {
      throw new BadgeLookupError(`pretix unreachable: ${(e as Error).message}`, true);
    }
    if (res.status === 401 || res.status === 403)
      throw new BadgeLookupError(`pretix rejected the API token (${res.status})`, false);
    if (res.status === 404) throw new BadgeLookupError("pretix organizer or event not found (404)", false);
    if (res.status === 429 || res.status >= 500) throw new BadgeLookupError(`pretix unavailable (${res.status})`, true);
    if (res.status !== 200) throw new BadgeLookupError(`pretix answered ${res.status}`, false);
    const body = (await res.json()) as { results?: PretixPosition[] };
    const hit = body.results?.[0];
    if (!hit) return { status: "not_found" };
    return {
      status: "resolved",
      visitor: { fields: mapPretixPosition(hit), ...(hit.order ? { ref: `${hit.order}-${hit.positionid ?? 1}` } : {}) },
    };
  }
}
