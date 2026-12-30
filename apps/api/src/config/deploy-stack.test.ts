// @relation(ARCH-OPS-DEPLOY, ARCH-SYNC-READ, REQ-NF-046, scope=file)
// uses: the self-hosting stack (deploy/docker-compose.yml, deploy/Caddyfile) wires the
// API and the PowerSync service together. A sync token the API issues with the stack's settings must pass PowerSync's
// client_auth (infra/powersync/powersync.yaml), PowerSync must read the sync database as the source role, and Caddy
// must route the sync domain the app is given to the PowerSync port.
// The live run of this stack is not tested here (see TEST_GAPS of in docs/requirements/architecture.sdoc).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { jwtVerify } from "jose";
import { parse, parseDocument } from "yaml";
import { ROLE_SYNC, syncDbName } from "@leadfair/db";
import { issueSyncToken, syncTokenConfig, SYNC_KID } from "../sync/token.ts";
import type { Principal } from "../auth/principal.ts";

const root = join(import.meta.dirname, "../../../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

// the values an operator puts into deploy/.env (setup-env.ts fills the secrets)
const dotenv: Record<string, string> = {
  LEADFAIR_DOMAIN: "leads.example.com",
  SYNC_DOMAIN: "sync.example.com",
  POSTGRES_PASSWORD: "pg",
  LEADFAIR_OWNER_PASSWORD: "o",
  LEADFAIR_APP_PASSWORD: "a",
  LEADFAIR_JOBS_PASSWORD: "j",
  LEADFAIR_SYNC_PASSWORD: "s",
  LEADFAIR_PS_STORAGE_PASSWORD: "st",
  POWERSYNC_JWT_SECRET: Buffer.alloc(32, 7).toString("base64url"),
};

/** docker compose interpolation: ${VAR}, ${VAR:-default}, ${VAR:?message} */
const interpolate = (v: string, env: Record<string, string>) =>
  v.replace(/\$\{([A-Z0-9_]+)(?::([-?])([^}]*))?\}/g, (_, name: string, op?: string, arg?: string) => {
    if (env[name] !== undefined && env[name] !== "") return env[name]!;
    if (op === "-") return arg ?? "";
    if (op === "?") throw new Error(`${name} is required: ${arg}`);
    return "";
  });

const compose = parse(read("deploy/docker-compose.yml"), { merge: true }) as {
  services: Record<string, { environment?: Record<string, string>; volumes?: string[]; env_file?: string }>;
};
const serviceEnv = (name: string) =>
  Object.fromEntries(
    Object.entries(compose.services[name]!.environment ?? {}).map(([k, v]) => [k, interpolate(String(v), dotenv)]),
  );

// powersync.yaml uses the custom tag !env NAME; resolve it against the PowerSync service's environment
const psEnv = serviceEnv("powersync");
const psConfig = parseDocument(read("infra/powersync/powersync.yaml"), {
  customTags: [{ tag: "!env", resolve: (name: string) => psEnv[name] ?? `<unset ${name}>` }],
}).toJS() as {
  client_auth: { audience: string[]; jwks: { keys: { kty: string; alg: string; kid: string; k: string }[] } };
  replication: { connections: { uri: string }[] };
  port: string;
  sync_rules: { path: string };
};

// @relation(ARCH-OPS-DEPLOY, ARCH-SYNC-READ, REQ-NF-046, scope=range_start)
test("a sync token the API issues in the stack passes PowerSync's client_auth", async () => {
  // the API reads deploy/.env (env_file) plus the shared server environment
  const api = compose.services.api!;
  assert.equal(api.env_file, ".env");
  const cfg = syncTokenConfig({ ...dotenv, ...serviceEnv("api") });
  assert.ok(cfg, "the API has a usable POWERSYNC_JWT_SECRET");
  const p = {
    kind: "user",
    role: "booth_staff",
    eventScopes: null,
    mfa: false,
    tenantId: "11111111-1111-4111-8111-111111111111",
    ref: "user:22222222-2222-4222-8222-222222222222",
    label: "Staff",
  } as unknown as Principal;
  const { token, endpoint } = await issueSyncToken(cfg, p, ["33333333-3333-4333-8333-333333333333"], "device-1");

  const key = psConfig.client_auth.jwks.keys.find((k) => k.kid === SYNC_KID);
  assert.ok(key, `PowerSync knows the key id ${SYNC_KID}`);
  assert.equal(key.alg, "HS256");
  const { payload } = await jwtVerify(token, new Uint8Array(Buffer.from(key.k, "base64url")), {
    audience: psConfig.client_auth.audience,
    algorithms: ["HS256"],
  });
  assert.equal(payload.tid, p.tenantId);
  assert.equal(endpoint, `https://${dotenv.SYNC_DOMAIN}`, "the app is sent to the sync domain");
});
// @relation(ARCH-OPS-DEPLOY, ARCH-SYNC-READ, REQ-NF-046, scope=range_end)

// @relation(ARCH-OPS-DEPLOY, ARCH-SYNC-READ, REQ-NF-046, scope=range_start)
test("PowerSync replicates from the sync database as the source role, with the repository's sync rules", () => {
  const uri = new URL(psConfig.replication.connections[0]!.uri);
  assert.equal(uri.username, ROLE_SYNC);
  assert.equal(uri.pathname, `/${syncDbName(serviceEnv("api").LEADFAIR_DB!)}`, "never the main database");
  assert.ok(compose.services.powersync!.volumes!.includes("../infra/powersync:/config:ro"));
  assert.equal(psConfig.sync_rules.path, "sync-rules.yaml");
});
// @relation(ARCH-OPS-DEPLOY, ARCH-SYNC-READ, REQ-NF-046, scope=range_end)

// @relation(ARCH-OPS-DEPLOY, ARCH-SYNC-READ, scope=range_start)
test("Caddy routes the sync domain to the PowerSync port", () => {
  const caddy = read("deploy/Caddyfile");
  const block = /\{\$SYNC_DOMAIN\}\s*\{([^}]*)\}/.exec(caddy);
  assert.ok(block, "a site block for SYNC_DOMAIN");
  assert.match(block[1]!, new RegExp(`reverse_proxy\\s+powersync:${psConfig.port}\\b`));
  assert.equal(serviceEnv("proxy").SYNC_DOMAIN, dotenv.SYNC_DOMAIN);
});
// @relation(ARCH-OPS-DEPLOY, ARCH-SYNC-READ, scope=range_end)
