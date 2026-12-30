// @relation(US-112, US-116, US-113, US-118, US-117-AC3, US-316, scope=file)
// Console setup: questionnaire rules + topic, badge source,
// connect later / CSV, consent-text checklist, organiser import.
import { expect, test, type Page } from "@playwright/test";
import { visibleQuestions } from "../../packages/questionnaire-engine/src/index.ts";
import { axe, call, shot, signIn, until, watchConsole, workspace } from "./helpers.ts";

// a date in the event's time zone (Europe/Berlin by default): the checklist counts days there, so a UTC date is a day off
// between midnight in Berlin and midnight UTC
const soon = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
const question = (page: Page, n: number) => page.getByTestId(`question-${n}`);
/** sign in, wait until the console shell is there (the token is stored), then open a page */
async function enter(page: Page, email: string, path: string) {
  await signIn(page, email);
  await expect(page.getByRole("link", { name: "Setup", exact: true })).toBeVisible();
  await page.goto(path);
}

async function addQuestion(page: Page, n: number, label: string, type: string, options?: string) {
  await page.getByRole("button", { name: "Add question", exact: true }).click();
  const q = question(page, n);
  await q.getByLabel("Question", { exact: true }).fill(label);
  await q.getByLabel("Answer type").selectOption(type);
  if (options) await q.getByLabel("Choices (one per line)").fill(options);
  return q;
}

// @relation(US-112-AC1, US-112-AC3, scope=range_start)
test("rules as sentences (depth 3) save and the engine evaluates them; exactly one intention (topic) question", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  await enter(page, ws.ownerEmail, "/console/setup?step=2");
  await expect(page.getByRole("heading", { name: "What should booth staff ask?" })).toBeVisible();
  // seeded: 1 interest (multi), 2 timeline (single), 3 budget (yes/no)
  const users = await addQuestion(page, 4, "How many users?", "number");
  await users.getByTestId("add-rule-4").click();
  await users.getByLabel("Show only if").selectOption({ label: "When do they plan to buy?" });
  await users.getByLabel("is", { exact: true }).selectOption("< 3 months");
  await expect(users.getByText('Show "How many users?" if "When do they plan to buy?" is < 3 months')).toBeVisible();
  const cloud = await addQuestion(page, 5, "Cloud or on-premises?", "single", "Cloud\nOn-premises");
  await cloud.getByTestId("add-rule-5").click();
  await cloud.getByLabel("Show only if").selectOption({ label: "How many users?" });
  await expect(cloud.getByText('Show "Cloud or on-premises?" once "How many users?" is answered')).toBeVisible();
  const region = await addQuestion(page, 6, "Data region", "single", "EU\nUS");
  await region.getByTestId("add-rule-6").click();
  await region.getByLabel("Show only if").selectOption({ label: "Cloud or on-premises?" });
  await region.getByLabel("is", { exact: true }).selectOption("Cloud");
  // a rule that points down is refused until fixed
  await region.getByRole("button", { name: "Move up (6)" }).click();
  await expect(page.getByText('"Cloud or on-premises?" comes further down.')).toBeVisible();
  await page.getByRole("button", { name: "Save questionnaire" }).click();
  await expect(page.getByText(/One condition needs a fix before saving/)).toBeVisible();
  await page.getByRole("button", { name: "Move down (5)" }).click();
  await expect(page.getByText('"Cloud or on-premises?" comes further down.')).toHaveCount(0);
  // removing a question others depend on asks first
  await page.getByRole("button", { name: "Remove question (4)" }).click();
  await expect(page.getByTestId("remove-confirm")).toContainText('shown only through "How many users?"');
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(question(page, 4).getByLabel("Question", { exact: true })).toHaveValue("How many users?");
  // topic: radio-like across single-choice questions
  await question(page, 2).getByLabel("This question is the conversation's topic").check();
  await question(page, 5).getByLabel("This question is the conversation's topic").check();
  await expect(question(page, 2).getByLabel("This question is the conversation's topic")).not.toBeChecked();
  await question(page, 2).getByLabel("This question is the conversation's topic").check();
  await axe(page, "wizard-2-rules");
  await shot(page, "20-wizard-rules");
  await page.getByRole("button", { name: "Save questionnaire" }).click();
  await expect(page.getByRole("heading", { name: "What does a badge scan give us here?" })).toBeVisible();

  const ev = (await call(request, "GET", `/api/events/${ws.eventId}`, { token: ws.token })).json;
  const qs = ev.questionnaire.questions;
  expect(qs.filter((q: any) => q.intention).map((q: any) => q.label)).toEqual(["When do they plan to buy?"]);
  const id = (label: string) => qs.find((q: any) => q.label === label).id;
  // the saved rules, run through the engine the phone uses (depth 3)
  const vis = (a: Record<string, unknown>) => visibleQuestions(ev.questionnaire, a as any).map((q) => q.label);
  expect(
    vis({
      [id("When do they plan to buy?")]: "< 3 months",
      [id("How many users?")]: 40,
      [id("Cloud or on-premises?")]: "Cloud",
    }),
  ).toContain("Data region");
  expect(
    vis({
      [id("When do they plan to buy?")]: "> 12 months",
      [id("How many users?")]: 40,
      [id("Cloud or on-premises?")]: "Cloud",
    }),
  ).not.toContain("Data region");
  expect(vis({})).not.toContain("How many users?");
  expect(problems).toEqual([]);
});
// @relation(US-112-AC1, US-112-AC3, scope=range_end)

// @relation(US-116-AC2, US-116-AC4, scope=range_start)
test("an ID-only badge switches the camera default to card and links the organiser import; DPO sentence per source", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  await enter(page, ws.ownerEmail, "/console/setup?step=3");
  await expect(page.getByRole("heading", { name: "What does a badge scan give us here?" })).toBeVisible();
  // a vCard badge first: values shown, our own capture
  await page
    .getByLabel("Text of a sample badge code")
    .fill("BEGIN:VCARD\nVERSION:3.0\nN:Becker;Anna\nORG:Kessler Antriebe\nTITLE:Einkauf\nEND:VCARD");
  await page.getByRole("button", { name: "Test badge" }).click();
  await expect(page.getByTestId("badge-result")).toContainText("Name, company, job title: the badge carries a vCard.");
  await expect(page.getByTestId("badge-result")).toContainText("Anna Becker");
  await expect(page.getByTestId("badge-result")).toContainText("Kessler Antriebe");
  await expect(page.getByTestId("dpo-sentences")).toContainText("We read it ourselves at the booth");
  // the fair's badges carry an ID only
  await page.getByLabel("Text of a sample badge code").fill("HM27-0042-7781");
  await page.getByRole("button", { name: "Test badge" }).click();
  await expect(page.getByTestId("badge-result")).toContainText("ID only: the organiser's lead service holds the data.");
  await page.getByTestId("badge-use").click();
  await expect(page.getByTestId("badge-chosen")).toContainText("The phones open the camera in card mode.");
  await expect(page.getByRole("link", { name: "Import the organiser's export" }).first()).toHaveAttribute(
    "href",
    "/console/import",
  );
  await expect(page.getByTestId("dpo-sentences")).toContainText(
    "we become controller of our copy (legitimate interest, Art. 6(1)(f) GDPR); the Art. 14 notice applies",
  );
  await expect(page.getByTestId("dpo-sentences")).toContainText("Wording pending lawyer review.");
  await expect(page.getByTestId("dpo-sentences")).toContainText("Business cards and typed leads");
  expect(
    (await call(request, "GET", `/api/events/${ws.eventId}/badge-setup`, { token: ws.token })).json.cameraDefault,
  ).toBe("card");
  await axe(page, "wizard-3-badges");
  await shot(page, "21-wizard-badges");
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Connect your CRM" })).toBeVisible();
  expect(problems).toEqual([]);
});
// @relation(US-116-AC2, US-116-AC4, scope=range_end)

// @relation(US-113-AC2, US-118-AC2, scope=range_start)
test("skip the CRM: the wizard continues, the output is CSV, the test lead waits for the CSV export", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  await enter(page, ws.ownerEmail, "/console/setup?step=4");
  await page.getByRole("button", { name: "Skip, use CSV for now", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Where do answers go in your CRM?" })).toBeVisible();
  await expect(page.getByText("What the CSV export contains")).toBeVisible();
  await expect(page.getByTestId("csv-columns")).toContainText("When do they plan to buy?");
  await expect(page.getByTestId("csv-columns")).toContainText("Rating (the event's scale)");
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.goto("/console/setup?step=7");
  await page.getByRole("button", { name: "Send a test lead", exact: true }).click();
  await expect(page.getByText("Test lead stored. Without a CRM it waits for the CSV export.")).toBeVisible();
  const csv = await call(request, "GET", "/api/leads.csv", { token: ws.token });
  expect(csv.status).toBe(200);
  expect(csv.text).toContain("Test lead");
  expect(problems).toEqual([]);
});
// @relation(US-113-AC2, US-118-AC2, scope=range_end)

// @relation(US-117-AC3, scope=range_start)
test("consent text missing <= 72 h: a blocking checklist item and one e-mail", async ({ page, request }) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  await call(request, "PATCH", `/api/events/${ws.eventId}`, {
    token: ws.token,
    body: { startsOn: soon(2), endsOn: soon(4), languages: ["en", "de"] },
  });
  for (const purpose of ["marketing_email", "capture_notice"])
    await call(request, "POST", "/api/consent-notices", {
      token: ws.token,
      body: { purpose, language: "en", version: `e2e-${Date.now()}`, body: `EN ${purpose}` },
    });
  await enter(page, ws.ownerEmail, "/console/setup");
  const item = page.getByTestId("setup-checklist");
  await expect(item).toContainText("Blocks the fair:");
  await expect(item).toContainText("No published consent and notice text for German.");
  await expect(item).toContainText("The event starts in 2 days.");
  await until(
    async () =>
      (await call(request, "GET", `/api/events/${ws.eventId}/setup/checklist`, { token: ws.token })).json.items[0]
        .notice,
  );
  await page.reload();
  await expect(item).toContainText("We e-mailed 1 event manager");
  await axe(page, "wizard-checklist-blocking");
  await shot(page, "22-wizard-checklist");
  const c = (await call(request, "GET", `/api/events/${ws.eventId}/setup/checklist`, { token: ws.token })).json;
  expect(c.items[0].notice.recipients).toBe(1);
  await item.getByRole("link", { name: "Publish the texts" }).click();
  await expect(page).toHaveURL(/\/console\/privacy/);
  expect(problems).toEqual([]);
});
// @relation(US-117-AC3, scope=range_end)

// @relation(US-316-AC3, scope=range_start)
test("organiser import: column mapping remembered per organiser; dry-run summary, per-row result, undo", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  // two ID-only badge scans at the booth
  for (const code of ["HM-1001", "HM-1002"]) {
    const l = {
      id: crypto.randomUUID(),
      eventId: ws.eventId,
      source: "badge",
      rawQr: code,
      contact: {},
      answers: {},
      capturedBy: "booth",
      capturedAt: new Date().toISOString(),
    };
    expect((await call(request, "PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status).toBe(200);
  }
  const csv = (rows: string[]) =>
    Buffer.from(["Kartennummer;Vorname;Nachname;Firma;E-Mail", ...rows].join("\r\n"), "utf8");
  const file = csv([
    "HM-1001;Anna;Becker;Kessler Antriebe;anna@kessler.example",
    "HM-1002;Jonas;Weber;Weber Robotik;",
    "HM-2001;Lena;Fischer;Fischer KG;lena@fischer.example",
    "HM-1001;Anna;Becker;;",
    ";;;Nur Firma;",
  ]);
  await enter(page, ws.ownerEmail, "/console/import");
  await expect(page.getByRole("heading", { name: "Import the organiser's lead export" })).toBeVisible();
  await page.getByLabel("Organiser's lead service").selectOption("LeadSuccess (convey)");
  await page.getByTestId("import-file").setInputFiles({ name: "messe-export.csv", mimeType: "text/csv", buffer: file });
  await axe(page, "import-1-file");
  await page.getByRole("button", { name: "Read the file" }).click();
  await expect(page.getByRole("heading", { name: /Which column is what\?/ })).toBeVisible();
  const mapping = page.getByTestId("column-mapping");
  // "Kartennummer" is not a known header word: the CRM admin maps it once
  await expect(mapping.getByLabel("Badge ID", { exact: true })).toHaveValue("");
  await expect(mapping.getByLabel("First name", { exact: true })).toHaveValue("Vorname");
  await mapping.getByLabel("Badge ID", { exact: true }).selectOption("Kartennummer");
  await expect(page.getByTestId("import-preview")).toContainText("Kessler Antriebe");
  await page.getByRole("button", { name: "Check the import" }).click();
  await expect(page.getByTestId("dry-summary")).toHaveText(
    "5 rows: 2 match scanned visitors (0 by e-mail only), 0 new persons, 1 duplicate, 1 error.",
  );
  // unscanned visitors only on a deliberate tick
  await page.getByLabel(/Also add visitors our team did not scan/).check();
  await page.getByRole("button", { name: "Check the import" }).click();
  await expect(page.getByTestId("dry-summary")).toHaveText(
    "5 rows: 2 match scanned visitors (0 by e-mail only), 1 new person, 1 duplicate, 1 error.",
  );
  await expect(page.getByTestId("remember-mapping")).toBeChecked();
  await expect(page.getByTestId("row-results")).toContainText("Same badge ID as row 2.");
  await expect(page.getByTestId("row-results")).toContainText("No badge ID, name or e-mail");
  await axe(page, "import-3-check");
  await shot(page, "23-import-check");
  await page.getByRole("button", { name: "Import 3 rows" }).click();
  await expect(page.getByTestId("result-summary")).toContainText("names filled on 2 of 2 matched conversations, 1 new");
  await expect(page.getByRole("button", { name: /Undo import \(until/ })).toBeVisible();
  await axe(page, "import-4-result");
  await shot(page, "24-import-result");
  const leads = (await call(request, "GET", `/api/leads?eventId=${ws.eventId}`, { token: ws.token })).json as any[];
  expect(leads.find((l) => l.rawQr === "HM-1001").contact.lastName).toBe("Becker");

  // the next export of the same organiser: the mapping comes back
  await page.getByRole("button", { name: "Import another file" }).click();
  await page.getByLabel("Organiser's lead service").selectOption("LeadSuccess (convey)");
  await page.getByTestId("import-file").setInputFiles({
    name: "messe-export-day2.csv",
    mimeType: "text/csv",
    buffer: csv(["HM-3001;Paul;Klein;Klein AG;"]),
  });
  await page.getByRole("button", { name: "Read the file" }).click();
  await expect(page.getByText("Columns as last time for LeadSuccess (convey).")).toBeVisible();
  await expect(page.getByTestId("column-mapping").getByLabel("Badge ID", { exact: true })).toHaveValue("Kartennummer");
  expect(problems).toEqual([]);
});
// @relation(US-316-AC3, scope=range_end)

// @relation(US-112-AC3, scope=range_start)
test("the template marks the main-interest question as the topic, not the next step", async ({ page, request }) => {
  const ws = await workspace(request);
  await enter(page, ws.ownerEmail, "/console/setup?step=2");
  await page.getByRole("button", { name: /B2B qualification template/ }).click();
  await expect(question(page, 1).getByLabel("This question is the conversation's topic")).toBeChecked();
  await expect(question(page, 5).getByLabel("Question", { exact: true })).toHaveValue("Next step");
  await expect(question(page, 5).getByLabel("This question is the conversation's topic")).not.toBeChecked();
});
// @relation(US-112-AC3, scope=range_end)
