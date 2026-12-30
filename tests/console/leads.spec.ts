// @relation(TST-036, REQ-F-070, TST-028, REQ-F-052, TST-063, REQ-NF-022, scope=file)
// grid: filter, sort, detail, follow-up blocked without
// consent in the UI, axe on grid and detail.
import { expect, test } from "@playwright/test";
import { axe, call, lead, putLead, shot, signedConsent, signIn, until, watchConsole, workspace } from "./helpers.ts";
import { confirmDoi, mailReady } from "./mail-helpers.ts";

// @relation(TST-036, REQ-F-070, TST-028, REQ-F-052, scope=range_start)
test("leads grid -> detail -> follow-up blocked without consent, sent with consent", async ({ page, request }) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  const tpl = {
    defaultLanguage: "en",
    fromName: "Kessler Antriebe",
    variants: [
      {
        key: "drives",
        language: "en",
        when: [{ question: "interest", includes: "Drives" }],
        subject: "Drives for {{contact.company}}",
        body: "Hello {{contact.firstName}},\nthe drive brochure is attached.",
      },
      {
        key: "default",
        language: "en",
        subject: "Thank you for visiting {{event.name}}",
        body: "Hello {{contact.firstName}}",
      },
    ],
    attachments: [],
  };
  const put = await call(request, "PUT", `/api/events/${ws.eventId}/follow-up-template`, {
    token: ws.token,
    body: { template: tpl, version: 0 },
  });
  expect(put.status, put.text).toBe(200);
  // sending rules: paid pass, aged workspace, verified sending domain; the visitor confirmed the DOI
  await mailReady(request, ws);
  const withConsent = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: {
        firstName: "Anna",
        lastName: "Becker",
        email: "anna.becker@kessler.test",
        company: "Kessler Antriebe GmbH",
      },
      consent: signedConsent(),
    }),
  );
  await confirmDoi(ws, withConsent.id);
  const noConsent = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: {
        firstName: "Marta",
        lastName: "Kowalska",
        email: "marta@pol-logistyka.test",
        company: "Pol-Logistyka",
      },
      answers: { interest: ["Sensors"], timeline: "> 12 months", budget: false },
    }),
  );
  for (let i = 0; i < 6; i++)
    await putLead(
      request,
      ws.deviceKey,
      lead(ws.eventId, {
        contact: {
          firstName: `Visitor${i}`,
          lastName: `Number${i}`,
          email: `v${i}@example-co.test`,
          company: `Firma ${i} AG`,
        },
        source: i % 2 ? "badge" : "card",
      }),
    );
  await until(
    async () => (await call(request, "GET", "/api/dashboard/leads?sync=synced", { token: ws.token })).json.total >= 8,
  );

  await signIn(page, ws.ownerEmail);
  await page.getByRole("link", { name: "Leads", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Leads", exact: true })).toBeVisible();
  await expect(page.getByText("8 leads")).toBeVisible();
  await axe(page, "leads-grid");
  await shot(page, "06-leads-grid");

  // server-side search and sort
  await page.getByLabel("Search name, company, e-mail").fill("Kowalska");
  await expect(page.getByText("1 lead", { exact: true })).toBeVisible(); // ICU plural
  await page.getByLabel("Search name, company, e-mail").fill("");
  await expect(page.getByText("8 leads")).toBeVisible();
  await page.getByRole("button", { name: "Sort by Score" }).click();
  await expect(page).toHaveURL(/sort=score/);

  // no consent: the send button is disabled and says why
  await page.getByRole("link", { name: "Marta Kowalska" }).click();
  await expect(page.getByRole("heading", { name: "Marta Kowalska" })).toBeVisible();
  const send = page.getByRole("button", { name: "Send follow-up" });
  await expect(send).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByText(/Sending is blocked: the visitor did not consent/)).toBeVisible();
  await send.click({ force: true });
  expect((await call(request, "GET", `/api/leads/${noConsent.id}/follow-up`, { token: ws.token })).json).toEqual([]);
  await axe(page, "lead-detail-blocked");

  // with consent: variant "drives" chosen by the answer, sent once
  await page.goto(`/console/leads/${withConsent.id}`);
  await expect(page.getByText("Drives for Kessler Antriebe GmbH")).toBeVisible();
  await page.getByRole("button", { name: "Send follow-up" }).click();
  await expect(page.getByText(/Follow-up queued \(drives, en\)/)).toBeVisible();
  await until(
    async () =>
      (await call(request, "GET", `/api/leads/${withConsent.id}/follow-up`, { token: ws.token })).json?.[0]?.status ===
      "sent",
  );
  await page.reload();
  await expect(page.getByText("Sent follow-ups")).toBeVisible();
  await axe(page, "lead-detail");
  await shot(page, "07-lead-detail");
  expect(problems).toEqual([]);
});
// @relation(TST-036, REQ-F-070, TST-028, REQ-F-052, scope=range_end)

// @relation(US-232-AC1, scope=range_start)
test("a visitor who said No: the lead page reads 'E-mail consent: No'", async ({ page, request }) => {
  const ws = await workspace(request);
  const no = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Nora", lastName: "Nein", email: "nora@nein.test", company: "Nein GmbH" },
      consent: {
        marketingEmail: false,
        capturedAt: new Date().toISOString(),
        noticeVersion: "default-v1",
        method: "spoken",
      },
    }),
  );
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("link", { name: "Leads", exact: true })).toBeVisible();
  await page.goto(`/console/leads/${no.id}`);
  await expect(page.getByRole("heading", { name: "Nora Nein" })).toBeVisible();
  await expect(page.getByTestId("email-consent")).toHaveText("E-mail consent: No");
});
// @relation(US-232-AC1, scope=range_end)
