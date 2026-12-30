// @relation(US-249, scope=file)
// FCM HTTP v1 provider (Android). Auth: OAuth2 JWT-bearer grant with the service account (RS256, scope
// firebase.messaging), access token cached until 60 s before it expires; a 401 on send drops it and retries once.
// Send: POST {base}/v1/projects/{projectId}/messages:send, one token per request. Error mapping (FCM v1 docs):
//   404 / errorCode UNREGISTERED, 400 INVALID_ARGUMENT about the registration token                    -> invalid_token
//   403 SENDER_ID_MISMATCH (wrong FCM project / service account: a deploy error)                       -> failed (token kept)
//   429 QUOTA_EXCEEDED, 500 INTERNAL, 503 UNAVAILABLE, network errors, no answer within the timeout     -> retry (Retry-After)
//   any other status                                                                                     -> failed
// Message shape: a data-only message, high priority. expo-notifications on the phone builds the
// notification from data.title / data.message with the action category (data.categoryId: help -> "On my way",
// key_account -> "Call" / "I'm coming"), the per-kind Android channel (data.channelId) and the collapse key as its
// identifier (data.tag), so the tap goes through the app's own response handling in background and killed state
// (no FCM click_action, no intent filter to match). The pointer data (kind, ids, url) travels flat beside it.
// Error strings are short codes; never the token, the message text or the response body.
import { createSign } from "node:crypto";
import type { PushMessage, PushProvider, PushResult } from "./provider.ts";

export interface FcmServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface FcmOptions {
  projectId: string;
  serviceAccount: FcmServiceAccount;
  fetch?: typeof fetch;
  now?: () => number;
  base?: string;
  tokenUri?: string;
  /** per request; default 5 s */
  timeoutMs?: number;
}

export const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export function retryAfterMs(v: string | null | undefined): number | undefined {
  if (!v) return undefined;
  const s = Number(v);
  if (Number.isFinite(s) && s >= 0) return Math.round(s * 1000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : undefined;
}

export class FcmProvider implements PushProvider {
  readonly name = "fcm";
  private readonly o: FcmOptions;
  private readonly f: typeof fetch;
  private readonly now: () => number;
  private readonly base: string;
  private readonly tokenUri: string;
  private access: { token: string; until: number } | null = null;

  constructor(o: FcmOptions) {
    this.o = o;
    this.f = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.base = (o.base ?? "https://fcm.googleapis.com").replace(/\/$/, "");
    this.tokenUri = o.tokenUri ?? o.serviceAccount.token_uri ?? "https://oauth2.googleapis.com/token";
  }

  /** the signed JWT assertion of the JWT-bearer grant */
  assertion(): string {
    const iat = Math.floor(this.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(
      JSON.stringify({
        iss: this.o.serviceAccount.client_email,
        scope: FCM_SCOPE,
        aud: this.tokenUri,
        iat,
        exp: iat + 3600,
      }),
    );
    const sig = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(this.o.serviceAccount.private_key);
    return `${head}.${claims}.${b64url(sig)}`;
  }

  private async accessToken(): Promise<string | PushResult> {
    if (this.access && this.access.until > this.now()) return this.access.token;
    let res: Response;
    try {
      res = await this.f(this.tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: this.assertion(),
        }).toString(),
      });
    } catch {
      return { status: "retry", error: "fcm_auth_network" };
    }
    const j = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
    if (!res.ok || !j?.access_token) {
      if (res.status === 429 || res.status >= 500)
        return {
          status: "retry",
          error: `fcm_auth_http_${res.status}`,
          ...opt(retryAfterMs(res.headers.get("retry-after"))),
        };
      return { status: "failed", error: `fcm_auth_http_${res.status}` };
    }
    this.access = { token: j.access_token, until: this.now() + Math.max(0, (j.expires_in ?? 3600) - 60) * 1000 };
    return j.access_token;
  }

  body(m: PushMessage) {
    // never let a pointer field shadow the presentation keys expo-notifications reads
    const {
      title: _t,
      message: _m,
      body: _b,
      categoryId: _c,
      channelId: _ch,
      tag: _tag,
      ...pointer
    } = m.data as Record<string, string>;
    return {
      message: {
        token: m.token,
        data: {
          ...pointer,
          title: m.title,
          message: m.body,
          tag: m.collapseKey,
          channelId: m.channelId ?? "signals",
          ...(m.category ? { categoryId: m.category } : {}),
        },
        android: { priority: "HIGH", ttl: `${Math.max(0, Math.floor(m.ttlSeconds))}s`, collapse_key: m.collapseKey },
      },
    };
  }

  async send(m: PushMessage): Promise<PushResult> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const at = await this.accessToken();
      if (typeof at !== "string") return at;
      let res: Response;
      try {
        res = await this.f(`${this.base}/v1/projects/${encodeURIComponent(this.o.projectId)}/messages:send`, {
          method: "POST",
          headers: { authorization: `Bearer ${at}`, "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify(this.body(m)),
          signal: AbortSignal.timeout(this.o.timeoutMs ?? 5_000),
        });
      } catch {
        return { status: "retry", error: "network" };
      }
      if (res.ok) {
        const j = (await res.json().catch(() => null)) as { name?: string } | null;
        return { status: "sent", ...(j?.name ? { id: j.name } : {}) };
      }
      if (res.status === 401 && attempt === 0) {
        this.access = null;
        continue;
      }
      return mapFcmError(
        res.status,
        (await res.json().catch(() => null)) as FcmErrorBody | null,
        res.headers.get("retry-after"),
      );
    }
    return { status: "failed", error: "fcm_http_401" };
  }
}

interface FcmErrorBody {
  error?: {
    code?: number;
    status?: string;
    message?: string;
    details?: { "@type"?: string; errorCode?: string; fieldViolations?: { field?: string }[] }[];
  };
}

const opt = (ms: number | undefined) => (ms === undefined ? {} : { retryAfterMs: ms });

export function mapFcmError(status: number, b: FcmErrorBody | null, retryAfter: string | null): PushResult {
  const e = b?.error;
  const codes = (e?.details ?? []).map((d) => d.errorCode).filter((x): x is string => typeof x === "string");
  const code = codes[0] ?? e?.status ?? null;
  if (status === 404 || codes.includes("UNREGISTERED")) return { status: "invalid_token", error: "UNREGISTERED" };
  if (codes.includes("SENDER_ID_MISMATCH")) return { status: "failed", error: "SENDER_ID_MISMATCH" };
  if (status === 400) {
    const aboutToken =
      (e?.details ?? []).some((d) => (d.fieldViolations ?? []).some((v) => /token/i.test(v.field ?? ""))) ||
      /registration token/i.test(e?.message ?? "");
    if (aboutToken) return { status: "invalid_token", error: "INVALID_ARGUMENT" };
  }
  if (status === 429 || status >= 500)
    return {
      status: "retry",
      error: code && /^[A-Z_]{3,40}$/.test(code) ? code : `fcm_http_${status}`,
      ...opt(retryAfterMs(retryAfter)),
    };
  return { status: "failed", error: code && /^[A-Z_]{3,40}$/.test(code) ? code : `fcm_http_${status}` };
}
