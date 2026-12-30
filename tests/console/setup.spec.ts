// @relation(REQ-NF-020, REQ-F-006, scope=file)
// proxy: self-serve setup from zero through the console. A new identity signs
// in, creates its workspace and completes all 7 checklist steps (CRM skipped, CSV fallback).
// Elapsed wall time and the number of user actions are written to test-results/self-serve-setup.json.
// The real check (5 first-time admins, moderated) is a test case of its own and stays manual.
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ROOT } from "./env.ts";
import { axe, shot, uid, watchConsole } from "./helpers.ts";

// @relation(REQ-NF-020, REQ-F-006, US-116, scope=range_start)
test("self-serve setup from zero: 7 steps in the console", async ({ page }) => {
  const problems = watchConsole(page);
  let actions = 0;
  const steps: { step: string; ms: number; actions: number }[] = [];
  const t0 = Date.now();
  let last = t0;
  let lastActions = 0;
  const mark = (step: string) => {
    steps.push({ step, ms: Date.now() - last, actions: actions - lastActions });
    last = Date.now();
    lastActions = actions;
  };
  const click = async (l: ReturnType<typeof page.getByRole>) => (actions++, l.click());
  const fill = async (l: ReturnType<typeof page.getByLabel>, v: string) => (actions++, l.fill(v));

  const email = `admin-${uid()}@newco.test`;
  await page.goto("/console/");
  await axe(page, "sign-in");
  await shot(page, "01-sign-in");
  await fill(page.getByLabel("Work e-mail"), email);
  await click(page.getByRole("button", { name: "Sign in", exact: true }));
  await expect(page.getByRole("heading", { name: "Choose a workspace" })).toBeVisible();
  await fill(page.getByLabel("Company or team name"), "Kessler Antriebe GmbH");
  await click(page.getByRole("button", { name: "Create workspace", exact: true }));
  mark("sign-up + workspace");

  // step 1: event
  await expect(page.getByRole("heading", { name: "Set up your first event" })).toBeVisible();
  await axe(page, "wizard-1-event");
  await fill(page.getByLabel("Event name"), "Hannover Messe 2027");
  await fill(page.getByLabel("First day"), "2027-04-12");
  await fill(page.getByLabel("Last day"), "2027-04-16");
  await fill(page.getByLabel("Venue"), "Hannover");
  await fill(page.getByLabel("Booth"), "Hall 9, D12");
  await shot(page, "02-wizard-event");
  await click(page.getByRole("button", { name: "Create event", exact: true }));
  mark("1 event");

  // step 2: questionnaire from the template
  await expect(page.getByRole("heading", { name: "What should booth staff ask?" })).toBeVisible();
  await click(page.getByRole("button", { name: /B2B qualification template/ }));
  await expect(page.getByLabel("Question", { exact: true }).first()).toHaveValue(/interested/);
  await axe(page, "wizard-2-questionnaire");
  await shot(page, "03-wizard-questionnaire");
  await click(page.getByRole("button", { name: "Save questionnaire", exact: true }));
  mark("2 questionnaire");

  // step 3: what a badge scan gives us; this company photographs cards
  await expect(page.getByRole("heading", { name: "What does a badge scan give us here?" })).toBeVisible();
  await click(page.getByRole("button", { name: "No badge scanning at this event", exact: true }));
  await expect(page.getByTestId("badge-chosen")).toContainText("The phones open the camera in card mode.");
  await click(page.getByRole("button", { name: "Next", exact: true }));
  mark("3 badges");

  // step 3: CRM skipped (CSV fallback)
  await expect(page.getByRole("heading", { name: "Connect your CRM" })).toBeVisible();
  await axe(page, "wizard-3-crm");
  await shot(page, "04-wizard-crm");
  await click(page.getByRole("button", { name: "Skip, use CSV for now", exact: true }));
  mark("3 crm skipped");

  // step 4: mapping (skipped with the CRM)
  await expect(page.getByRole("heading", { name: "Where do answers go in your CRM?" })).toBeVisible();
  await click(page.getByRole("button", { name: "Next", exact: true }));
  mark("4 mapping");

  // step 5: invite staff
  await expect(page.getByRole("heading", { name: "Invite your booth team" })).toBeVisible();
  await fill(
    page.getByLabel("E-mail addresses (one per line)"),
    `jonas-${uid()}@kessler.test\nmia-${uid()}@kessler.test`,
  );
  await axe(page, "wizard-5-staff");
  await click(page.getByRole("button", { name: "Invite", exact: true }));
  mark("5 staff");

  // step 6: test lead
  await expect(page.getByRole("heading", { name: "Send a test lead" })).toBeVisible();
  await click(page.getByRole("button", { name: "Send a test lead", exact: true }));
  await expect(page.getByText("You're ready for Hannover Messe 2027.")).toBeVisible({ timeout: 20_000 });
  mark("6 test lead");
  const elapsedMs = Date.now() - t0;
  await expect(page.getByText("All 7 steps done")).toBeVisible();
  await axe(page, "wizard-6-done");
  await shot(page, "05-wizard-done");
  for (const n of [1, 2, 3, 4, 5, 6, 7])
    await expect(
      page
        .locator(".steps li")
        .nth(n - 1)
        .locator(".step-num svg"),
    ).toBeVisible();

  const evidence = {
    test: "tests/console/setup.spec.ts",
    // the evidence record names the requirements it measures
    // @relation(skip, scope=range_start)
    requirement: "REQ-NF-020 (proxy; the moderated 5-admin study TST-061 is still manual), REQ-F-006",
    // @relation(skip, scope=range_end)
    date: new Date().toISOString(),
    path: "sign-in -> create workspace -> event -> questionnaire (template) -> badges (none) -> CRM skipped (CSV) -> mapping (skipped) -> invite 2 staff -> test lead",
    userActions: actions,
    elapsedMsAutomated: elapsedMs,
    steps,
    note: "Automated wall time measures the product's latency along the path, not human reading/typing time. With the flow d targets (3+10+3+4+6+2+1 = 29 min) the human estimate stays below the 60 min that the requirement allows.",
  };
  mkdirSync(join(ROOT, "test-results"), { recursive: true });
  writeFileSync(join(ROOT, "test-results/self-serve-setup.json"), JSON.stringify(evidence, null, 2) + "\n");
  console.log("self-serve setup:", JSON.stringify({ userActions: actions, elapsedMs }));
  expect(problems).toEqual([]);
});
// @relation(REQ-NF-020, REQ-F-006, US-116, scope=range_end)
