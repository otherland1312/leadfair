// @relation(TST-038, REQ-F-071, scope=file)
// Duplicate review queue and CRM error queue render and act (flow e).
import { expect, test } from "@playwright/test";
import { axe, call, lead, putLead, shot, signIn, until, watchConsole, workspace } from "./helpers.ts";

// @relation(TST-038, REQ-F-071, US-311, scope=range_start)
test("review queue (possible duplicates) and the CRM error queue", async ({ page, request }) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  const first = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Rev", lastName: "Iewer", email: "rev@alpha-gmbh.test", company: "Alpha GmbH" },
    }),
  );
  await until(async () =>
    (await call(request, "GET", "/api/dashboard/leads?sync=synced", { token: ws.token })).json.items.some(
      (x: any) => x.id === first.id,
    ),
  );
  await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, { contact: { firstName: "Rev", lastName: "Iewer", company: "Other Holding GmbH" } }),
  );
  // not enough identity for the CRM (no e-mail, no last name + company): goes to the error queue
  const bad = await putLead(request, ws.deviceKey, lead(ws.eventId, { contact: { firstName: "Tomás" } }));
  await until(
    async () => ((await call(request, "GET", "/api/review-items", { token: ws.token })).json ?? []).length >= 1,
  );
  await until(
    async () => ((await call(request, "GET", "/api/sync-errors", { token: ws.token })).json ?? []).length >= 1,
    30_000,
  );

  await signIn(page, ws.ownerEmail);
  await page.getByRole("link", { name: /^Review/ }).click();
  await expect(page.getByRole("heading", { name: "Review", exact: true })).toBeVisible();
  // The duplicate tab is "Same person?" with both records and the reason in words
  await page.getByRole("tab", { name: /Same person\?/ }).click();
  await expect(page.getByText(/^Same name/).first()).toBeVisible();
  await axe(page, "review-duplicates");
  await shot(page, "08-review-duplicates");
  await page.getByRole("tab", { name: /Low confidence/ }).click();
  await expect(page.getByText("No lead waits for a check.")).toBeVisible();

  await page.getByRole("link", { name: /^CRM errors/ }).click();
  await expect(page.getByRole("heading", { name: "CRM review" })).toBeVisible();
  // counter label from the one status vocabulary (design-tokens/vocab): "Fix"
  await expect(page.getByText("Fix", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Tomás" })).toBeVisible();
  await axe(page, "sync-errors");
  await shot(page, "09-sync-errors");
  // fix in place: add the missing fields and send again
  await page.getByLabel("Last name").fill("Ruiz");
  await page.getByLabel("Company").fill("Ibermaq");
  await page.getByRole("button", { name: "Fix and send" }).click();
  await expect(page.getByText("1 queued again.")).toBeVisible();
  await until(
    async () =>
      (await call(request, "GET", `/api/leads/${bad.id}`, { token: ws.token })).json?.sync?.status === "synced",
  );
  expect(problems).toEqual([]);
});
// @relation(TST-038, REQ-F-071, US-311, scope=range_end)
