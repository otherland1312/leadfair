// @relation(TST-047, REQ-F-102, scope=file)
// Console part: find a data subject, export JSON, erase with a typed confirmation.
import { expect, test } from "@playwright/test";
import { axe, call, lead, putLead, shot, signIn, until, watchConsole, workspace } from "./helpers.ts";

// @relation(TST-047, REQ-F-102, scope=range_start)
test("privacy page: search, export and erase a data subject", async ({ page, request }) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: {
        firstName: "Erika",
        lastName: "Muster",
        email: "erika.muster@example.org",
        company: "Musterfirma GmbH",
      },
    }),
  );
  await until(
    async () => (await call(request, "GET", `/api/leads/${l.id}`, { token: ws.token })).json?.sync?.status === "synced",
  );

  await signIn(page, ws.ownerEmail);
  await page.getByRole("link", { name: "Privacy", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Privacy", exact: true })).toBeVisible();
  await page.getByLabel("E-mail", { exact: true }).fill("erika.muster@example.org");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByText("1 matching reports")).toBeVisible();
  // the request records how the requester was verified
  await page.getByLabel("Verification reference (ticket, note)").fill("reply from erika's address, ticket 12");
  const dl = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export JSON" }).click();
  const file = await dl;
  expect(file.suggestedFilename()).toMatch(/^dsar-.*\.json$/);
  await axe(page, "privacy");
  await shot(page, "12-privacy");
  const erase = page.getByRole("button", { name: "Erase selected" });
  await expect(erase).toHaveAttribute("aria-disabled", "true");
  await page.getByLabel(/Type ERASE to confirm/).fill("ERASE");
  await erase.click();
  await expect(page.getByText(/1 report erased\./)).toBeVisible();
  expect((await call(request, "GET", `/api/leads/${l.id}`, { token: ws.token })).status).toBe(404);
  await expect(page.getByRole("cell", { name: "Erasure" })).toBeVisible();
  expect(problems).toEqual([]);
});
// @relation(TST-047, REQ-F-102, scope=range_end)

// @relation(US-401-AC2, scope=range_start)
test("German page: confirmation word LÖSCHEN, the result in German sentences, record ids only under Details", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Erna", lastName: "Beispiel", email: "erna.beispiel@example.org", company: "Beispiel KG" },
    }),
  );
  await until(
    async () => (await call(request, "GET", `/api/leads/${l.id}`, { token: ws.token })).json?.sync?.status === "synced",
  );
  await page.addInitScript(() => localStorage.setItem("lc.console.lang", "de"));
  await signIn(page, ws.ownerEmail);
  await page.getByRole("link", { name: "Datenschutz", exact: true }).click();
  await page.getByLabel("E-Mail", { exact: true }).fill("erna.beispiel@example.org");
  await page.getByRole("button", { name: "Suchen", exact: true }).click();
  await page.getByLabel("Nachweis (Ticket, Notiz)").fill("Antwort von ernas Adresse, Ticket 7");
  const erase = page.getByRole("button", { name: "Auswahl löschen" });
  await page.getByLabel(/Geben Sie zur Bestätigung LÖSCHEN ein/).fill("LÖSCHEN");
  await erase.click();
  await expect(page.getByText(/^1 Bericht gelöscht\. /)).toBeVisible();
  const lines = page.getByTestId("crm-erasure-lines");
  await expect(lines).toContainText(
    /Demo CRM: \d+ Datens(atz|ätze) (wird|werden) gelöscht\.|Demo CRM: \d+ Datens(atz|ätze) gelöscht\./,
  );
  await expect(lines).not.toContainText("pending");
  await expect(lines).not.toContainText("contact/");
  await expect(page.getByText("created by leadfair for this conversation")).toHaveCount(0);
  await expect(page.getByText("Bericht(e)")).toHaveCount(0);
  if (process.env.FIX_SHOTS)
    await page.screenshot({ path: `${process.env.FIX_SHOTS}/m8-us401-erasure-de.png`, fullPage: true });
  expect(problems).toEqual([]);
});
// @relation(US-401-AC2, scope=range_end)
