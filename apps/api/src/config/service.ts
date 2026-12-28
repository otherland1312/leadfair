// Service settings shared by the routes and the jobs: the edition, billing (hosted edition only), the
// mail provider, the public console URL and how the console signs in. Built from the environment in
// server.ts / worker.ts; tests pass their own (partial) values.
import { DEFAULT_CATALOGUE, loadCatalogue, type Catalogue } from "../billing/plans.ts";
import { StripeClient } from "../billing/stripe.ts";
import { makeMailProvider, MemoryMailProvider, type MailProvider } from "../followup/mail.ts";
import type { Edition } from "./index.ts";

export interface ServiceConfig {
  /** selfhosted (default) or hosted; see config/index.ts */
  edition: Edition;
  /** plan catalogue of the hosted edition */
  catalogue: Catalogue;
  /** null: billing not configured (always null in the self-hosted edition) */
  stripe: StripeClient | null;
  webhookSecret: string | null;
  /** public base URL of the console, e.g. https://app.leadfair.example/console */
  consoleUrl: string;
  mail: MailProvider;
  mailFrom: string;
  /** serve apps/console/dist under /console (default true when built) */
  serveConsole: boolean;
  /** console login: dev tokens (AUTH_MODE=dev) or OIDC authorization code + PKCE against this issuer */
  login: { mode: "dev" | "oidc"; issuer: string | null; clientId: string | null; audience: string | null };
}

export function serviceDefaults(over: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    edition: "selfhosted",
    catalogue: DEFAULT_CATALOGUE,
    stripe: null,
    webhookSecret: null,
    consoleUrl: "http://localhost:8787/console",
    mail: new MemoryMailProvider(),
    mailFrom: "followup@leadfair.local",
    serveConsole: true,
    login: { mode: "dev", issuer: null, clientId: null, audience: null },
    ...over,
  };
}

/** From the environment (server.ts / worker.ts). See .env.example. */
export function serviceConfigFromEnv(edition: Edition, env: NodeJS.ProcessEnv = process.env): ServiceConfig {
  const key = edition === "hosted" ? env.STRIPE_SECRET_KEY : undefined;
  return serviceDefaults({
    edition,
    catalogue: loadCatalogue(env),
    stripe: key
      ? new StripeClient({
          secretKey: key,
          ...(env.STRIPE_API_BASE ? { apiBase: env.STRIPE_API_BASE } : {}),
          ...(env.STRIPE_API_VERSION ? { apiVersion: env.STRIPE_API_VERSION } : {}),
        })
      : null,
    webhookSecret: (edition === "hosted" && env.STRIPE_WEBHOOK_SECRET) || null,
    consoleUrl: (env.CONSOLE_PUBLIC_URL ?? `http://localhost:${env.PORT ?? 8787}/console`).replace(/\/$/, ""),
    mail: makeMailProvider(env),
    mailFrom: env.MAIL_FROM_ADDRESS ?? "followup@leadfair.local",
    login:
      (env.AUTH_MODE ?? "oidc") === "dev"
        ? { mode: "dev", issuer: null, clientId: null, audience: null }
        : {
            mode: "oidc",
            issuer: env.OIDC_ISSUER ?? null,
            clientId: env.OIDC_CONSOLE_CLIENT_ID ?? null,
            audience: env.OIDC_AUDIENCE || null,
          },
  });
}

/** origin of the public URL (unsubscribe links): the console's origin */
export const publicOrigin = (consoleUrl: string) => new URL(consoleUrl).origin;
