// Design harness, step 2: screenshot every gallery section per story cluster × theme (light, dark, contrast)
// × locale (en, de) into tools/design/out/gallery/<cluster>/*.png (git-ignored), and fail on page errors.
// Usage: pnpm design:gallery (node tools/design/build-gallery.mjs && node tools/design/shoot-gallery.mjs)
// Needs the Playwright Chromium (root devDependency @playwright/test); PW_CHROMIUM overrides the path.
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "../..");
const OUT = join(import.meta.dirname, "out/gallery");
const { chromium } = createRequire(join(ROOT, "package.json"))("@playwright/test");
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});

/** section testID -> story cluster folder */
const PHONE = {
  "c2-toast": "c2-capture",
  "c3-hint": "c3-conversation",
  "c3-notes": "c3-conversation",
  "c4-visitor": "c4-consent",
  "c5-rating": "c5-rating-type",
  "c6-status": "c6-sync-status",
  "c6-list": "c6-sync-status",
  "base-states": "components",
  empty: "components",
};
const CONSOLE = {
  "c6-status": "c6-sync-status",
  "c8-nav": "c8-office",
  "c3-notes": "c3-conversation",
  "base-states": "components",
};
const errors = [];
const written = [];
for (const theme of ["light", "dark", "contrast"]) {
  for (const lang of ["en", "de"]) {
    const ctx = await browser.newContext({
      viewport: { width: 1400, height: 1000 },
      deviceScaleFactor: 1,
      colorScheme: theme === "dark" ? "dark" : "light",
      locale: lang === "de" ? "de-DE" : "en-GB",
    });
    // Hermes has no Intl.PluralRules: the gallery runs without it, so engine gaps surface here
    await ctx.addInitScript(() => {
      delete Intl.PluralRules;
    });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(`${theme}/${lang}: ${e.message}`));
    page.on("console", (m) => m.type() === "error" && errors.push(`${theme}/${lang} console: ${m.text()}`));
    // phone components
    await page.goto(`file://${join(import.meta.dirname, ".out/phone/index.html")}?theme=${theme}&lang=${lang}`);
    await page.waitForFunction(() => document.fonts.status === "loaded");
    await page.waitForTimeout(400);
    for (const [id, cluster] of Object.entries(PHONE)) {
      mkdirSync(join(OUT, cluster), { recursive: true });
      const f = join(OUT, cluster, `phone-${id}-${theme}-${lang}.png`);
      await page.locator(`[data-testid="section-${id}"]`).screenshot({ path: f });
      written.push(f);
    }
    for (const [flag, name, cluster] of [
      ["sheet", "type-sheet", "c5-rating-type"],
      ["confirm", "confirm-delete", "c6-sync-status"],
    ]) {
      const p2 = await ctx.newPage();
      await p2.setViewportSize({ width: 390, height: 844 });
      await p2.goto(
        `file://${join(import.meta.dirname, ".out/phone/index.html")}?theme=${theme}&lang=${lang}&${flag}=1`,
      );
      await p2.waitForTimeout(600);
      const f = join(OUT, cluster, `phone-${name}-${theme}-${lang}.png`);
      await p2.screenshot({ path: f });
      written.push(f);
      await p2.close();
    }
    // console components
    await page.goto(`file://${join(import.meta.dirname, ".out/console/index.html")}?theme=${theme}&lang=${lang}`);
    await page.waitForTimeout(300);
    for (const [id, cluster] of Object.entries(CONSOLE)) {
      mkdirSync(join(OUT, cluster), { recursive: true });
      const f = join(OUT, cluster, `console-${id}-${theme}-${lang}.png`);
      await page.locator(`[data-testid="section-${id}"]`).locator("xpath=ancestor::section[1]").screenshot({ path: f });
      written.push(f);
    }
    await ctx.close();
  }
}
await browser.close();
// required cells (screen section x theme x locale): a missing or empty file fails the run
const { statSync, existsSync } = await import("node:fs");
const required = [];
for (const theme of ["light", "dark", "contrast"])
  for (const lang of ["en", "de"]) {
    for (const [id, cluster] of Object.entries(PHONE)) required.push(join(cluster, `phone-${id}-${theme}-${lang}.png`));
    for (const [id, cluster] of Object.entries(CONSOLE))
      required.push(join(cluster, `console-${id}-${theme}-${lang}.png`));
    required.push(
      join("c5-rating-type", `phone-type-sheet-${theme}-${lang}.png`),
      join("c6-sync-status", `phone-confirm-delete-${theme}-${lang}.png`),
    );
  }
const missing = required.filter((f) => !existsSync(join(OUT, f)) || statSync(join(OUT, f)).size < 1000);
if (missing.length) errors.push(`missing matrix cells: ${missing.join(", ")}`);
writeFileSync(
  join(OUT, "gallery-shots.json"),
  JSON.stringify(
    {
      theme: ["light", "dark", "contrast"],
      locale: ["en", "de"],
      hermesIntl: "Intl.PluralRules deleted before the gallery runs",
      required: required.length,
      files: written.map((f) => f.slice(OUT.length + 1)).sort(),
      errors,
    },
    null,
    2,
  ) + "\n",
);
console.log(`${written.length} screenshots; errors: ${errors.length ? errors.join("\n") : "none"}`);
process.exit(errors.length ? 1 : 0);
