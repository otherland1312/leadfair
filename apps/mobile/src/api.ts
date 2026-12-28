// HTTP client for the Core API. The base URL comes from the session (see DEFAULT_API in build-env.ts).
// Auth: a session token or a device API key (Bearer).
import { HttpError, type SyncApi } from "@leadfair/capture-core";
import type { MutationBatch, MutationResponse } from "@leadfair/sync-core";

export interface ApiClient extends SyncApi {
  base: string;
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

export function apiClient(base: string, token: string | null): ApiClient {
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const ra = Number(res.headers.get("retry-after"));
      throw new HttpError(
        res.status,
        (json && json.error) || `HTTP ${res.status}`,
        Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined,
      );
    }
    return json as T;
  };
  return {
    base,
    get: (p) => call("GET", p),
    post: (p, b) => call("POST", p, b),
    postMutations: (batch: MutationBatch) => call<MutationResponse>("POST", "/api/sync/mutations", batch),
  };
}
