// Run before Playwright (pnpm test:console): recreate the E2E database (bootstrap --recreate +
// migrations), build the console, start stripe-mock. Playwright starts its webServer before any
// globalSetup, so this cannot be a globalSetup.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_DB, ROOT, STRIPE_MOCK_PORT, e2eEnv } from "./env.ts";

export async function setup() {
  const env = e2eEnv();
  mkdirSync(join(ROOT, "test-results"), { recursive: true });
  writeFileSync(join(ROOT, "test-results/console-axe.json"), "[]\n");
  const node = (script: string, ...args: string[]) =>
    execFileSync(process.execPath, [join(ROOT, script), ...args], { env, cwd: ROOT, stdio: "inherit" });
  node("packages/db/src/bootstrap.ts", E2E_DB, "--recreate");
  node("packages/db/src/migrate.ts");
  if (process.env.E2E_SKIP_BUILD !== "1")
    execFileSync("pnpm", ["--filter", "@leadfair/console", "build"], { cwd: ROOT, stdio: "inherit" });
  // stripe-mock (Stripe's OpenAPI-backed mock) for the billing page; reuse a running one
  const up = await fetch(`http://localhost:${STRIPE_MOCK_PORT}/v1/customers`, {
    headers: { authorization: "Bearer sk_test_x" },
  })
    .then(() => true)
    .catch(() => false);
  if (!up) {
    const r = spawnSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        "lc-e2e-stripe-mock",
        "-p",
        `${STRIPE_MOCK_PORT}:12111`,
        "stripe/stripe-mock:v0.197.0",
      ],
      { stdio: "inherit" },
    );
    if (r.status === 0) {
      for (let i = 0; i < 40; i++) {
        if (
          await fetch(`http://localhost:${STRIPE_MOCK_PORT}/v1/customers`, {
            headers: { authorization: "Bearer sk_test_x" },
          })
            .then(() => true)
            .catch(() => false)
        )
          break;
        await new Promise((res) => setTimeout(res, 250));
      }
    } else console.warn("stripe-mock not available: the billing spec checks the not-configured path only");
  }
}

if (import.meta.main) await setup();
