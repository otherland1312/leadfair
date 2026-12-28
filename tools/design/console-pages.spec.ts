// Console page screenshots: real screens (API + seeded workspace) in light, dark and contrast × EN/DE
// into tools/design/out/pages/<cluster>/*.png (git-ignored), plus a computed-style audit of the
// font-size budget (XG-VA-2: <= 4 distinct sizes inside <main>) written to console-font-audit.json.
// Run: pnpm design:screens (uses the console E2E environment: tests/console/env.ts and setup.ts).
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { ROOT } from "../../tests/console/env.ts";
import { call, lead, putLead, signIn, until, workspace } from "../../tests/console/helpers.ts";

const OUT = join(ROOT, "tools/design/out/pages");
const audit: Record<string, { sizes: string[]; overBudget: boolean }> = {};
/** XG-VA-2 budget per console page; a page may only go above 4 when listed here (ratchet: lower, never raise). */
const FONT_BUDGET_EXCEPTIONS: Record<string, number> = {};

async function shoot(page: Page, cluster: string, name: string) {
  mkdirSync(join(OUT, cluster), { recursive: true });
  for (const theme of ["light", "dark", "contrast"] as const) {
    await page.evaluate((th) => (document.documentElement.dataset.theme = th), theme);
    await page.waitForTimeout(150);
    const lang = await page.evaluate(() => document.documentElement.lang);
    await page.screenshot({ path: join(OUT, cluster, `page-${name}-${theme}-${lang}.png`), fullPage: false });
  }
  await page.evaluate(() => delete document.documentElement.dataset.theme);
  const sizes = await page.evaluate(() =>
    [
      ...new Set(
        Array.from(document.querySelectorAll("main *"))
          .filter(
            (e) =>
              (e as HTMLElement).offsetParent !== null &&
              Array.from(e.childNodes).some((n) => n.nodeType === 3 && n.textContent!.trim()),
          )
          .map((e) => getComputedStyle(e).fontSize),
      ),
    ].sort(),
  );
  audit[name] = { sizes, overBudget: sizes.length > 4 };
}

test("console screens: light/dark/contrast × EN/DE + font-size audit", async ({ page, request }) => {
  const ws = await workspace(request);
  // problem rows, so review and CRM errors are shot with content: a duplicate pair and a CRM error
  const first = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Rev", lastName: "Iewer", email: "rev@alpha-gmbh.test", company: "Alpha GmbH" },
    }),
  );
  await until(async () =>
    (await call(request, "GET", "/api/dashboard/leads?sync=synced", { token: ws.token })).json.items.some(
      (x: { id: string }) => x.id === first.id,
    ),
  );
  await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, { contact: { firstName: "Rev", lastName: "Iewer", company: "Other Holding GmbH" } }),
  );
  await putLead(request, ws.deviceKey, lead(ws.eventId, { contact: { firstName: "Tomás" } }));
  await until(
    async () => ((await call(request, "GET", "/api/review-items", { token: ws.token })).json ?? []).length >= 1,
  );
  await until(
    async () => ((await call(request, "GET", "/api/sync-errors", { token: ws.token })).json ?? []).length >= 1,
    30_000,
  );
  for (let i = 0; i < 6; i++)
    await putLead(
      request,
      ws.deviceKey,
      lead(ws.eventId, {
        contact: {
          firstName: ["Anna", "Jonas", "Marta", "Lukas", "Sophie", "Ben"][i],
          lastName: ["Becker", "Weber", "Kowalska", "Schulz", "Huber", "Krüger"][i],
          email: `v${i}@example-co.test`,
          company: i === 2 ? "Maschinenbau Müller-Lüdenscheidt GmbH & Co. KG" : `Firma ${i} AG`,
        },
        source: i % 2 ? "badge" : "card",
      }),
    );
  await until(async () => (await call(request, "GET", "/api/dashboard/leads", { token: ws.token })).json.total >= 6);
  await signIn(page, ws.ownerEmail);
  for (const lang of ["en", "de"] as const) {
    await page.getByRole("combobox", { name: /^(Language|Sprache)$/ }).selectOption(lang);
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    await page.getByRole("link", { name: /^(Leads)$/ }).click();
    await expect(page.getByRole("heading", { name: "Leads", exact: true })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await shoot(page, "c6-sync-status", "leads-grid");
    await page.getByRole("link", { name: "Anna Becker" }).click();
    await expect(page.getByRole("heading", { name: "Anna Becker" })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await shoot(page, "c8-office", "lead-detail");
    await page.getByRole("link", { name: /^(Review|Prüfen)/ }).click();
    await page.waitForLoadState("networkidle");
    await page
      .getByRole("tab", { name: /Possible duplicates|Mögliche Dubletten|Dublette/ })
      .click({ timeout: 3000 })
      .catch(() => {});
    await page.waitForTimeout(300);
    await shoot(page, "c8-office", "review");
    await page.getByRole("link", { name: /^(CRM errors|CRM-Fehler)/ }).click();
    await page.waitForLoadState("networkidle");
    await shoot(page, "c8-office", "sync-errors");
  }
  for (const [page, a] of Object.entries(audit))
    expect(a.sizes.length, `${page}: ${a.sizes.join(", ")}`).toBeLessThanOrEqual(FONT_BUDGET_EXCEPTIONS[page] ?? 4);
  writeFileSync(
    join(OUT, "console-font-audit.json"),
    JSON.stringify(
      {
        $description:
          "Distinct computed font sizes of visible text inside <main> per console page (XG-VA-2 budget 4, enforced by console-pages.spec.ts; exceptions only in FONT_BUDGET_EXCEPTIONS).",
        pages: audit,
      },
      null,
      2,
    ) + "\n",
  );
});
