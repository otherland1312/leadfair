// @relation(US-249, US-249-AC3, scope=file)
// Remote push: the PushProvider seam. One message to one device token; the push channel
// (push/channel.ts) fans a booth signal out to a member's devices and calls the provider once per (signal, device).
//   MockPushProvider   dev + CI default: records every request, scripted results (push/mock.ts)
//   FcmProvider        Android: FCM HTTP v1 (OAuth2 service account, messages:send) (push/fcm.ts)
//   ApnsProvider       iOS: APNs HTTP/2, token-based auth (ES256 JWT from the .p8 key) (push/apns.ts)
//   PlatformRouter     picks FCM or APNs by the token's platform (push/config.ts builds it from env)
// Payload rule: pointer only. Title/body name the company and the colleague's first name; `data` carries
// kind, conversation id, signal id and the collapse key. Never visitor e-mail, phone, notes, rating, score, consent.

export type PushPlatform = "android" | "ios";

export interface PushMessage {
  /** the device token (FCM registration token / APNs device token, hex) */
  token: string;
  platform: PushPlatform;
  /** one notification per signal: FCM android.notification.tag + collapse_key, APNs apns-collapse-id (<= 64 bytes) */
  collapseKey: string;
  title: string;
  body: string;
  /** string values only (FCM data map); kind, leadId, signalId, sourceId, url */
  data: Record<string, string>;
  /** notification action set (iOS category / Android category of the phone-built notification): "help" (On my way),
   *  "key_account" (Call, I'm coming), none */
  category?: string;
  /** the Android notification channel (one per kind, created by the app at start) */
  channelId?: string;
  /** seconds the push service may hold the message for an offline phone; booth signals are only useful briefly */
  ttlSeconds: number;
}

export type PushResult =
  /** accepted by FCM / APNs (`id`: FCM message name / apns-id) */
  | { status: "sent"; id?: string }
  /** the token is gone (FCM UNREGISTERED / invalid registration, APNs 410 Unregistered / BadDeviceToken): delete it */
  | { status: "invalid_token"; error: string }
  /** transient (5xx, 429, network): retry with backoff; retryAfterMs from Retry-After */
  | { status: "retry"; error: string; retryAfterMs?: number }
  /** permanent for this message (bad request, auth/config broken): dead letter */
  | { status: "failed"; error: string };

export interface PushProvider {
  /** "mock" | "fcm" | "apns" | "router" | "off" */
  readonly name: string;
  send(m: PushMessage): Promise<PushResult>;
}

/** Production without push configuration: nothing leaves, every send is a visible failure (dead letter). */
export class PushOffProvider implements PushProvider {
  readonly name = "off";
  async send(): Promise<PushResult> {
    return { status: "failed", error: "push_not_configured" };
  }
}
