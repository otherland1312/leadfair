// Configuration: one catalogue of environment variables (the source of .env.example), the zod-parsed
// process config, the edition switch and `pnpm setup:env`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ENV_VARS } from "./catalogue.ts";
import { ConfigError, devAuthExposed, loadConfig } from "./index.ts";
import { ENV_EXAMPLE_PATH, renderEnvExample } from "./render.ts";
import { completeEnv, fillEnv, missingEnv } from "./setup-env.ts";
import { ServerKeys } from "../keys.ts";

const ROOT = join(import.meta.dirname, "../../../..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "node_modules" ? [] : sources(p);
    return f.endsWith(".ts") && !f.endsWith(".test.ts") ? [p] : [];
  });
}

test("every environment variable the API and the database tooling read is in the catalogue", () => {
  const read = new Set<string>();
  for (const f of [...sources(join(ROOT, "apps/api/src")), ...sources(join(ROOT, "packages/db/src"))]) {
    const s = readFileSync(f, "utf8");
    for (const m of s.matchAll(/\b(?:process\.env|env)\.([A-Z][A-Z0-9_]+)/g)) read.add(m[1]!);
    for (const m of s.matchAll(/requireEnv\("([A-Z][A-Z0-9_]+)"\)/g)) read.add(m[1]!);
  }
  const missing = [...read].filter((n) => !ENV_VARS.has(n)).sort();
  assert.deepEqual(missing, [], "add these to apps/api/src/config/catalogue.ts");
});

test(".env.example is rendered from the catalogue (node apps/api/src/config/render.ts --write)", () => {
  assert.equal(readFileSync(ENV_EXAMPLE_PATH, "utf8"), renderEnvExample());
});

test("pnpm setup:env generates every secret in its format and expands references", () => {
  const env = Object.fromEntries(
    fillEnv(renderEnvExample())
      .split("\n")
      .map((l) => /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => [m[1]!, m[2]!]),
  );
  assert.ok(ServerKeys.fromEnv(env), "the master key is valid");
  assert.equal(Buffer.from(env.POWERSYNC_JWT_SECRET!, "base64url").length, 32);
  assert.match(env.DEV_AUTH_SECRET!, /^[0-9a-f]{64}$/);
  assert.equal(env.ZITADEL_MASTERKEY!.length, 32);
  assert.ok(env.MAIL_EVENTS_SECRET!.length >= 24);
  assert.equal(env.DATABASE_URL, `postgres://leadfair_app:${env.LEADFAIR_APP_PASSWORD}@localhost:55432/leadfair`);
  assert.ok(!Object.values(env).some((v) => v.includes("<generate:") || v.includes("${")), "nothing left to fill in");
  assert.notEqual(fillEnv(renderEnvExample()), fillEnv(renderEnvExample()), "fresh secrets on every run");
});

test("EDITION: selfhosted by default; hosted turns the licence gate on", () => {
  assert.equal(loadConfig({}).edition, "selfhosted");
  assert.equal(loadConfig({}).licenceGate, false);
  assert.equal(loadConfig({ EDITION: "hosted" }).licenceGate, true);
  assert.equal(
    loadConfig({ EDITION: "hosted", LICENSE_ENFORCEMENT: "off" }).licenceGate,
    false,
    "dev and tests may switch the gate off",
  );
  assert.equal(
    loadConfig({ EDITION: "selfhosted", LICENSE_ENFORCEMENT: "on" }).licenceGate,
    false,
    "the self-hosted edition has no licences",
  );
  assert.throws(() => loadConfig({ EDITION: "enterprise" }), ConfigError);
});

test("production: required variables, no dev sign-in, licence gate cannot be switched off when hosted", () => {
  const prod = {
    NODE_ENV: "production",
    AUTH_MODE: "oidc",
    LEADFAIR_MASTER_KEY: "x",
    DATABASE_URL: "x",
    DATABASE_OWNER_URL: "x",
    DATABASE_JOBS_URL: "x",
    CONSOLE_PUBLIC_URL: "https://leadfair.example/console",
    PUBLIC_API_URL: "https://leadfair.example",
  };
  assert.equal(loadConfig(prod).production, true);
  assert.throws(() => loadConfig({ ...prod, PUBLIC_API_URL: "" }), /required in production: PUBLIC_API_URL/);
  assert.throws(() => loadConfig({ ...prod, AUTH_MODE: "dev" }), /AUTH_MODE=dev is refused/);
  assert.equal(loadConfig({ ...prod, EDITION: "hosted", LICENSE_ENFORCEMENT: "off" }).licenceGate, true);
});

test("dev sign-in on a non-loopback address is flagged", () => {
  assert.equal(devAuthExposed({ authMode: "dev", host: "0.0.0.0" }), true);
  assert.equal(devAuthExposed({ authMode: "dev", host: "127.0.0.1" }), false);
  assert.equal(devAuthExposed({ authMode: "oidc", host: "0.0.0.0" }), false);
});

test("pnpm setup:env on an existing .env keeps its values and adds only what is missing", () => {
  const old = "DATABASE_URL=postgres://keep\nLEADFAIR_APP_PASSWORD=keep-me\n";
  const add = missingEnv(old, renderEnvExample());
  assert.ok(add.includes("\nLEADFAIR_MASTER_KEY="), "the new master key is added");
  assert.ok(!add.includes("\nDATABASE_URL="), "existing values stay");
  assert.ok(!add.includes("\nLEADFAIR_APP_PASSWORD="));
  assert.equal(missingEnv(old + add, renderEnvExample()), "", "complete afterwards");
});

test("deploy/env.example uses only documented variables and fills completely", () => {
  const composeOnly = new Set(["LEADFAIR_DOMAIN", "SYNC_DOMAIN", "AUTH_DOMAIN", "ACME_EMAIL"]);
  const text = readFileSync(join(ROOT, "deploy/env.example"), "utf8");
  const names = [...text.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]!);
  assert.deepEqual(
    names.filter((n) => !ENV_VARS.has(n) && !composeOnly.has(n)),
    [],
  );
  const filled = fillEnv(text);
  assert.ok(!/=<generate:/.test(filled));
  assert.ok(ServerKeys.fromEnv({ LEADFAIR_MASTER_KEY: /^LEADFAIR_MASTER_KEY=(.*)$/m.exec(filled)![1]! }));
});

test("setup:env on a copied .env.example fills its placeholders and keeps values already set", () => {
  const copied = renderEnvExample().replace(/^LEADFAIR_DB=.*$/m, "LEADFAIR_DB=mine");
  const out = completeEnv(copied, renderEnvExample());
  assert.ok(!/^[A-Z0-9_]+=.*(<generate:|\$\{)/m.test(out), "no placeholder or reference left");
  assert.match(out, /^LEADFAIR_DB=mine$/m);
  assert.match(out, /^DATABASE_URL=postgres:\/\/[^\n]*\/mine$/m, "references use the value already set");
  const done = completeEnv(out, renderEnvExample());
  assert.equal(done, out, "a complete .env stays as it is");
});
