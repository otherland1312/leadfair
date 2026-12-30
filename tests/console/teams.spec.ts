// @relation(US-261-AC1, US-261-AC9, US-248-AC4, scope=file)
// Console E2E: Teams channel setup with the guide and a test card, the channel list with
// state, reason and fix, last post and card types, and Teams addresses on the team page and the profile
// . The flow is the mock Workflows server (tests/teams/mock-workflows.ts) on loopback; no Microsoft call.
import { expect, test } from "@playwright/test";
import { axe, call, signIn, uid, workspace, login } from "./helpers.ts";
import { MockWorkflows } from "../teams/mock-workflows.ts";

let wf: MockWorkflows;
test.beforeAll(async () => {
  wf = await new MockWorkflows().start();
});
test.afterAll(async () => {
  await wf?.stop();
});

// @relation(US-261-AC1, US-261-AC9, scope=range_start)
test("the event manager sets up a Teams channel with the guide, sends a test card, and the list shows state, reason and fix, last post and card types", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const em = `em-${uid()}@e2e.test`;
  expect(
    (
      await call(request, "POST", "/api/members", {
        token: ws.token,
        body: { email: em, role: "event_manager", eventScopes: [ws.eventId] },
      })
    ).status,
  ).toBe(201);
  await signIn(page, em);
  await page.getByRole("navigation").getByRole("link", { name: "Microsoft Teams" }).click();
  await expect(page.getByRole("heading", { name: "Teams channels" })).toBeVisible();
  // the guide: Workflows template steps and the team / service account warning
  const guide = page.getByTestId("teams-guide");
  await expect(guide).toContainText("Post to a channel when a webhook request is received");
  await expect(page.getByTestId("teams-guide-account")).toContainText("team or service account");
  await expect(page.getByTestId("teams-guide-account")).toContainText("not with your personal account");
  // how to do that (sign in as the service account) and the co-owner alternative
  await expect(page.getByTestId("teams-guide-step0")).toContainText(
    "Sign in to Teams (or make.powerautomate.com) as the team or service account",
  );
  await expect(page.getByTestId("teams-guide-coowner")).toContainText("add a co-owner");
  await expect(page.getByText("No Teams channel yet")).toBeVisible();
  // an event manager can only add a channel for their event (no workspace option)
  const scope = page.getByTestId("teams-scope");
  await expect(scope.locator("option")).toHaveCount(1);
  await expect(scope).toHaveValue(ws.eventId);
  // a wrong URL: the reason in words, under the field
  await page.getByTestId("teams-name").fill("Vertrieb Messe");
  await page.getByTestId("teams-url").fill("https://kessler.webhook.office.com/webhookb2/abc");
  await page.getByTestId("teams-save").click();
  await expect(page.getByText("old Office 365 connector URL")).toBeVisible();
  // the real flow URL; choose the cards (no evening summary), save and send a test card
  const f = wf.flow();
  await page.getByTestId("teams-url").fill(f.url);
  await page.getByTestId("teams-add-type-digest").uncheck();
  await page.getByTestId("teams-owner").fill("vertrieb-messe@kessler.example");
  await axe(page, "teams-setup");
  await page.getByTestId("teams-save").click();
  await expect(page.getByTestId("teams-test-result-Vertrieb Messe")).toContainText(
    'Test card accepted by the flow of "Vertrieb Messe"',
  );
  await expect.poll(() => wf.cards(f.id).length).toBe(1);
  expect(JSON.stringify(wf.cards(f.id)[0]!.body)).toContain("leadfair is connected to this channel");
  // the list: working, URL tail only, last card, card types
  const row = page.getByTestId("teams-channel-Vertrieb Messe");
  await expect(row).toHaveAttribute("data-status", "working");
  // "Delivered to Microsoft" until the admin confirms the card in Teams
  await expect(row).toContainText("Delivered to Microsoft");
  await expect(row).toContainText("Flow owner: vertrieb-messe@kessler.example");
  await expect(page.getByTestId("teams-verify-Vertrieb Messe")).toContainText(
    "Do you see the test card in the Teams channel?",
  );
  await page.getByTestId("teams-verify-no-Vertrieb Messe").click();
  await expect(page.getByTestId("teams-verify-Vertrieb Messe")).toContainText("private channels are not supported");
  await page.getByTestId("teams-verify-yes-Vertrieb Messe").click();
  await expect(row).toHaveAttribute("data-confirmed", "yes");
  await expect(row).toContainText("Confirmed visible");
  // with a channel in place the guide and the add form fold away
  await expect(page.getByTestId("teams-guide")).toHaveCount(0);
  await expect(page.getByTestId("teams-add-another")).toBeVisible();
  await expect(row).toContainText(`URL …${f.url.slice(-6)}`);
  await expect(row).toContainText("Accepted by the flow");
  await expect(row).toContainText("Cards: Top leads, Need help, Hand-overs, Key-account arrivals");
  await expect(page.locator("body")).not.toContainText(f.sig);
  // the flow was deleted in Teams: the test card says why; the channel is paused with the fix, banner with a count
  wf.setFallback(f.id, { status: 404 });
  await page.getByTestId("teams-test-Vertrieb Messe").click();
  await expect(page.getByTestId("teams-test-result-Vertrieb Messe")).toContainText("did not arrive");
  await expect(row).toHaveAttribute("data-status", "broken");
  await expect(page.getByTestId("teams-why-Vertrieb Messe")).toContainText("The flow no longer exists");
  await expect(page.getByTestId("teams-why-Vertrieb Messe")).toContainText("Fix: create the flow again");
  // a deleted flow needs a new URL: that is the primary action
  await expect(page.getByTestId("teams-rotate-primary-Vertrieb Messe")).toBeVisible();
  await expect(row).toHaveAttribute("data-confirmed", "no");
  await expect(page.getByTestId("teams-broken-banner")).toContainText("1 Teams channel is paused");
  await axe(page, "teams-broken");
  // the start page says so in one line and the nav item carries the count
  await page.goto("/console/setup");
  await expect(page.getByTestId("teams-paused-notice")).toContainText("1 Teams channel is paused");
  await expect(
    page
      .getByRole("navigation")
      .getByRole("link", { name: /Microsoft Teams/ })
      .locator(".nav-count"),
  ).toHaveText("1");
  await axe(page, "teams-paused-start");
  await page.getByTestId("teams-paused-notice").getByRole("link", { name: "Fix in Microsoft Teams settings" }).click();
  await expect(row).toHaveAttribute("data-status", "broken");
  // fixed with a new flow: replace the URL; the test card sets it working again
  const g = wf.flow();
  await page.getByTestId("teams-rotate-Vertrieb Messe").click();
  await page.getByTestId("teams-rotate-url").fill(g.url);
  await page.getByTestId("teams-rotate-save").click();
  await expect(row).toHaveAttribute("data-status", "working");
  await expect(page.getByTestId("teams-broken-banner")).toHaveCount(0);
  await expect(row).toContainText(`URL …${g.url.slice(-6)}`);
  await expect.poll(() => wf.cards(g.id).length).toBe(1);
  // change the cards
  await page.getByTestId("teams-edit-Vertrieb Messe").click();
  await page.getByTestId("teams-edit-type-help").uncheck();
  await page.getByTestId("teams-edit-save").click();
  await expect(row).toContainText("Cards: Top leads, Hand-overs, Key-account arrivals");
  // remove
  await page.getByTestId("teams-delete-Vertrieb Messe").click();
  await page.getByTestId("teams-delete-confirm").getByRole("button", { name: "Remove channel" }).click();
  await expect(page.getByText("No Teams channel yet")).toBeVisible();
});
// @relation(US-261-AC1, US-261-AC9, scope=range_end)

// @relation(US-248-AC4, scope=range_start)
test("each member's Teams address: the sign-in e-mail by default; an admin corrects it on the team page, the member sets their own on the profile; validated; audited", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const anna = `anna-${uid()}@e2e.test`;
  const a = await call(request, "POST", "/api/members", {
    token: ws.token,
    body: { email: anna, role: "booth_staff", eventScopes: [ws.eventId] },
  });
  expect(a.status).toBe(201);
  await signIn(page, ws.ownerEmail);
  await expect(page.locator("nav").getByText("Team", { exact: true })).toBeVisible();
  await page.goto("/console/team");
  await expect(page.getByRole("heading", { name: "Team and roles" })).toBeVisible();
  const cell = page.getByTestId(`member-teams-${a.json.userId}`);
  await expect(cell).toContainText(anna);
  await expect(cell).toContainText("sign-in e-mail");
  await page.getByTestId(`member-${anna}`).getByTestId("member-menu").click(); // row actions behind "…"
  await page.getByTestId(`member-teams-edit-${a.json.userId}`).click();
  // the form opens right under the row, in view, focus on the mode
  const panel = page.getByTestId("member-teams-panel");
  await expect(panel).toBeInViewport();
  await expect(panel.getByTestId("teams-address-mode")).toBeFocused();
  await panel.getByTestId("teams-address-mode").selectOption("custom");
  await panel.getByTestId("teams-address-input").fill("not-an-address");
  await panel.getByTestId("teams-address-save").click();
  // the app's own sentence, not the browser's tooltip
  await expect(panel).toContainText("Enter the address used in Teams");
  await panel.getByTestId("teams-address-input").fill("anna.berger@kessler.onmicrosoft.com");
  await axe(page, "team-teams-address");
  await panel.getByTestId("teams-address-save").click();
  await expect(cell).toContainText("anna.berger@kessler.onmicrosoft.com");
  await expect(cell).not.toContainText("sign-in e-mail");
  // a member sets their own on the profile (here the owner): no Teams address
  await page.goto("/console/profile");
  const current = page.getByTestId("teams-address-current");
  await expect(current).toContainText(ws.ownerEmail);
  await page.getByTestId("teams-address-mode").selectOption("off");
  await page.getByTestId("teams-address-save").click();
  await expect(current).toContainText("no Teams address");
  await axe(page, "profile-teams-address");
  // the API refuses a malformed address, and an own address outside the workspace's sign-in domains;
  // every change is audited
  const annaTok = await login(request, anna);
  expect(
    (await call(request, "PUT", "/api/teams/address/me", { token: annaTok, body: { teamsAddress: "anna at kessler" } }))
      .status,
  ).toBe(400);
  expect(
    (
      await call(request, "PUT", "/api/teams/address/me", {
        token: annaTok,
        body: { teamsAddress: "ceo@kessler.example" },
      })
    ).status,
  ).toBe(403);
  const audit = await call(request, "GET", "/api/audit?entity=membership", { token: ws.token });
  const sets = audit.json.filter((x: any) => x.action === "member.teams_address_set");
  expect(sets.map((x: any) => x.entityId ?? x.entity_id).sort()).toEqual(
    [a.json.userId, (await call(request, "GET", "/api/teams/address/me", { token: ws.token })).json.userId].sort(),
  );
});
// @relation(US-248-AC4, scope=range_end)
