// @relation(US-249, scope=file)
// APNs provider (iOS): HTTP/2, token-based auth. The provider JWT (ES256, JOSE r||s signature, from the
// .p8 key) is reused for 50 minutes (APNs refuses one refreshed in under 20 minutes and expires it after 60); a 403
// ExpiredProviderToken / InvalidProviderToken makes a fresh one and retries once. Error mapping (APNs docs):
//   410 Unregistered, 400 BadDeviceToken / DeviceTokenNotForTopic    -> invalid_token
//   429 TooManyRequests, 500 InternalServerError, 503 ServiceUnavailable, network -> retry
//   anything else                                                    -> failed (reason code)
// Error strings are APNs reason codes or short codes; never the token or payload.
import { connect, type ClientHttp2Session } from "node:http2";
import { sign } from "node:crypto";
import type { PushMessage, PushProvider, PushResult } from "./provider.ts";
import { retryAfterMs } from "./fcm.ts";

export interface ApnsRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}
export interface ApnsResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}
export type ApnsTransport = (req: ApnsRequest) => Promise<ApnsResponse>;

export interface ApnsOptions {
  keyId: string;
  teamId: string;
  /** PEM of the .p8 key (EC P-256) */
  privateKey: string;
  topic?: string;
  host?: string;
  transport?: ApnsTransport;
  now?: () => number;
}

export const APNS_PRODUCTION = "https://api.push.apple.com";
export const APNS_SANDBOX = "https://api.sandbox.push.apple.com";
const JWT_REUSE_MS = 50 * 60_000;
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** Truncate to at most `max` UTF-8 bytes without splitting a character. */
export function utf8Truncate(s: string, max: number): string {
  if (Buffer.byteLength(s) <= max) return s;
  let out = "";
  for (const ch of s) {
    if (Buffer.byteLength(out + ch) > max) break;
    out += ch;
  }
  return out;
}

/** Default transport: one reused HTTP/2 session per host, reconnected when closed. */
export function http2Transport(
  host: string,
  o: { connectTimeoutMs?: number; requestTimeoutMs?: number } = {},
): ApnsTransport {
  let session: ClientHttp2Session | null = null;
  const open = () =>
    new Promise<ClientHttp2Session>((resolve, reject) => {
      if (session && !session.closed && !session.destroyed) return resolve(session);
      const s = connect(host);
      const t = setTimeout(() => {
        s.destroy();
        reject(new Error("apns_connect_timeout"));
      }, o.connectTimeoutMs ?? 10_000);
      s.once("connect", () => {
        clearTimeout(t);
        session = s;
        s.unref();
        resolve(s);
      });
      s.once("error", (e) => {
        clearTimeout(t);
        session = null;
        reject(e);
      });
      s.on("close", () => {
        if (session === s) session = null;
      });
    });
  return async (req) => {
    const s = await open();
    return new Promise<ApnsResponse>((resolve, reject) => {
      const r = s.request({ ":method": req.method, ":path": req.path, ...req.headers });
      r.setTimeout(o.requestTimeoutMs ?? 15_000, () => r.close());
      let status = 0;
      const headers: Record<string, string> = {};
      let body = "";
      r.on("response", (h) => {
        status = Number(h[":status"]);
        for (const [k, v] of Object.entries(h)) if (!k.startsWith(":") && v !== undefined) headers[k] = String(v);
      });
      r.setEncoding("utf8");
      r.on("data", (c: string) => (body += c));
      r.on("end", () => (status ? resolve({ status, headers, body }) : reject(new Error("apns_no_response"))));
      r.on("error", reject);
      r.end(req.body);
    });
  };
}

export class ApnsProvider implements PushProvider {
  readonly name = "apns";
  private readonly o: ApnsOptions;
  private readonly now: () => number;
  private readonly topic: string;
  private readonly transport: ApnsTransport;
  private jwt: { token: string; at: number } | null = null;

  constructor(o: ApnsOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.topic = o.topic ?? "app.leadfair.capture";
    this.transport = o.transport ?? http2Transport(o.host ?? APNS_PRODUCTION);
  }

  providerToken(): string {
    const now = this.now();
    if (this.jwt && now - this.jwt.at < JWT_REUSE_MS) return this.jwt.token;
    const head = b64url(JSON.stringify({ alg: "ES256", kid: this.o.keyId }));
    const claims = b64url(JSON.stringify({ iss: this.o.teamId, iat: Math.floor(now / 1000) }));
    const sig = sign("sha256", Buffer.from(`${head}.${claims}`), { key: this.o.privateKey, dsaEncoding: "ieee-p1363" });
    const token = `${head}.${claims}.${b64url(sig)}`;
    this.jwt = { token, at: now };
    return token;
  }

  request(m: PushMessage): ApnsRequest {
    const { aps: _ignored, ...data } = m.data as Record<string, string>;
    const body = {
      aps: {
        alert: { title: m.title, body: m.body },
        sound: "default",
        ...(m.category ? { category: m.category } : {}),
        ...(m.data.leadId ? { "thread-id": m.data.leadId } : {}),
      },
      ...data,
    };
    return {
      method: "POST",
      path: `/3/device/${encodeURIComponent(m.token)}`,
      headers: {
        authorization: `bearer ${this.providerToken()}`,
        "apns-topic": this.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(this.now() / 1000) + Math.max(0, Math.floor(m.ttlSeconds))),
        "apns-collapse-id": utf8Truncate(m.collapseKey, 64),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    };
  }

  async send(m: PushMessage): Promise<PushResult> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let res: ApnsResponse;
      try {
        res = await this.transport(this.request(m));
      } catch {
        return { status: "retry", error: "network" };
      }
      if (res.status === 200)
        return { status: "sent", ...(res.headers["apns-id"] ? { id: res.headers["apns-id"] } : {}) };
      let reason: string | null;
      try {
        const r = (JSON.parse(res.body || "{}") as { reason?: unknown }).reason;
        reason = typeof r === "string" && /^[A-Za-z]{2,60}$/.test(r) ? r : null;
      } catch {
        reason = null;
      }
      if (
        res.status === 403 &&
        (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken") &&
        attempt === 0
      ) {
        this.jwt = null;
        continue;
      }
      return mapApnsError(res.status, reason, res.headers["retry-after"] ?? null);
    }
    return { status: "failed", error: "InvalidProviderToken" };
  }
}

export function mapApnsError(status: number, reason: string | null, retryAfter: string | null): PushResult {
  const code = reason ?? `apns_http_${status}`;
  // DeviceTokenNotForTopic means a wrong APNS_TOPIC (deploy error): failed, the token stays. BadDeviceToken is
  // also what every token gets on the wrong APNs host (sandbox / production): the channel deletes it only when another
  // iOS token was accepted recently
  if (reason === "DeviceTokenNotForTopic") return { status: "failed", error: code };
  if (status === 410 || reason === "Unregistered" || reason === "BadDeviceToken")
    return { status: "invalid_token", error: code };
  if (status === 429 || status >= 500) {
    const ms = retryAfterMs(retryAfter);
    return { status: "retry", error: code, ...(ms === undefined ? {} : { retryAfterMs: ms }) };
  }
  return { status: "failed", error: code };
}
