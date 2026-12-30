// @relation(REQ-F-062, scope=file)
// HTTP client shared by the connectors: bearer token with central refresh, rate limiting, timeouts
// and a retry policy that never repeats an ambiguous write.
//   - 401: refresh the token once, then repeat (the CRM did not process the request)
//   - 429: pause the limiter; repeat inline when the wait is short, else throw rateLimited
//   - 5xx / network / timeout: repeat inline only for idempotent requests (GET, PATCH by id,
//     searches). A POST that may have been processed is surfaced as `ambiguous`; the sync journal
//     then re-finds the record on the next attempt instead of creating it again.
import { ConnectorError, redactText, type CrmErrorDetail } from "./errors.ts";
import { currentMeter, realClock, NoRateLimiter, type Clock, type RateLimiter } from "./ratelimit.ts";
import type { TokenProvider } from "./types.ts";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpRequest {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | number | undefined>;
  json?: unknown;
  form?: Record<string, string>;
  headers?: Record<string, string>;
  /** safe to repeat after a timeout or 5xx. Default: true for GET/PUT/PATCH/DELETE, false for POST */
  idempotent?: boolean;
  /** rate-limit bucket (default "default") */
  bucket?: string;
  /** no bearer token (OAuth token endpoint) */
  anonymous?: boolean;
  /** path shown in error messages when the real path carries an identifier that must not be stored */
  redactPath?: string;
  /** extra values to mask in any error text (e.g. a token sent in a header of an anonymous call) */
  secrets?: string[];
}

const SECRET_FORM_KEYS = new Set([
  "client_secret",
  "code",
  "code_verifier",
  "refresh_token",
  "token",
  "access_token",
  "password",
]);

/**
 * A successful response. `json` is the parsed body, or null when the body is empty or not JSON. The type
 * parameter states the shape the caller expects from that endpoint; it is not checked at run time.
 */
export interface HttpResponse<T = unknown> {
  status: number;
  headers: Headers;
  json: T | null;
  text: string;
}

export interface RateSignal {
  /** pause all calls until this time */
  pauseUntilMs?: number;
  reason?: string;
}

export interface HttpClientOptions {
  name: string;
  base: string | (() => Promise<string>);
  tokens?: TokenProvider;
  fetch?: Fetch;
  limiter?: RateLimiter;
  clock?: Clock;
  timeoutMs?: number;
  maxInlineRetries?: number;
  /** inline wait limit for 429 Retry-After */
  maxInlineWaitMs?: number;
  /** read CRM limit headers on every response */
  onResponse?: (res: Response, now: number) => RateSignal | void;
  /** turn a non-2xx response into a ConnectorError */
  classify: (req: HttpRequest, status: number, body: unknown, text: string, headers: Headers) => ConnectorError;
}

export class HttpClient {
  private readonly o: Required<Omit<HttpClientOptions, "tokens" | "onResponse">> &
    Pick<HttpClientOptions, "tokens" | "onResponse">;
  constructor(o: HttpClientOptions) {
    this.o = {
      fetch: (u, i) => fetch(u, i),
      limiter: new NoRateLimiter(),
      clock: realClock,
      timeoutMs: 20_000,
      maxInlineRetries: 2,
      maxInlineWaitMs: 2_000,
      ...o,
    };
  }

  async base(): Promise<string> {
    return typeof this.o.base === "string" ? this.o.base : this.o.base();
  }

  async request<T = unknown>(req: HttpRequest): Promise<HttpResponse<T>> {
    const idempotent = req.idempotent ?? req.method !== "POST";
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const canRetry = attempt < this.o.maxInlineRetries;
      await this.o.limiter.acquire(req.bucket ?? "default");
      const url = await this.url(req);
      const headers: Record<string, string> = { accept: "application/json", ...(req.headers ?? {}) };
      // every credential of this call is masked in any error text built from it
      const secrets = new Set<string>(req.secrets ?? []);
      for (const [k, v] of Object.entries(req.form ?? {})) if (SECRET_FORM_KEYS.has(k)) secrets.add(v);
      let token: string | undefined;
      if (!req.anonymous && this.o.tokens) {
        token = await this.o.tokens.get();
        headers.authorization = `Bearer ${token}`;
        secrets.add(token);
      }
      const shown: HttpRequest = { ...req, path: req.redactPath ?? req.path };
      let body: string | undefined;
      if (req.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(req.json);
      } else if (req.form) {
        headers["content-type"] = "application/x-www-form-urlencoded";
        body = new URLSearchParams(req.form).toString();
      }
      const t0 = this.o.clock.now();
      let res: Response;
      try {
        res = await this.o.fetch(url, {
          method: req.method,
          headers,
          body,
          signal: AbortSignal.timeout(this.o.timeoutMs),
        });
      } catch (e) {
        currentMeter()?.addCall(this.o.clock.now() - t0);
        const timeout = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError";
        if (idempotent && canRetry) {
          await this.backoff(attempt);
          continue;
        }
        throw new ConnectorError(
          `${this.o.name} ${req.method} ${shown.path}: ${timeout ? "timeout" : `network: ${redactText((e as Error).message, secrets)}`}`,
          true,
          undefined,
          {
            code: timeout ? "TIMEOUT" : "NETWORK",
            ambiguous: !idempotent,
          },
        ).scrub(secrets);
      }
      currentMeter()?.addCall(this.o.clock.now() - t0);
      const signal = this.o.onResponse?.(res, this.o.clock.now());
      if (signal?.pauseUntilMs) await this.o.limiter.pause(signal.pauseUntilMs, signal.reason ?? "limit header");
      const text = await res.text();
      let json: unknown = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      if (res.ok) return { status: res.status, headers: res.headers, json: json as T | null, text };

      if (res.status === 401 && !refreshed && this.o.tokens && !req.anonymous) {
        refreshed = true;
        await this.o.tokens.refresh(token);
        attempt--; // a refresh is not a retry
        continue;
      }
      const err = this.o.classify(shown, res.status, json, text, res.headers).scrub(secrets);
      if (err.rateLimited) {
        const wait = err.retryAfterMs ?? 1000;
        await this.o.limiter.pause(this.o.clock.now() + wait, "429");
        if (canRetry && wait <= this.o.maxInlineWaitMs) {
          currentMeter()?.addRateLimited(wait);
          await this.o.clock.sleep(wait);
          continue;
        }
        throw err;
      }
      if (err.retryable && idempotent && canRetry) {
        await this.backoff(attempt);
        continue;
      }
      throw err;
    }
  }

  /**
   * The request URL. Absolute paths (e.g. a pagination link from a response) are accepted only on the
   * origin of the base, so the bearer token never goes to a host the connector did not choose.
   */
  private async url(req: HttpRequest) {
    const base = await this.base();
    const origin = new URL(base).origin;
    let u: URL;
    try {
      u = /^[a-z][a-z0-9+.-]*:/i.test(req.path) ? new URL(req.path) : new URL(base + req.path);
    } catch {
      u = new URL("invalid:");
    }
    if (u.origin !== origin) {
      throw new ConnectorError(`${this.o.name} ${req.method}: URL outside ${origin} refused`, false, undefined, {
        code: "BAD_HOST",
      });
    }
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  private async backoff(attempt: number) {
    const m = currentMeter();
    if (m) m.retries++;
    // full jitter, 200 ms base, capped at 2 s
    await this.o.clock.sleep(Math.round(Math.random() * Math.min(2_000, 200 * 2 ** attempt)));
  }
}

/**
 * The id of a record the CRM just created. A success answer without an id is treated as an ambiguous
 * write: the sync journal then re-finds the record instead of creating it again.
 */
export function createdId(json: { id?: unknown } | null | undefined, where: string): string {
  const id = json?.id;
  if (id === undefined || id === null || id === "")
    throw new ConnectorError(`${where}: the CRM answered without a record id`, true, undefined, {
      code: "NO_ID",
      ambiguous: true,
    });
  return String(id);
}

/** The answer of an OAuth 2.0 token endpoint (RFC 6749 section 5.1) plus the CRM-specific fields we read. */
export interface OAuthTokenAnswer {
  access_token: string;
  refresh_token?: string;
  expires_in?: number | string;
  scope?: string;
  /** Salesforce: the org's instance URL */
  instance_url?: string;
  /** Salesforce: identity URL https://login.salesforce.com/id/<orgId>/<userId> */
  id?: string;
}

/** Narrow a token endpoint answer; a success answer without an access token is an OAuth error. */
export function tokenAnswer(json: unknown, where: string): OAuthTokenAnswer {
  const j = json as Partial<OAuthTokenAnswer> | null;
  if (!j || typeof j.access_token !== "string" || !j.access_token)
    throw new ConnectorError(`${where}: no access token in the answer`, false, undefined, { code: "OAUTH" });
  return j as OAuthTokenAnswer;
}

/** Retry-After: seconds or HTTP date. */
export function retryAfterMs(h: Headers, now = Date.now()): number | undefined {
  const v = h.get("retry-after");
  if (!v) return undefined;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, t - now);
}

export function detail(code: string | undefined, message: string, fields?: string[]): CrmErrorDetail {
  return { ...(code ? { code } : {}), message, ...(fields?.length ? { fields } : {}) };
}
