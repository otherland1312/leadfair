// Console page screenshots (QA matrix and the curated README set): same server setup as the console E2E
// (tests/console/playwright.config.ts). PW_CHROMIUM overrides the Playwright Chromium.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";
import { BASE, ROOT, e2eEnv } from "../../tests/console/env.ts";

export default defineConfig({
  testDir: ".",
  testMatch: /(console-pages|showcase)\.spec\.ts/,
  outputDir: join(tmpdir(), "leadfair-design-screens"),
  timeout: 180_000,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: BASE,
    viewport: { width: 1366, height: 768 },
    launchOptions: process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {},
    locale: "en-GB",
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
