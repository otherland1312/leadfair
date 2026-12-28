// Design QA: screenshots of docs/design/preview.html (the design mock-ups) in light, dark and DE, plus a
// playground check, into tools/design/out/preview (git-ignored).
// Usage: pnpm design:preview   (PW_CHROMIUM overrides the Playwright Chromium)
import { chromium } from "@playwright/test";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
const file = join(import.meta.dirname, "../../docs/design/preview.html");
const out = join(import.meta.dirname, "out/preview");
mkdirSync(out, { recursive: true });
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
const errors = [];
const requests = [];
for (const theme of ["light", "dark"]) {
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${theme}: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${theme} console: ${m.text()}`));
  page.on("request", (r) => !r.url().startsWith("file:") && !r.url().startsWith("data:") && requests.push(r.url()));
  await page.goto(`file://${file}?theme=${theme}`);
  await page.waitForTimeout(300);
  await page.addStyleTag({ content: ".topbar{position:static!important}" });
  await page.screenshot({ path: join(out, `preview-${theme}-full.png`), fullPage: true });
  for (const [id, name] of [
    ["#screens .phones", "phones"],
    ["#screens .desk-fig:nth-of-type(1) .desk", "desktop-setup"],
    ["#screens .desk-fig:nth-of-type(2) .desk", "desktop-review"],
    ["#components", "components"],
  ]) {
    await page.locator(id).screenshot({ path: join(out, `${name}-${theme}.png`) });
  }
  if (theme === "light") {
    await page.goto(`file://${file}?theme=light&lang=de`);
    await page.waitForTimeout(200);
    await page.addStyleTag({ content: ".topbar{position:static!important}" });
    await page.locator("#screens .phones").screenshot({ path: join(out, `phones-light-de.png`) });
    // playground check
    await page.fill("#pg-hue", "150");
    await page.locator("#pg-hue").dispatchEvent("input");
    await page.locator(".hero").screenshot({ path: join(out, `playground-hue150.png`) });
    const readout = await page.locator("#pg-readout").innerText();
    console.log("playground readout at hue 150:", readout.replace(/\n/g, " | "));
    const sum = await page.locator("#pairs-sum").innerText();
    console.log("pairs at hue 150:", sum);
  }
  const sum = await page.locator("#pairs-sum").innerText();
  console.log(theme, "pairs:", sum);
  await ctx.close();
}
await browser.close();
console.log("errors:", errors.length ? errors : "none");
console.log("network requests:", requests.length ? requests : "none");
