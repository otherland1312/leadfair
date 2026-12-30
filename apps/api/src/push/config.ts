// @relation(US-249, scope=file)
// Push provider configuration. PUSH_PROVIDER = mock | fcm-apns | off.
//   default: mock in dev/test, off in production (nothing leaves silently; deliveries go dead "push_not_configured")
//   mock is refused in production
//   fcm-apns: FCM_PROJECT_ID + FCM_SERVICE_ACCOUNT_FILE (Android), APNS_KEY_FILE + APNS_KEY_ID + APNS_TEAM_ID +
//             APNS_TOPIC + APNS_ENV=production|sandbox (iOS); either platform may be absent (its tokens then fail
//             with push_platform_not_configured). Key material is read from files, never logged.
import { readFileSync } from "node:fs";
import { APNS_PRODUCTION, APNS_SANDBOX, ApnsProvider } from "./apns.ts";
import { FcmProvider, type FcmServiceAccount } from "./fcm.ts";
import { MockPushProvider } from "./mock.ts";
import { PushOffProvider, type PushMessage, type PushProvider, type PushResult } from "./provider.ts";

/** Android tokens go to FCM, iOS tokens to APNs. */
export class PlatformRouter implements PushProvider {
  readonly name = "router";
  readonly fcm: PushProvider | null;
  readonly apns: PushProvider | null;
  constructor(o: { fcm?: PushProvider | null; apns?: PushProvider | null }) {
    this.fcm = o.fcm ?? null;
    this.apns = o.apns ?? null;
  }
  async send(m: PushMessage): Promise<PushResult> {
    const p = m.platform === "android" ? this.fcm : m.platform === "ios" ? this.apns : null;
    if (!p) return { status: "failed", error: "push_platform_not_configured" };
    return p.send(m);
  }
}

/** The process-wide mock of dev (PUSH_PROVIDER=mock): one instance, so a dev route or test can inspect it. */
export const devMockPush = new MockPushProvider();

export interface PushEnv {
  NODE_ENV?: string;
  PUSH_PROVIDER?: string;
  FCM_PROJECT_ID?: string;
  FCM_SERVICE_ACCOUNT_FILE?: string;
  APNS_KEY_FILE?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_TOPIC?: string;
  APNS_ENV?: string;
}

export function pushProviderFromEnv(
  env: PushEnv = process.env,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): PushProvider {
  const prod = env.NODE_ENV === "production";
  const kind = env.PUSH_PROVIDER || (prod ? "off" : "mock");
  if (kind === "off") return new PushOffProvider();
  if (kind === "mock") {
    if (prod) throw new Error("PUSH_PROVIDER=mock is refused in production");
    return devMockPush;
  }
  if (kind !== "fcm-apns")
    throw new Error(`PUSH_PROVIDER must be mock, fcm-apns or off (got ${JSON.stringify(kind).slice(0, 40)})`);
  let fcm: FcmProvider | null = null;
  if (env.FCM_PROJECT_ID && env.FCM_SERVICE_ACCOUNT_FILE) {
    const sa = JSON.parse(read(env.FCM_SERVICE_ACCOUNT_FILE)) as Partial<FcmServiceAccount>;
    if (typeof sa.client_email !== "string" || typeof sa.private_key !== "string")
      throw new Error("FCM_SERVICE_ACCOUNT_FILE: client_email and private_key are required");
    fcm = new FcmProvider({
      projectId: env.FCM_PROJECT_ID,
      serviceAccount: {
        client_email: sa.client_email,
        private_key: sa.private_key,
        ...(typeof sa.token_uri === "string" ? { token_uri: sa.token_uri } : {}),
      },
    });
  }
  let apns: ApnsProvider | null = null;
  if (env.APNS_KEY_FILE && env.APNS_KEY_ID && env.APNS_TEAM_ID) {
    if (env.APNS_ENV && env.APNS_ENV !== "production" && env.APNS_ENV !== "sandbox")
      throw new Error("APNS_ENV must be production or sandbox");
    apns = new ApnsProvider({
      keyId: env.APNS_KEY_ID,
      teamId: env.APNS_TEAM_ID,
      privateKey: read(env.APNS_KEY_FILE),
      ...(env.APNS_TOPIC ? { topic: env.APNS_TOPIC } : {}),
      host: env.APNS_ENV === "sandbox" ? APNS_SANDBOX : APNS_PRODUCTION,
    });
  }
  if (!fcm && !apns)
    throw new Error(
      "PUSH_PROVIDER=fcm-apns needs FCM_PROJECT_ID + FCM_SERVICE_ACCOUNT_FILE and/or APNS_KEY_FILE + APNS_KEY_ID + APNS_TEAM_ID",
    );
  return new PlatformRouter({ fcm, apns });
}
