// @relation(US-219-AC6, scope=file)
// e2e-web: in the event settings the event manager switches the rating on or off and picks the
// scale: Hot / Warm / Cold (default), A / B / C, or custom levels (2-5, DE / EN labels, order, CRM value per level).
// The levels read as sentences and a preview shows the phone; the grid's chips and badges follow the scale.
import { expect, test } from "@playwright/test";
import { axe, call, lead, putLead, shot, signIn, watchConsole, workspace } from "./helpers.ts";
import { owner } from "./mail-helpers.ts";

// @relation(US-219-AC6, scope=range_start)
test("the event manager sets the rating per event: default Hot / Warm / Cold, custom levels with CRM values, off", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("link", { name: "Leads", exact: true })).toBeVisible();
  await page.goto("/console/events");
  const card = page.getByTestId("rating-settings");
  await expect(card).toBeVisible();
  // default: on, Hot / Warm / Cold, as sentences and on the phone preview
  await expect(page.getByLabel("Rate conversations on the phone")).toBeChecked();
  await expect(page.getByTestId("rating-scale")).toHaveValue("hot_warm_cold");
  await expect(page.getByTestId("rating-sentences")).toContainText(
    "“Hot” (Heiß) is the best level: these conversations come first; the CRM gets “Hot”.",
  );
  await expect(page.getByTestId("rating-preview")).toContainText("Hot");
  await expect(page.getByTestId("rating-preview")).toContainText("Cold");
  // custom: start from the preset's levels, rename, reorder, add one, set CRM values
  await page.getByTestId("rating-scale").selectOption("custom");
  await expect(page.getByTestId("rating-levels").locator("li")).toHaveCount(3);
  await page.getByTestId("rating-level-0-en").fill("Call now");
  await page.getByTestId("rating-level-0-de").fill("Sofort anrufen");
  await page.getByTestId("rating-add").click();
  await expect(page.getByRole("button", { name: "Save rating" })).toHaveAttribute("aria-disabled", "true");
  await page.getByTestId("rating-level-3-de").fill("Nur Info");
  await page.getByTestId("rating-level-3-en").fill("Info only");
  await page.getByTestId("rating-level-3-crm").fill("Cold");
  await page.getByRole("button", { name: "Move level 3 down" }).click(); // "Cold" below "Info only"
  await expect(page.getByTestId("rating-sentences")).toContainText(
    "“Cold” (Kalt) is the lowest level; the CRM gets “Cold”.",
  );
  await expect(page.getByTestId("rating-preview")).toContainText("Call now");
  await axe(page, "d29-rating-settings");
  await shot(page, "d29-01-rating-custom");
  await page.getByRole("button", { name: "Save rating" }).click();
  await expect(page.getByText("Saved")).toBeVisible();
  const saved = (await call(request, "GET", `/api/events/${ws.eventId}`, { token: ws.token })).json.rating;
  expect(saved.scale).toBe("custom");
  expect(saved.levels.map((l: any) => [l.key, l.label_en, l.crm_value])).toEqual([
    ["hot", "Call now", "Hot"],
    ["warm", "Warm", "Warm"],
    ["level_4", "Info only", "Cold"],
    ["cold", "Cold", "Cold"],
  ]);
  // the grid's chips and badges use the scale (a stored A = the first level)
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Ria", lastName: "Rated", email: "ria@rated.test", company: "Rated AG" },
    }),
  );
  await owner(ws.tenantId, (c) => c.query("update lead set rating = 'A' where id = $1", [l.id]));
  await page.goto(`/console/leads?event=${ws.eventId}`);
  await expect(page.getByRole("button", { name: "Call now", exact: true })).toBeVisible();
  await expect(page.getByTestId("grid-row").first().getByLabel("Rating Call now")).toBeVisible();
  // off: the phone shows nothing; sentence and preview say so
  await page.goto("/console/events");
  await page.getByLabel("Rate conversations on the phone").uncheck();
  await expect(page.getByTestId("rating-scale")).toHaveCount(0);
  await expect(page.getByTestId("rating-sentences")).toContainText("The phone shows no rating.");
  await expect(page.getByTestId("rating-preview")).toContainText(
    "No rating control on the conversation screen, no badge in the list.",
  );
  await shot(page, "d29-02-rating-off");
  await page.getByRole("button", { name: "Save rating" }).click();
  await expect(page.getByText("Saved")).toBeVisible();
  expect((await call(request, "GET", `/api/events/${ws.eventId}`, { token: ws.token })).json.rating.enabled).toBe(
    false,
  );
  expect(problems).toEqual([]);
});
// @relation(US-219-AC6, scope=range_end)
