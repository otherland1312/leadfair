// @relation(US-346-AC3, scope=file)
// In the event settings the event manager lists the materials a follow-up mail without
// double opt-in may name ("Preisliste", "Datenblatt DR-40"); a name with an amount, % or offer word is refused with the
// reason. The draft then names a requested listed material; the same material with "10 % Rabatt" stays struck.
import { expect, test } from "@playwright/test";
import { axe, call, lead, putLead, shot, signIn, watchConsole, workspace } from "./helpers.ts";
import { owner } from "./mail-helpers.ts";

// @relation(US-346-AC3, scope=range_start)
test("the event manager lists follow-up materials; refused names say why; the draft names a requested listed material, never its discount", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  await signIn(page, ws.ownerEmail);
  await expect(page.getByRole("link", { name: "Leads", exact: true })).toBeVisible();
  await page.goto("/console/events");
  const card = page.getByTestId("materials-settings");
  await expect(card).toBeVisible();
  await card
    .getByLabel("Material names (one per line)")
    .fill("Preisliste\nDatenblatt DR-40\nPreisliste mit 10 % Rabatt\nGratismuster");
  await card.getByRole("button", { name: "Save materials" }).click();
  await expect(card).toContainText(
    "“Preisliste mit 10 % Rabatt”: holds an amount, number, % or an offer, sample, invitation or newsletter word.",
  );
  await expect(card).toContainText(
    "“Gratismuster”: holds an amount, number, % or an offer, sample, invitation or newsletter word.",
  );
  expect((await call(request, "GET", `/api/events/${ws.eventId}`, { token: ws.token })).json.materials).toEqual([]);
  await axe(page, "d38-materials-refused");
  await shot(page, "d38-01-materials-refused");
  await card.getByLabel("Material names (one per line)").fill("Preisliste\nDatenblatt DR-40");
  await card.getByRole("button", { name: "Save materials" }).click();
  await expect(page.getByText("Saved")).toBeVisible();
  expect((await call(request, "GET", `/api/events/${ws.eventId}`, { token: ws.token })).json.materials).toEqual([
    "Preisliste",
    "Datenblatt DR-40",
  ]);
  // the draft: the requested listed material is named; the discount line stays struck
  const l = await putLead(
    request,
    ws.deviceKey,
    lead(ws.eventId, {
      contact: { firstName: "Vera", lastName: "Visitor", email: "vera@visit.test", company: "Visit AG" },
      locale: "de-DE",
    }),
  );
  // team notes (staff-recorded requests; the legacy capture note is owner-only and never reaches the draft)
  let n = 0;
  for (const body of ["Fragt nach der Preisliste für den DR-40.", "Möchte die Preisliste mit 10 % Rabatt."])
    await owner(ws.tenantId, (c) =>
      c.query(
        `insert into note_entry (tenant_id, id, lead_id, author_principal, author_user_id, author_label, body, created_at, hlc, field_hlc, version, visibility)
         values ($1, gen_random_uuid(), $2, 'apikey:e2e', null, 'booth', $3, now(), $4, '{}', 1, 'team')`,
        [ws.tenantId, l.id, body, `${String(Date.now() + n++).padStart(15, "0")}.000000.server`],
      ),
    );
  await page.goto(`/console/leads/${l.id}`);
  const panel = page.getByTestId("draft-panel");
  await panel.getByTestId("draft-create").click();
  await expect(panel.getByTestId("draft-result")).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByTestId("draft-review")).toContainText("Preisliste für den DR-40");
  await expect(
    panel.getByTestId("draft-review").getByTestId("draft-flag").filter({ hasText: "Preisliste mit 10 % Rabatt" }),
  ).toHaveCount(1);
  await shot(page, "d38-02-draft-material");
  expect(problems).toEqual([]);
});
// @relation(US-346-AC3, scope=range_end)
