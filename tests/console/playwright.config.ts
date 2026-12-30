// @relation(TST-063, scope=file)
// Console E2E (SPEC-04 test hook; axe, NF-020 proxy). Starts its own API on E2E_PORT against
// the recreated database <TEST_DATABASE_NAME>_e2e. Run: pnpm test:console
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";
import { BASE, ROOT, e2eEnv } from "./env.ts";

const chrome = process.env.PW_CHROMIUM ?? join(homedir(), ".cache/ms-playwright/chromium-1234/chrome-linux64/chrome");

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts/,
  outputDir: join(tmpdir(), "leadfair-console-e2e"),
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: BASE,
    viewport: { width: 1280, height: 860 },
    launchOptions: { executablePath: chrome },
    locale: "en-GB",
    trace: "retain-on-failure",
  },
  webServer: {
    command: `${process.execPath} apps/api/src/server.ts`,
    cwd: ROOT,
    env: e2eEnv(),
    url: `${BASE}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
