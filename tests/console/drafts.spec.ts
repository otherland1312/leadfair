// @relation(US-346, scope=file)
// Console E2E: the follow-up draft on the lead page. "Draft follow-up" shows a progress line and
// the draft (marked as AI-written, removed sentences struck through in place), options regenerate it, the text can be
// edited, and "Open in Outlook" / "Open in Gmail" / "Open in mail app" / "Copy" carry recipient, subject and body (a
// body too long for a link is copied with a notice; no address -> copy only). LLM_MODE=mock (deterministic EU mock).
// Lives in tests/console because the console Playwright run (pnpm test:console, CI junit-console.xml) only reads this
// directory; the API side of drafts is tested in tests/drafts.
import { expect, test, type Page } from "@playwright/test";
import { axe, call, lead, putLead, signedConsent, signIn, uid, workspace } from "./helpers.ts";
import { owner } from "./mail-helpers.ts";

const params = (href: string) =>
  href.startsWith("mailto:") ? new URLSearchParams(href.split("?")[1]) : new URL(href).searchParams;
const readClipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

// @relation(US-346-AC4, scope=range_start)
test("'Open in Outlook', 'Open in Gmail', 'Open in mail app' and 'Copy' carry recipient, subject and body; a body too long for a link is copied with a notice", async ({
  page,
  request,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const ws = await workspace(request);
  const email = `vera.${uid()}@visit.test`;
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Vera", lastName: "Visitor", email, company: "Visit AG" },
      locale: "de-DE",
      notes: "Fragt nach dem Datenblatt DR-40.",
    }),
  );
  expect(
    (
      await call(request, "POST", `/api/leads/${l.id}/tasks`, {
        token: ws.token,
        body: { text: "Datenblatt DR-40 schicken" },
      })
    ).status,
  ).toBe(201);
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
  await page.goto(`/console/leads/${l.id}`);
  const panel = page.getByTestId("draft-panel");
  await expect(panel).toBeVisible();
  // the consent line says what the reply mode really holds
  await expect(panel.getByTestId("draft-marketing")).toContainText(
    "holds only the greeting, thanks, what the visitor asked for (team notes), the agreed tasks and at most one personal sentence by the AI",
  );
  await panel.getByTestId("draft-create").click();
  await expect(panel.getByTestId("draft-result")).toBeVisible({ timeout: 10_000 });
  // AI Act Art. 50: marked as AI-written; the invented discount is struck through in place with the reason
  await expect(panel.getByTestId("draft-ai-mark")).toContainText("Written by AI");
  const flag = panel.getByTestId("draft-review").getByTestId("draft-flag");
  await expect(flag).toHaveCount(1);
  await expect(flag).toContainText("Messerabatt");
  // the AI's personal sentence gets one fixed reason (no folded word list)
  await expect(flag).toContainText(
    "the AI sentence may only say that you enjoyed the conversation about a recorded topic",
  );
  await expect(flag.locator(".draft-why")).toHaveText(/^Removed: [^;]*(; [^;]*)?$/);
  // removals counted by cause in one line; no "if it is true" hint when nothing can be inserted;
  // the reply-mode explanation is part of the consent line
  await expect(panel.getByTestId("draft-removed-count")).toHaveText(
    "Removed, struck through below: 1 needs marketing consent.",
  );
  await expect(panel.getByTestId("draft-if-true")).toHaveCount(0);
  await expect(panel.getByTestId("draft-marketing")).toContainText("everything else is built from the record");
  await expect(panel.getByTestId("draft-reply-mode")).toHaveCount(0);
  await expect(panel.getByTestId("draft-responsible")).toHaveText(
    "You can change anything in your mail program. You are responsible for what you send.",
  );
  // with a draft the one primary action is opening the mail; "Write again" is a ghost button
  await expect(panel.getByTestId("draft-open-outlook")).toHaveClass(/btn-primary/);
  await expect(panel.getByTestId("draft-create")).toHaveClass(/btn-ghost/);
  // model and prompt version only under Details
  await expect(panel.getByTestId("draft-ai-mark").locator("summary")).toHaveText("Details");
  await expect(panel.getByTestId("draft-review")).toContainText("Datenblatt DR-40 schicken");
  await axe(page, "lead-draft");
  // the links carry recipient, subject and the kept text (never the removed sentence)
  const subject = await panel.getByTestId("draft-subject").inputValue();
  expect(subject).toMatch(/Ihr Besuch an unserem Stand/);
  for (const [id, su] of [
    ["outlook", "subject"],
    ["gmail", "su"],
    ["mailto", "subject"],
  ] as const) {
    const href = (await panel.getByTestId(`draft-open-${id}`).getAttribute("href"))!;
    const q = params(href);
    expect(q.get(su)).toBe(subject);
    expect(q.get("body")).toContain("Datenblatt DR-40 schicken");
    expect(q.get("body")).not.toContain("Messerabatt");
    if (id === "mailto") expect(href.startsWith(`mailto:${email}?`)).toBe(true);
    else expect(q.get("to")).toBe(email);
  }
  expect(new URL((await panel.getByTestId("draft-open-outlook").getAttribute("href"))!).host).toBe(
    "outlook.office.com",
  );
  expect(new URL((await panel.getByTestId("draft-open-gmail").getAttribute("href"))!).host).toBe("mail.google.com");
  // Copy text: the body only; the subject has its own copy button
  await panel.getByTestId("draft-copy").click();
  await expect(panel.getByText("Copied to the clipboard.")).toBeVisible();
  const copied = await readClipboard(page);
  expect(copied).not.toContain("To:");
  expect(copied).not.toContain("Subject:");
  expect(copied).toContain("Datenblatt DR-40 schicken");
  await panel.getByTestId("draft-copy-subject").click();
  expect(await readClipboard(page)).toBe(subject);
  // a body too long for a link: recipient + subject in the link, the body on the clipboard, a notice
  await panel.getByTestId("draft-edit").click();
  // in edit mode the removed sentence stays below the text with its reason; one removed for
  // missing consent cannot be inserted with one click
  await expect(panel.getByTestId("draft-removed")).toContainText("Messerabatt");
  await expect(panel.getByTestId("draft-removed-why")).toContainText("needs marketing consent, cannot be inserted");
  await expect(panel.getByTestId("draft-insert")).toHaveCount(0);
  const long = `${"Wir haben über Ihre Linie gesprochen. ".repeat(250)}Ende.`;
  await panel.getByTestId("draft-body").fill(long);
  const outlook = panel.getByTestId("draft-open-outlook");
  await expect(outlook).toHaveAttribute("data-body-in-link", "no");
  await expect(outlook).toContainText("text is copied"); // said before the click
  const href = (await outlook.getAttribute("href"))!;
  expect(params(href).get("to")).toBe(email);
  expect(params(href).get("subject")).toBe(subject);
  expect(params(href).has("body")).toBe(false);
  // the link opens a new tab: stop it at the network edge (no real mailbox in tests)
  await context.route("https://outlook.office.com/**", (r) => r.fulfill({ status: 200, body: "ok" }));
  const popup = page.waitForEvent("popup");
  await outlook.click();
  await (await popup).close();
  await expect(panel.getByText(/too long for this mail link/)).toBeVisible();
  expect(await readClipboard(page)).toBe(long);
});
// @relation(US-346-AC4, scope=range_end)

// @relation(US-346-AC5, scope=range_start)
test("'Shorter', 'More formal', 'Sie / Du' and the language change and regenerate the draft; the text is editable before it is opened", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const email = `lena.${uid()}@visit.test`;
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Lena", lastName: "Hoffmann", email, company: "Hoffmann Sensorik" },
      locale: "de-DE",
    }),
  );
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
  await page.goto(`/console/leads/${l.id}`);
  const panel = page.getByTestId("draft-panel");
  await panel.getByTestId("draft-create").click();
  await expect(panel.getByTestId("draft-review")).toContainText("Guten Tag Lena Hoffmann,");
  // Du + shorter (the panel says the shown draft no longer matches the options)
  await panel.getByLabel("Du").check();
  await panel.getByLabel("Shorter").check();
  await expect(panel.getByTestId("draft-options-changed")).toBeVisible();
  await panel.getByTestId("draft-create").click();
  await expect(panel.getByTestId("draft-review")).toContainText("Hallo Lena,");
  // language: English, more formal
  await panel.getByLabel("Language").selectOption("en");
  await expect(panel.getByLabel("Du")).toHaveCount(0);
  await panel.getByLabel("More formal").check();
  await panel.getByTestId("draft-create").click();
  await expect(panel.getByTestId("draft-review")).toContainText("Dear Lena Hoffmann,");
  const drafts = (await call(request, "GET", `/api/leads/${l.id}/drafts`, { token: ws.token })).json.drafts;
  expect(drafts[0].options).toEqual({ language: "en", shorter: true, formal: true, address: null });
  expect(drafts[1].options).toEqual({ language: "de", shorter: true, formal: false, address: "du" });
  // edit before opening: the links carry the edited text and subject
  await panel.getByTestId("draft-edit").click();
  await panel.getByTestId("draft-body").fill("Dear Lena Hoffmann,\n\nhere is my own sentence.\n\nBest regards");
  await panel.getByTestId("draft-subject").fill("My own subject");
  const q = params((await panel.getByTestId("draft-open-gmail").getAttribute("href"))!);
  expect(q.get("su")).toBe("My own subject");
  expect(q.get("body")).toBe("Dear Lena Hoffmann,\r\n\r\nhere is my own sentence.\r\n\r\nBest regards");
  // "Write again" over edited text asks first
  await panel.getByTestId("draft-create").click();
  await expect(panel.getByText("Your changes to the text will be replaced")).toBeVisible();
  await panel.getByRole("button", { name: "Keep my text" }).click();
  // mark as sent: a note entry in the conversation; the text marked as sent is kept
  await panel.getByTestId("draft-mark-sent").click();
  await expect(panel.getByText(/Sent from your own mailbox on/)).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("draft-last-sent")).toContainText("Follow-up sent on");
  await expect(page.getByTestId("draft-body")).toHaveValue(
    "Dear Lena Hoffmann,\n\nhere is my own sentence.\n\nBest regards",
  );
});
// @relation(US-346-AC5, scope=range_end)

// @relation(US-346-AC7, scope=range_start)
test("a visitor without an e-mail address: no compose link, copy only", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const ws = await workspace(request);
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, { contact: { firstName: "Paul", lastName: "Papier", company: "Papier GmbH" } }),
  );
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
  await page.goto(`/console/leads/${l.id}`);
  const panel = page.getByTestId("draft-panel");
  await panel.getByTestId("draft-create").click();
  await expect(panel.getByTestId("draft-result")).toBeVisible();
  await expect(panel.getByText("This conversation has no e-mail address")).toBeVisible();
  await expect(panel.locator("[data-testid^='draft-open-']")).toHaveCount(0);
  await panel.getByTestId("draft-copy").click();
  const copied = await readClipboard(page);
  expect(copied).not.toContain("To:");
  expect(copied).toContain("Subject:");
});
// @relation(US-346-AC7, scope=range_end)

// @relation(US-346, scope=range_start)
test("one follow-up card on the lead page: one consent line naming the double opt-in, the personal mail and the event's template mail", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Olga", lastName: "Optin", email: `olga.${uid()}@visit.test`, company: "Optin AG" },
      consent: signedConsent(),
    }),
  );
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
  await page.goto(`/console/leads/${l.id}`);
  const area = page.getByTestId("followup-area");
  await expect(area).toBeVisible();
  await expect(page.getByRole("heading", { name: "Follow-up", exact: true })).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Follow-up e-mail" })).toHaveCount(0);
  await expect(area.getByTestId("draft-panel")).toBeVisible();
  await expect(area.getByTestId("followup-template")).toContainText("Event template mail (sent by leadfair)");
  // the consent line says why: the double opt-in is pending
  await expect(area.getByTestId("draft-marketing")).toContainText(
    "waiting for the visitor's confirmation (double opt-in)",
  );
  await expect(area.locator(".btn-primary")).toHaveCount(1);
  await axe(page, "lead-followup-area");
});
// @relation(US-346, scope=range_end)

// @relation(US-346-AC1, scope=range_start)
test("with the AI budget used up the panel says so in words and the user can write the mail by hand", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const email = `bo.${uid()}@budget.test`;
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, { contact: { firstName: "Bo", lastName: "Budget", email } }),
  );
  await owner(ws.tenantId, (c) => c.query("update tenant set llm_budget_usd_month = 0 where id = $1", [ws.tenantId]));
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
  await page.goto(`/console/leads/${l.id}`);
  const panel = page.getByTestId("draft-panel");
  await panel.getByTestId("draft-create").click();
  await expect(panel.getByTestId("draft-error")).toHaveText(
    "Your workspace's AI budget for this month is used up. Write this mail yourself, or ask an owner to raise the budget.",
  );
  await expect(panel.getByText("llm_budget", { exact: true })).toHaveCount(0);
  await panel.getByTestId("draft-write-yourself").click();
  await panel.getByTestId("draft-body").fill("Dear Bo Budget,\n\nthank you for your visit.");
  const q = params((await panel.getByTestId("draft-open-gmail").getAttribute("href"))!);
  expect(q.get("to")).toBe(email);
  expect(q.get("body")).toContain("thank you for your visit");
});
// @relation(US-346-AC1, scope=range_end)

// @relation(US-346-AC3, scope=range_start)
test("consent withdrawn after drafting: the stored draft cannot be opened or copied; the panel asks to write it again", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Wim", lastName: "Withdraw", email: `wim.${uid()}@visit.test` },
      consent: signedConsent(),
    }),
  );
  await owner(ws.tenantId, (c) =>
    c.query(
      "update consent_record set doi_status = 'confirmed', doi_confirmed_at = now(), doi_recipient_hash = repeat('c', 64) where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'",
      [ws.tenantId, l.id],
    ),
  );
  expect((await call(request, "POST", `/api/leads/${l.id}/drafts`, { token: ws.token, body: {} })).json.marketing).toBe(
    "confirmed",
  );
  await owner(ws.tenantId, (c) =>
    c.query(
      "update consent_record set withdrawn_at = now() where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'",
      [ws.tenantId, l.id],
    ),
  );
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
  await page.goto(`/console/leads/${l.id}`);
  const panel = page.getByTestId("draft-panel");
  await expect(panel.getByTestId("draft-stale")).toContainText("Write it again before you send it");
  await expect(panel.locator("[data-testid^='draft-open-']")).toHaveCount(0);
  await expect(panel.getByTestId("draft-copy")).toHaveCount(0);
  await expect(panel.getByTestId("draft-mark-sent")).toHaveCount(0);
  await expect(panel.getByTestId("draft-create")).toHaveClass(/btn-primary/);
});
// @relation(US-346-AC3, scope=range_end)

// @relation(US-346-AC3, scope=range_start)
test("with confirmed DOI a sentence the record does not support can be inserted (reason shown); an expired double opt-in is named as such", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Dora", lastName: "Doi", email: `dora.${uid()}@visit.test` },
      consent: signedConsent(),
    }),
  );
  await owner(ws.tenantId, (c) =>
    c.query(
      "update consent_record set doi_status = 'confirmed', doi_confirmed_at = now(), doi_recipient_hash = repeat('e', 64) where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'",
      [ws.tenantId, l.id],
    ),
  );
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
  await page.goto(`/console/leads/${l.id}`);
  const panel = page.getByTestId("draft-panel");
  await expect(panel.getByTestId("draft-marketing")).toContainText(
    "a second check removes every sentence the notes do not support",
  );
  await panel.getByTestId("draft-create").click();
  await expect(panel.getByTestId("draft-result")).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByTestId("draft-reply-mode")).toHaveCount(0);
  await panel.getByTestId("draft-edit").click();
  const item = panel.getByTestId("draft-removed-item").filter({ hasText: "fair discount" });
  await expect(item.getByTestId("draft-removed-why")).toContainText("is not in the notes or promises");
  await item.getByTestId("draft-insert").click();
  await expect(panel.getByTestId("draft-body")).toHaveValue(/fair discount/);
  await owner(ws.tenantId, (c) =>
    c.query(
      "update consent_record set doi_status = 'expired', doi_confirmed_at = null where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'",
      [ws.tenantId, l.id],
    ),
  );
  await page.reload();
  await expect(page.getByTestId("draft-marketing")).toContainText(
    "did not confirm the double opt-in mail in time (expired)",
  );
});
// @relation(US-346-AC3, scope=range_end)
