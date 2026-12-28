// Process configuration from the environment, parsed once with zod at start-up (server.ts, worker.ts).
// The full list of variables, with documentation, is catalogue.ts (rendered into .env.example). Feature
// modules still read their own tuning variables; the ones that decide how the process is wired are here.
import { z } from "zod";
import { ENV_CATALOGUE } from "./catalogue.ts";

export const EDITIONS = ["selfhosted", "hosted"] as const;
/**
 * selfhosted: every feature works, there is no licence, pass or seat check and no billing UI.
 * hosted: the LeadFair cloud service; Stripe billing, event passes, seat pools and the CRM licence gate.
 */
export type Edition = (typeof EDITIONS)[number];

const OnOff = z
  .string()
  .default("on")
  .transform((v) => v !== "off");

const Schema = z.object({
  EDITION: z.enum(EDITIONS, { error: "EDITION must be selfhosted or hosted" }).default("selfhosted"),
  NODE_ENV: z.string().default(""),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8787),
  HOST: z.string().min(1).default("0.0.0.0"),
  WORKER: OnOff,
  AUTH_MODE: z.enum(["dev", "oidc"], { error: "AUTH_MODE must be dev or oidc" }).default("oidc"),
  LICENSE_ENFORCEMENT: OnOff,
});

export interface AppConfig {
  edition: Edition;
  production: boolean;
  port: number;
  host: string;
  /** run the job worker inside the API process */
  worker: boolean;
  authMode: "dev" | "oidc";
  /** CRM pushes wait for a licence (hosted edition; LICENSE_ENFORCEMENT=off only outside production) */
  licenceGate: boolean;
}

export class ConfigError extends Error {}

const PRODUCTION_REQUIRED = ENV_CATALOGUE.flatMap((g) => g.vars.filter((v) => v.production).map((v) => v.name));

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const r = Schema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")));
  if (!r.success)
    throw new ConfigError(
      `invalid configuration: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  const c = r.data;
  const production = c.NODE_ENV === "production";
  if (production) {
    const missing = PRODUCTION_REQUIRED.filter((n) => !env[n]);
    if (missing.length) throw new ConfigError(`required in production: ${missing.join(", ")} (see .env.example)`);
    if (c.AUTH_MODE === "dev")
      throw new ConfigError("AUTH_MODE=dev is refused in production: configure OIDC_ISSUER and AUTH_MODE=oidc");
  }
  return {
    edition: c.EDITION,
    production,
    port: c.PORT,
    host: c.HOST,
    worker: c.WORKER,
    authMode: c.AUTH_MODE,
    licenceGate: c.EDITION === "hosted" && (c.LICENSE_ENFORCEMENT || production),
  };
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
/** Dev sign-in hands out a token for any e-mail address: only safe on a loopback address. */
export const devAuthExposed = (c: Pick<AppConfig, "authMode" | "host">) =>
  c.authMode === "dev" && !LOOPBACK.has(c.host);
