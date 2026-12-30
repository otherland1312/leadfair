// @relation(TST-063, REQ-NF-022, TST-064, REQ-NF-023, scope=file)
// Axe on the remaining key screens (light + dark); DE locale.
import { expect, test } from "@playwright/test";
import { axe, call, lead, putLead, shot, signIn, until, watchConsole, workspace } from "./helpers.ts";

// @relation(TST-063, REQ-NF-022, TST-064, REQ-NF-023, scope=range_start)
test("analytics, exports, event settings, team: axe clean; German UI", async ({ page, request }) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  for (let i = 0; i < 5; i++)
    await putLead(request, ws.deviceKey, lead(ws.eventId, { source: i % 2 ? "badge" : "card" }));
  await until(
    async () => (await call(request, "GET", "/api/dashboard/analytics", { token: ws.token })).json.total >= 5,
  );
  await call(request, "POST", "/api/members", {
    token: ws.token,
    body: { email: "jonas@kessler.test", role: "booth_staff", eventScopes: [ws.eventId] },
  });
  await signIn(page, ws.ownerEmail);

  for (const [link, heading, name] of [
    ["Live analytics", "Live analytics", "13-analytics"],
    ["Exports", "Exports", "14-exports"],
    ["Event settings", "Event settings", "15-event-settings"],
    ["Team", "Team and roles", "16-team"],
  ] as const) {
    await page.getByRole("link", { name: link, exact: true }).click();
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await axe(page, name.slice(3));
    await shot(page, name);
  }
  const dl = page.waitForEvent("download");
  await page.getByRole("link", { name: "Exports", exact: true }).click();
  await page.getByRole("button", { name: "Download CSV" }).click();
  expect((await dl).suggestedFilename()).toMatch(/\.csv$/);

  // dark theme (OS preference)
  await page.emulateMedia({ colorScheme: "dark" });
  await page.getByRole("link", { name: "Leads", exact: true }).click();
  await expect(page.getByText("5 leads")).toBeVisible();
  await axe(page, "leads-grid-dark");
  await shot(page, "17-leads-grid-dark");
  await page.emulateMedia({ colorScheme: "light" });

  // German
  await page.getByLabel("Language").selectOption("de");
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.getByRole("heading", { name: "Leads", exact: true })).toBeVisible();
  await expect(page.getByText("5 Leads")).toBeVisible();
  await expect(page.getByRole("link", { name: "Live-Auswertung" })).toBeVisible();
  const text = await page.locator("body").innerText();
  expect(text).not.toMatch(/\b(nav|leads|sync|app|err|status)\.[a-zA-Z]+\b/);
  expect(text).not.toMatch(/\{[a-z]+\}/);
  await axe(page, "leads-grid-de");
  await shot(page, "18-leads-grid-de");
  await page.getByRole("link", { name: "Einrichtung" }).click();
  await expect(page.getByRole("heading", { name: "Erstes Event einrichten" })).toBeVisible();
  await shot(page, "19-wizard-de");
  expect(problems).toEqual([]);
});
// @relation(TST-063, REQ-NF-022, TST-064, REQ-NF-023, scope=range_end)
