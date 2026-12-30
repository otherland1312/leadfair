// @relation(REQ-F-062, scope=file)
// Base for in-process CRM simulators (HubSpot, Salesforce). They speak the vendor's HTTP API shapes
// closely enough for the connectors, and add what sandboxes cannot: injected faults, latency,
// search-index lag, and responses lost after the write was applied (chaos).
// They also produce the synthetic contract fixtures until real sandbox recordings exist.
import type { Fetch } from "../http.ts";
import type { SimulatorControl } from "./contract.ts";

/** What the chaos hook can do to one request. */
export type ChaosAction = "error503" | "error429" | "error400" | "reset" | "lost" | undefined;

export interface SimRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: any;
  rawBody: string;
  token?: string;
}

export interface SimResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** e.g. HubSpot search responses carry no rate-limit headers */
  noExtraHeaders?: boolean;
}

export abstract class SimulatorBase implements SimulatorControl {
  /** per-request latency in ms */
  latency: () => number = () => 0;
  /** chaos hook: called for every API request with "<METHOD> <route>" */
  chaos?: (op: string, req: SimRequest) => ChaosAction;
  readonly log: { method: string; path: string; status: number; at: number }[] = [];
  protected faults: { status: number; retryAfterSec?: number; times: number }[] = [];
  protected accessTokens = new Set<string>();
  protected refreshTokens = new Set<string>();
  protected seq = 0;

  failNext(status: number, o: { retryAfterSec?: number; times?: number } = {}) {
    this.faults.push({
      status,
      ...(o.retryAfterSec !== undefined ? { retryAfterSec: o.retryAfterSec } : {}),
      times: o.times ?? 1,
    });
  }
  expireToken() {
    this.accessTokens.clear();
  }
  /** the account revoked our app: refresh tokens stop working too */
  revokeAll() {
    this.accessTokens.clear();
    this.refreshTokens.clear();
  }
  /** accept a static (private-app / session) token */
  registerToken(t: string) {
    this.accessTokens.add(t);
    return t;
  }
  /** does this simulated account own the token / code / refresh token? (routing between several simulated accounts) */
  owns(credential: string): boolean {
    return this.accessTokens.has(credential) || this.refreshTokens.has(credential) || this.ownsCode(credential);
  }
  protected ownsCode(_code: string): boolean {
    return false;
  }
  protected issueTokens(prefix: string) {
    const access = `${prefix}-at-${++this.seq}`;
    const refresh = `${prefix}-rt-${++this.seq}`;
    this.accessTokens.add(access);
    this.refreshTokens.add(refresh);
    return { access, refresh };
  }

  protected abstract route(r: SimRequest): Promise<SimResponse> | SimResponse;
  /** "<METHOD> <route pattern>" for chaos hooks and logs */
  protected abstract opName(r: SimRequest): string;
  protected abstract isPublic(r: SimRequest): boolean;
  protected abstract unauthorized(): SimResponse;
  protected abstract faultBody(status: number): unknown;
  protected extraHeaders(): Record<string, string> {
    return {};
  }

  fetch: Fetch = async (url, init = {}) => {
    const u = new URL(url);
    const headers = new Headers(init.headers);
    const rawBody = init.body === undefined || init.body === null ? "" : String(init.body);
    let body: any = undefined;
    if (rawBody) {
      body = (headers.get("content-type") ?? "").includes("x-www-form-urlencoded")
        ? Object.fromEntries(new URLSearchParams(rawBody))
        : JSON.parse(rawBody);
    }
    const auth = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1];
    const r: SimRequest = {
      method: (init.method ?? "GET").toUpperCase(),
      path: decodeURIComponent(u.pathname),
      query: u.searchParams,
      headers,
      body,
      rawBody,
      ...(auth ? { token: auth } : {}),
    };
    const ms = this.latency();
    if (ms > 0) await new Promise((res) => setTimeout(res, ms));
    if (init.signal?.aborted)
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const respond = (s: SimResponse) => {
      this.log.push({ method: r.method, path: r.path, status: s.status, at: Date.now() });
      const h = {
        "content-type": "application/json;charset=utf-8",
        ...(s.noExtraHeaders ? {} : this.extraHeaders()),
        ...(s.headers ?? {}),
      };
      return new Response(s.status === 204 || s.body === undefined ? null : JSON.stringify(s.body), {
        status: s.status,
        headers: h,
      });
    };
    if (!this.isPublic(r)) {
      const f = this.faults[0];
      if (f) {
        if (--f.times <= 0) this.faults.shift();
        return respond({
          status: f.status,
          body: this.faultBody(f.status),
          headers: f.retryAfterSec !== undefined ? { "retry-after": String(f.retryAfterSec) } : {},
        });
      }
      if (!r.token || !this.accessTokens.has(r.token)) return respond(this.unauthorized());
    }
    const action = this.isPublic(r) ? undefined : this.chaos?.(this.opName(r), r);
    if (action === "reset") {
      this.log.push({ method: r.method, path: r.path, status: 0, at: Date.now() });
      throw new TypeError("fetch failed: socket hang up (simulated)");
    }
    if (action === "error503" || action === "error429" || action === "error400") {
      const status = action === "error503" ? 503 : action === "error429" ? 429 : 400;
      return respond({
        status,
        body: this.faultBody(status),
        headers: action === "error429" ? { "retry-after": "1" } : {},
      });
    }
    const out = await this.route(r);
    if (action === "lost") {
      this.log.push({ method: r.method, path: r.path, status: -out.status, at: Date.now() });
      throw Object.assign(new Error("The operation was aborted due to timeout (simulated, write applied)"), {
        name: "TimeoutError",
      });
    }
    return respond(out);
  };
}

/** Case-insensitive equality the way CRM string filters behave. */
export const ieq = (a: unknown, b: unknown) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
