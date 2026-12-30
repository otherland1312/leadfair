// E2E environment: reads the repo .env (no dotenv dependency) and points every database URL at the
// dedicated, recreated database `<TEST_DATABASE_NAME>_e2e` (default leadfair_test_e2e; E2E_DATABASE_NAME overrides). The API under test listens on E2E_PORT.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ROOT = join(import.meta.dirname, "../..");
export const E2E_DB =
  process.env.E2E_DATABASE_NAME ??
  `${process.env.TEST_DATABASE_NAME ?? dotenv().TEST_DATABASE_NAME ?? "leadfair_test"}_e2e`;
export const E2E_PORT = Number(process.env.E2E_PORT ?? 8797);
export const BASE = `http://localhost:${E2E_PORT}`;
export const STRIPE_MOCK_PORT = 12111;
export const WEBHOOK_SECRET = "whsec_e2e_console";
/** DNS answers of the sending-domain check come from this file (DNS_MODE=stub) */
export const DNS_STUB_FILE = join(tmpdir(), `leadfair-e2e-dns-${E2E_PORT}.json`);

function dotenv(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const line of readFileSync(join(ROOT, ".env"), "utf8").split("\n")) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m && !line.trimStart().startsWith("#")) out[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
    }
  } catch {
    /* CI: environment only */
  }
  return out;
}

const withDb = (url: string | undefined, db: string) => {
  if (!url) return "";
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};

export function e2eEnv(): Record<string, string> {
  const base = { ...dotenv(), ...(process.env as Record<string, string>) };
  return {
    ...base,
    DATABASE_URL: withDb(base.DATABASE_URL, E2E_DB),
    DATABASE_OWNER_URL: withDb(base.DATABASE_OWNER_URL, E2E_DB),
    DATABASE_JOBS_URL: withDb(base.DATABASE_JOBS_URL, E2E_DB),
    PORT: String(E2E_PORT),
    AUTH_MODE: "dev",
    DEV_AUTH_SECRET:
      base.DEV_AUTH_SECRET && base.DEV_AUTH_SECRET.length >= 32
        ? base.DEV_AUTH_SECRET
        : "e2e-dev-auth-secret-".padEnd(40, "x"),
    CRM_FALLBACK: "fake",
    LLM_MODE: "mock",
    MAIL_PROVIDER: "memory",
    NODE_ENV: "test",
    // The console suite covers billing, passes and seats too
    EDITION: base.EDITION || "hosted",
    // a fixed test-only master key when the environment has none: the server and the test helpers derive
    // the same hash keys from it (mail-helpers.ts)
    LEADFAIR_MASTER_KEY:
      base.LEADFAIR_MASTER_KEY || createHash("sha256").update("leadfair console e2e").digest("base64"),
    STRIPE_SECRET_KEY: "sk_test_e2econsole",
    STRIPE_API_BASE: `http://localhost:${STRIPE_MOCK_PORT}`,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    CONSOLE_PUBLIC_URL: `${BASE}/console`,
    LOG_LEVEL: "warn",
    JOB_NAMESPACE: "e2e",
    DNS_MODE: "stub",
    DNS_STUB_FILE,
    // The webhook replay test delivers to a local receiver (refused in production by the server)
    WEBHOOK_EGRESS_ALLOW_HTTP: "true",
    WEBHOOK_EGRESS_ALLOW_PRIVATE: "true",
    // @relation(US-125-AC5, scope=range_start)
    // The demo photo directory, so the console shows "Import photo from Demo directory"
    PHOTO_SOURCE: "fake",
    // @relation(US-125-AC5, scope=range_end)
  };
}
