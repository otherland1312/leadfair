// @relation(US-235-AC5, US-404, US-119, US-356-AC2, US-356-AC3, US-351-AC2, US-351-AC3, US-401-AC2, US-341-AC3, scope=file)
// Mail and privacy console + public pages: DOI confirmation page, unsubscribe page (
// AC2), sending domain page, per-person statistics switch + works-council page,
// debrief at 390 px and per-person rows, DE erase word, default template
// on a fresh event. axe on every new screen.
import { expect, test } from "@playwright/test";
import { axe, call, lead, putLead, signIn, until, watchConsole, workspace } from "./helpers.ts";
import { closeOwner, doiPath, mailReady, marketingRecord, owner, publishDns, unsubscribePath } from "./mail-helpers.ts";

test.afterAll(closeOwner);
/** sign in and wait for the console shell (the token is set) */
const signedIn = async (page: Parameters<typeof signIn>[0], email: string) => {
  await signIn(page, email);
  await expect(page.getByRole("navigation", { name: /Main navigation|Hauptnavigation/ })).toBeVisible();
};
const consent = (language: "de" | "en") => ({
  marketingEmail: true,
  capturedAt: new Date().toISOString(),
  noticeVersion: "default-v1",
  language,
});

// @relation(US-235-AC5, scope=range_start)
test("the DOI confirmation page works without login, in the visitor's language, in one click", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  await mailReady(request, ws);
  const l = await putLead(request, ws.deviceKey, lead(ws.eventId, { consent: consent("de") }));
  const path = await doiPath(ws, l.id);
  // a fresh browser context: no console session
  await page.context().clearCookies();
  await page.goto(path);
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.getByRole("heading", { name: "E-Mails bestätigen" })).toBeVisible();
  await expect(page.getByText(/Ja, ich möchte Informationen zu Produkten/)).toBeVisible();
  await axe(page, "doi-confirm");
  await page.getByRole("button", { name: "Ja, ich bestätige" }).click();
  await expect(page.getByRole("heading", { name: "Danke, bestätigt" })).toBeVisible();
  const r = await marketingRecord(ws.tenantId, l.id);
  expect([r.doi_status, r.doi_language]).toEqual(["confirmed", "de"]);
  expect(r.doi_ip).toBeTruthy();
  // the language switch keeps working for an English reader
  await page.goto(`${path}?lang=en`);
  await expect(page.getByRole("heading", { name: "Thank you, confirmed" })).toBeVisible();
  expect(problems).toEqual([]);
});
// @relation(US-235-AC5, scope=range_end)

// @relation(US-404-AC2, scope=range_start)
test("the withdrawal page works without login in the visitor's language", async ({ page, request }) => {
  const ws = await workspace(request);
  await mailReady(request, ws);
  const l = await putLead(request, ws.deviceKey, lead(ws.eventId, { consent: consent("de") }));
  const path = await unsubscribePath(ws, l.id);
  await page.context().clearCookies();
  await page.goto(path);
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await axe(page, "unsubscribe");
  await page.getByRole("button", { name: "Abmelden" }).click();
  await expect(page.getByRole("heading", { name: "Abgemeldet" })).toBeVisible();
  expect((await marketingRecord(ws.tenantId, l.id)).withdrawn_at).toBeTruthy();
});
// @relation(US-404-AC2, scope=range_end)

// @relation(US-119, scope=range_start)
test("sending domain page: records with copy buttons, Verify names the missing record, then active", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  await signedIn(page, ws.ownerEmail);
  await page.goto("/console/privacy?tab=domain");
  await expect(page.getByRole("heading", { name: "Sending domain", exact: true })).toBeVisible();
  await expect(page.getByText(/No sending domain yet/)).toBeVisible();
  const domain = `kessler-${Date.now().toString(36)}.example`;
  await page.getByLabel("Your domain").fill(domain);
  await page.getByRole("button", { name: "Set up domain" }).click();
  await expect(page.getByText(`E-mails leave from messe@${domain}`)).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy value of DKIM key" })).toBeVisible();
  await expect(page.getByTestId("domain-status")).toHaveText(/Not verified yet/);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await expect(page.getByTestId("check-dmarc")).toHaveText(
    new RegExp(`Not found at _dmarc\\.${domain.replace(/\./g, "\\.")}`),
  );
  await axe(page, "sending-domain");
  const records = (await call(request, "GET", "/api/mail/domain", { token: ws.token })).json.domain.records;
  publishDns(records);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await expect(page.getByTestId("domain-status")).toHaveText(/Verified: e-mails leave from this domain/);
  await expect(page.getByTestId("check-dkim")).toHaveText("Found");
  expect(problems).toEqual([]);
});
// @relation(US-119, scope=range_end)

// @relation(US-356-AC2, US-356-AC3, US-351-AC3, scope=range_start)
test("an owner switches per-person numbers on (audited); the page links the works-council description", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  await putLead(request, ws.deviceKey, lead(ws.eventId));
  await until(
    async () => (await call(request, "GET", "/api/dashboard/analytics", { token: ws.token })).json.total >= 1,
  );
  await signedIn(page, ws.ownerEmail);
  await page.getByRole("link", { name: "Live analytics", exact: true }).click();
  await expect(page.getByTestId("team-only")).toBeVisible();
  await expect(page.getByTestId("per-person")).toHaveCount(0);
  await page.getByRole("link", { name: "Statistics settings" }).click();
  await expect(page.getByTestId("per-person-state")).toHaveText(/off/);
  const info = page.getByRole("link", { name: "One-page description for the works council and the DPO" });
  await expect(info).toHaveAttribute("href", /\/info\/works-council/);
  await axe(page, "privacy-stats");
  await page.getByLabel(/^Basis/).fill("Works agreement of 2027-01-10");
  await page.getByRole("button", { name: "Switch on numbers per person" }).click();
  // "per person" contains "on": wait for the switched sentence itself (the off text matched at once: a race)
  await expect(page.getByTestId("per-person-state")).toHaveText(/are on\b/);
  const audit = await until(async () =>
    (await call(request, "GET", "/api/audit?entity=tenant", { token: ws.token })).json.find(
      (a: any) => a.action === "analytics.per_person_changed",
    ),
  );
  expect([audit.diff.to, audit.diff.note]).toEqual([true, "Works agreement of 2027-01-10"]);
  await page.getByRole("link", { name: "Live analytics", exact: true }).click();
  await expect(page.getByTestId("per-person")).toBeVisible();
  const desc = await page.request.get(`/info/works-council?lang=en`);
  expect(desc.status()).toBe(200);
  expect(await desc.text()).toContain("works council");
});
// @relation(US-356-AC2, US-356-AC3, US-351-AC3, scope=range_end)

// @relation(US-351-AC2, scope=range_start)
test("at 390 px the first debrief number is visible without scrolling past the navigation", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  await putLead(request, ws.deviceKey, lead(ws.eventId));
  await page.setViewportSize({ width: 390, height: 844 });
  await signedIn(page, ws.ownerEmail);
  await page.goto("/console/analytics");
  const first = page.getByTestId("debrief-counters").locator(".counter").first();
  await expect(first).toBeVisible();
  const box = (await first.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(844);
  const nav = (await page
    .getByRole("navigation", { name: /Main|Haupt/ })
    .first()
    .boundingBox())!;
  expect(nav.y).toBeGreaterThan(box.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await axe(page, "analytics-390");
});
// @relation(US-351-AC2, scope=range_end)

// @relation(US-401-AC2, scope=range_start)
test("the erase confirmation word follows the UI language (LÖSCHEN in German)", async ({ page, request }) => {
  const ws = await workspace(request);
  const email = `erika.${Date.now().toString(36)}@example.org`;
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, { contact: { firstName: "Erika", lastName: "Muster", email, company: "Musterfirma GmbH" } }),
  );
  await signedIn(page, ws.ownerEmail);
  await page.evaluate(() => localStorage.setItem("lc.console.lang", "de"));
  await page.goto("/console/privacy");
  await page.getByLabel("E-Mail", { exact: true }).fill(email);
  await page.getByRole("button", { name: "Suchen", exact: true }).click();
  await page.getByLabel(/Nachweis|Referenz/).fill("Antwort von der Adresse, Ticket 12");
  const erase = page.getByRole("button", { name: "Auswahl löschen" });
  await page.getByLabel(/Geben Sie zur Bestätigung LÖSCHEN ein/).fill("ERASE");
  await expect(erase).toHaveAttribute("aria-disabled", "true");
  await page.getByLabel(/Geben Sie zur Bestätigung LÖSCHEN ein/).fill("LÖSCHEN");
  await erase.click();
  await until(async () => (await call(request, "GET", `/api/leads/${l.id}`, { token: ws.token })).status === 404);
  await page.evaluate(() => localStorage.setItem("lc.console.lang", "en"));
});
// @relation(US-401-AC2, scope=range_end)

// @relation(US-341-AC3, scope=range_start)
test("on a fresh event the lead page and the event settings agree that a template exists", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const l = await putLead(request, ws.deviceKey, lead(ws.eventId, { consent: consent("en") }));
  await signedIn(page, ws.ownerEmail);
  await page.goto(`/console/leads/${l.id}`);
  await expect(page.getByText("Thank you for visiting us at Hannover Messe 2027")).toBeVisible();
  await expect(page.getByText(/no follow-up template yet/i)).toHaveCount(0);
  await page.goto("/console/events");
  await expect(page.getByText(/default-en/).first()).toBeVisible();
  void owner;
});
// @relation(US-341-AC3, scope=range_end)

// @relation(US-117, scope=range_start)
test("the DPO sees the draft live on the phone (visitor and staff view) and confirms before publishing", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  await signedIn(page, ws.ownerEmail);
  await page.goto("/console/privacy?tab=texts");
  await page.getByRole("button", { name: "Publish new version: Marketing e-mail consent DE" }).click();
  const box = page.getByLabel("Text: Marketing e-mail consent DE");
  await box.fill("Ja, Kessler darf mir Angebote per E-Mail senden. Widerruf jederzeit.");
  const phone = page.getByTestId("phone-marketing_email-de");
  await expect(phone).toContainText("Ja, Kessler darf mir Angebote per E-Mail senden.");
  await expect(phone).toContainText("Draft (not published yet)");
  await expect(phone).toContainText("Zurück an das Standpersonal");
  await phone.getByRole("tab", { name: "Staff sees" }).click();
  await expect(phone).toContainText("Ask the visitor:");
  await axe(page, "texts-draft-preview");
  await page.getByRole("button", { name: "Publish new version", exact: true }).click();
  await expect(page.getByTestId("publish-confirm")).toContainText(
    "Publish v2? It goes live on all phones at the next sync",
  );
  await page.getByRole("button", { name: "Publish new version", exact: true }).click();
  await expect(page.getByText("Published.")).toBeVisible();
  const cur = (await call(request, "GET", "/api/consent-texts", { token: ws.deviceKey })).json.texts.find(
    (t: any) => t.purpose === "marketing_email" && t.language === "de",
  );
  expect([cur.version, cur.body]).toEqual([
    "v2",
    "Ja, Kessler darf mir Angebote per E-Mail senden. Widerruf jederzeit.",
  ]);
});
// @relation(US-117, scope=range_end)

// @relation(US-235, scope=range_start)
test("the leads grid shows the marketing state in words, not the booth flag; the DOI tab counts correctly", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  await mailReady(request, ws);
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: {
        firstName: "Paula",
        lastName: "Pending",
        email: `paula.${Date.now().toString(36)}@visitor.example`,
        company: "P AG",
      },
      consent: consent("en"),
    }),
  );
  await doiPath(ws, l.id);
  await signedIn(page, ws.ownerEmail);
  await page.goto("/console/leads");
  await expect(page.getByText("Spoken yes · confirmation pending")).toBeVisible();
  await page.goto("/console/privacy?tab=doi");
  await expect(page.getByTestId("doi-pending")).toContainText("1");
  await expect(page.getByTestId("doi-sent")).toHaveText(/^1 confirmation e-mail sent/);
  await axe(page, "doi-tab");
});
// @relation(US-235, scope=range_end)
