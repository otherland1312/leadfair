// @relation(REQ-F-022, scope=file)
// Generic HTTP lookup (an admin configures a URL template and a field map, no code),
// the fake provider (SPEC-13 seam for tests and demos), and the factory that builds a provider
// from an event's stored configuration.
import { CONTACT_FIELD_KEYS, type ContactFields } from "@leadfair/domain";
import { PretixProvider } from "./pretix.ts";
import { egressFetch } from "@leadfair/egress";
import {
  BadgeLookupError,
  type BadgeProvider,
  type BadgeProviderConfig,
  type FetchLike,
  type ResolveResult,
  type SecretResolver,
  type VisitorData,
  sanitizeFields,
} from "./provider.ts";
export { sanitizeFields };

export class HttpLookupProvider implements BadgeProvider {
  readonly kind = "http";
  readonly supportsOffline = false;
  private readonly urlTemplate: string;
  private readonly fieldMap: Record<string, string>;
  private readonly token: string | undefined;
  private readonly fetchFn: FetchLike;

  constructor(o: { urlTemplate: string; fieldMap: Record<string, string>; token?: string; fetch?: FetchLike }) {
    this.urlTemplate = o.urlTemplate;
    this.fieldMap = o.fieldMap;
    this.token = o.token;
    this.fetchFn = o.fetch ?? egressFetch();
  }

  async resolve(id: string, opts: { signal?: AbortSignal } = {}): Promise<ResolveResult> {
    const url = this.urlTemplate.replace("{id}", encodeURIComponent(id));
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await this.fetchFn(url, {
        headers: { accept: "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        signal: opts.signal ?? AbortSignal.timeout(8000),
      });
    } catch (e) {
      throw new BadgeLookupError(`lookup unreachable: ${(e as Error).message}`, true);
    }
    if (res.status === 404) return { status: "not_found" };
    if (res.status === 429 || res.status >= 500) throw new BadgeLookupError(`lookup unavailable (${res.status})`, true);
    if (res.status !== 200) throw new BadgeLookupError(`lookup answered ${res.status}`, false);
    const body = await res.json();
    const fields: Record<string, string> = {};
    for (const [field, path] of Object.entries(this.fieldMap)) {
      if (!(CONTACT_FIELD_KEYS as readonly string[]).includes(field)) continue;
      const v = dig(body, path);
      if (typeof v === "string" && v.trim()) fields[field] = v.trim();
      else if (typeof v === "number") fields[field] = String(v);
    }
    const clean = sanitizeFields(fields);
    return Object.keys(clean).length ? { status: "resolved", visitor: { fields: clean } } : { status: "not_found" };
  }
}

function dig(o: unknown, path: string): unknown {
  let cur: unknown = o;
  for (const part of path.replace(/\[(\d+)\]/g, ".$1").split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** In-memory provider with failure injection: "down" throws a retryable error until healed. */
export class FakeBadgeProvider implements BadgeProvider {
  readonly kind = "fake";
  readonly supportsOffline = false;
  readonly visitors = new Map<string, VisitorData>();
  down = false;
  /** fail the next n calls with a retryable error */
  failNext = 0;
  calls = 0;

  constructor(visitors: Record<string, ContactFields> = FAKE_VISITORS) {
    for (const [id, fields] of Object.entries(visitors)) this.visitors.set(id, { fields, ref: `fake-${id}` });
  }

  async resolve(id: string): Promise<ResolveResult> {
    this.calls++;
    if (this.down) throw new BadgeLookupError("fake provider down", true);
    if (this.failNext > 0) {
      this.failNext--;
      throw new BadgeLookupError("fake provider flaky", true);
    }
    const v = this.visitors.get(id);
    return v ? { status: "resolved", visitor: v } : { status: "not_found" };
  }
}

/** Demo visitors of the fake provider (also used by the dev seed and the Maestro flows). */
export const FAKE_VISITORS: Record<string, ContactFields> = {
  "LC-1001": {
    firstName: "Anna",
    lastName: "Becker",
    email: "a.becker@kessler-antriebe.example",
    company: "Kessler Antriebstechnik GmbH",
    jobTitle: "Head of Procurement",
  },
  "LC-1002": {
    firstName: "Jonas",
    lastName: "Weber",
    email: "j.weber@weber-logistik.example",
    company: "Weber & Söhne Logistik",
  },
  "LC-1003": {
    firstName: "Kenji",
    lastName: "Sato",
    email: "k.sato@daido-robotics.example",
    company: "Daido Robotics",
  },
};

/** One fake per event key, so a test or the dev server can flip it "down" and back. */
const fakes = new Map<string, FakeBadgeProvider>();
export function sharedFake(key: string): FakeBadgeProvider {
  let f = fakes.get(key);
  if (!f) fakes.set(key, (f = new FakeBadgeProvider()));
  return f;
}

/** The secret may only be sent to the host it was stored for. */
function secretFor(ref: string, url: string, secrets: SecretResolver): string {
  const sec = secrets(ref);
  if (!sec) throw new BadgeLookupError(`secret ${ref} is not stored for this workspace`, false);
  const host = new URL(url.replace("{id}", "x")).hostname.toLowerCase();
  if (host !== sec.allowedHost.toLowerCase())
    throw new BadgeLookupError(`secret ${ref} may only be sent to ${sec.allowedHost}`, false);
  return sec.value;
}

export function createProvider(
  cfg: BadgeProviderConfig["provider"],
  secrets: SecretResolver,
  o: { fetch?: FetchLike; fakeKey?: string } = {},
): BadgeProvider {
  switch (cfg.provider) {
    case "pretix": {
      const token = secretFor(cfg.tokenRef, cfg.baseUrl, secrets);
      return new PretixProvider({
        baseUrl: cfg.baseUrl,
        organizer: cfg.organizer,
        event: cfg.event,
        lookup: cfg.lookup,
        token,
        ...(o.fetch ? { fetch: o.fetch } : {}),
      });
    }
    case "http": {
      const token = cfg.tokenRef ? secretFor(cfg.tokenRef, cfg.urlTemplate, secrets) : undefined;
      return new HttpLookupProvider({
        urlTemplate: cfg.urlTemplate,
        fieldMap: cfg.fieldMap,
        ...(token ? { token } : {}),
        ...(o.fetch ? { fetch: o.fetch } : {}),
      });
    }
    case "fake":
      return sharedFake(o.fakeKey ?? "default");
  }
}

/** No secrets at all (fake provider, or a provider without credentials). */
export const noSecrets: SecretResolver = () => undefined;
