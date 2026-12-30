// @relation(US-122-AC2, scope=file)
// Authenticated API client with a deadline per call (sign-in completes or names a reason within
// 10 s; never a silent wait, XG-SM-4). A call that does not answer in time fails with `Unreachable`, which the
// screens turn into "The server does not answer. Check Wi-Fi or try again." Same shape as src/api.ts.
import { HttpError, type SyncApi } from "@leadfair/capture-core";
import type { MutationBatch, MutationResponse } from "@leadfair/sync-core";

/** No answer within the deadline, or no network at all. */
export class Unreachable extends Error {
  readonly offline: boolean;
  constructor(message: string, offline: boolean) {
    super(message);
    this.offline = offline;
  }
}

export interface SessionApi extends SyncApi {
  base: string;
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  // @relation(US-248, scope=range_start)
  /** Own profile (phone number) */
  put?<T>(path: string, body: unknown): Promise<T>;
  // @relation(US-248, scope=range_end)
}

export const CALL_TIMEOUT_MS = 8_000;

type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; headers: { get(n: string): string | null }; text(): Promise<string> }>;

/**
 * `onUnauthorized`: called on a 401 answer to a call made with a session token, so the app can end the
 * session once and say so; calls without a token never report it.
 */
export function sessionApi(
  base: string,
  token: string | null,
  o: { timeoutMs?: number; fetch?: Fetch; tenantId?: string | null; onUnauthorized?: () => void } = {},
): SessionApi {
  const f: Fetch = o.fetch ?? ((u, i) => fetch(u, i));
  const call = async <T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = o.timeoutMs ?? CALL_TIMEOUT_MS,
  ): Promise<T> => {
    const ctl = new AbortController();
    const h = setTimeout(() => ctl.abort(), timeoutMs);
    let res: Awaited<ReturnType<Fetch>>;
    try {
      res = await f(`${base}${path}`, {
        method,
        // the app always names the workspace it works in
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(o.tenantId ? { "x-tenant-id": o.tenantId } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: ctl.signal,
      });
    } catch (e) {
      throw new Unreachable(ctl.signal.aborted ? "timeout" : (e as Error).message, !ctl.signal.aborted);
    } finally {
      clearTimeout(h);
    }
    const text = await res.text();
    let json: { error?: string } | null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      if (res.status === 401 && token) o.onUnauthorized?.();
      const ra = Number(res.headers.get("retry-after"));
      const err = new HttpError(
        res.status,
        (json && json.error) || `HTTP ${res.status}`,
        Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined,
      );
      (err as HttpError & { body?: unknown }).body = json;
      throw err;
    }
    return json as T;
  };
  return {
    base,
    get: (p) => call("GET", p),
    post: (p, b) => call("POST", p, b ?? {}),
    put: (p, b) => call("PUT", p, b),
    // mutation batches can be large (card images): a longer deadline, the uploader retries anyway
    postMutations: (batch: MutationBatch) => call<MutationResponse>("POST", "/api/sync/mutations", batch, 30_000),
  };
}

/** The error body of an HttpError from this client (e.g. `{ error: "invite_expired", inviter }`). */
export const errorBody = (
  e: unknown,
): { error?: string; inviter?: string; workspaces?: { tenantId: string; name: string | null }[] } =>
  ((e as { body?: unknown })?.body as { error?: string; inviter?: string }) ?? {};

/** Resolve or reject within `ms`; the reason names the step that hung. */
export function withDeadline<T>(p: Promise<T>, ms: number, step: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const h = setTimeout(
      () => reject(new Unreachable(`${step} took longer than ${Math.round(ms / 1000)} s`, false)),
      ms,
    );
    p.then(
      (v) => (clearTimeout(h), resolve(v)),
      (e) => (clearTimeout(h), reject(e)),
    );
  });
}

/** A sleep that a sign-out can cut short (the upload backoff must never hold a sign-out, the 45 s hang). */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const h = setTimeout(done, ms);
    function done() {
      clearTimeout(h);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}
