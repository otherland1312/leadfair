// @relation(US-417, scope=file)
// Console E2E: the event manager hands every open conversation of a departing agency member to a
// colleague from the team page: preview count per event, confirm, one step; the owners change, the colleague's
// phones get the hand-over through the team view (handed_at / handed_by), audited.
import { expect, test } from "@playwright/test";
import { axe, call, lead, putLead, signIn, uid, workspace } from "./helpers.ts";

// @relation(US-417-AC2, scope=range_start)
test("'Hand over all conversations to…' moves every open conversation of the member in one step with a preview count", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const agency = `agency-${uid()}@agency.example`;
  const ben = `ben-${uid()}@kessler.example`;
  const a = await call(request, "POST", "/api/members", {
    token: ws.token,
    body: { email: agency, role: "booth_staff", eventScopes: [ws.eventId] },
  });
  const b = await call(request, "POST", "/api/members", {
    token: ws.token,
    body: { email: ben, role: "booth_staff", eventScopes: [ws.eventId] },
  });
  expect(a.status, a.text).toBe(201);
  expect(b.status, b.text).toBe(201);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const l = await putLead(
      request,
      ws.deviceKey,
      lead(ws.eventId, {
        contact: { firstName: "Visitor", lastName: `No${i}`, email: `v${i}.${uid()}@visit.test`, company: "Visit AG" },
      }),
    );
    expect(
      (
        await call(request, "POST", `/api/leads/${l.id}/owner`, {
          token: ws.token,
          body: { ownerUserId: a.json.userId },
        })
      ).status,
    ).toBe(200);
    ids.push(l.id);
  }
  await signIn(page, ws.ownerEmail);
  await expect(page.locator("nav").getByText("Team", { exact: true })).toBeVisible();
  await page.goto("/console/team");
  await expect(page.getByRole("heading", { name: "Team and roles" })).toBeVisible();
  await page.getByLabel("For event").selectOption(ws.eventId);
  await page.getByTestId(`member-${agency}`).getByTestId("member-menu").click(); // row actions behind "…"
  await page.getByTestId(`handover-open-${agency}`).click();
  const panel = page.getByTestId("handover-panel");
  await expect(panel.getByTestId("handover-preview")).toContainText("3 conversations");
  // the panel comes into view with the focus on "To" (it opens below a long team table)
  await expect(panel).toBeInViewport();
  await expect(panel.getByLabel("To")).toBeFocused();
  await expect(panel.getByTestId("handover-confirm")).toBeDisabled();
  await panel.getByLabel("To").selectOption(b.json.userId);
  await expect(panel).toContainText("3 open conversations get the new owner in one step");
  await axe(page, "team-handover");
  await panel.getByTestId("handover-confirm").click();
  await expect(page.getByText(/3 conversations handed over to/)).toBeVisible();
  const team = await call(request, "GET", `/api/sync/team?event=${ws.eventId}`, { token: ws.token });
  const rows = team.json.conversations.filter((c: any) => ids.includes(c.id));
  expect(rows.map((r: any) => r.owner_user_id)).toEqual([b.json.userId, b.json.userId, b.json.userId]);
  expect(new Set(rows.map((r: any) => r.handed_at)).size).toBe(1);
});
// @relation(US-417-AC2, scope=range_end)
