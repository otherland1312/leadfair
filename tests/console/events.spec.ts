// @relation(US-111, scope=file)
// Create an event with name, dates, venue, booth and languages, or copy
// last year's with questionnaire, badge settings and staff, from the setup wizard's event step.
import { expect, test } from "@playwright/test";
import { call, signIn, uid, watchConsole, workspace } from "./helpers.ts";

async function newEventForm(page: import("@playwright/test").Page) {
  // signed in: the shell is up before the deep link (the session is stored by then)
  await expect(page.getByRole("link", { name: "Leads", exact: true })).toBeVisible();
  await page.goto("/console/setup");
  await page.getByLabel("Event to set up").selectOption({ label: "+ New event" });
  await expect(page.getByLabel("Event name")).toHaveValue("");
}

// @relation(US-111-AC2, scope=range_start)
test("a new event is created with name, dates, venue, booth and languages", async ({ page, request }) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  await signIn(page, ws.ownerEmail);
  await newEventForm(page);
  await page.getByLabel("Event name").fill("SPS 2027");
  await page.getByLabel("First day").fill("2027-11-23");
  await page.getByLabel("Last day").fill("2027-11-25");
  await page.getByLabel("Venue").fill("Nürnberg");
  await page.getByLabel("Booth").fill("Hall 7, 210");
  await page.getByRole("checkbox", { name: "Deutsch" }).check();
  await page.getByRole("button", { name: "Create event", exact: true }).click();
  await expect(page.getByRole("heading", { name: "What should booth staff ask?" })).toBeVisible();
  const evs = (await call(request, "GET", "/api/events", { token: ws.token })).json as any[];
  const ev = evs.find((e) => e.name === "SPS 2027");
  expect(ev, JSON.stringify(evs.map((e) => e.name))).toBeTruthy();
  expect([ev.startsOn, ev.endsOn]).toEqual(["2027-11-23", "2027-11-25"]);
  const sum = (await call(request, "GET", `/api/events/${ev.id}/setup`, { token: ws.token })).json.steps[0].summary;
  expect(sum.venue).toBe("Nürnberg");
  expect(sum.booth).toBe("Hall 7, 210");
  expect([...sum.languages].sort()).toEqual(["de", "en"]);
  expect(problems).toEqual([]);
});
// @relation(US-111-AC2, scope=range_end)

// @relation(US-111-AC1, scope=range_start)
test("copying last year's event gives the new one the same questionnaire, badge settings and staff, a new id and new dates", async ({
  page,
  request,
}) => {
  const ws = await workspace(request, `Clone ${uid()}`);
  // last year's event: ID-only badges (card mode), one booth staff member scoped to it
  expect(
    (
      await call(request, "PUT", `/api/events/${ws.eventId}/badge-setup`, {
        token: ws.token,
        body: { kind: "id_only" },
      })
    ).status,
  ).toBe(200);
  const staff = `staff-${uid()}@e2e.test`;
  const m = await call(request, "POST", "/api/members", {
    token: ws.token,
    body: { email: staff, role: "booth_staff", eventScopes: [ws.eventId] },
  });
  expect(m.status, m.text).toBeLessThan(300);
  const src = (await call(request, "GET", `/api/events/${ws.eventId}`, { token: ws.token })).json;

  await signIn(page, ws.ownerEmail);
  await newEventForm(page);
  await page.getByLabel("Event name").fill("Hannover Messe 2028");
  await page.getByLabel("First day").fill("2028-04-24");
  await page.getByLabel("Last day").fill("2028-04-28");
  await page.getByLabel("Or copy a past event").selectOption({ label: "Hannover Messe 2027" });
  await expect(page.getByText("Copy questionnaire, staff, badge and follow-up settings")).toBeVisible();
  await page.getByRole("button", { name: "Create event", exact: true }).click();
  await expect(page.getByRole("heading", { name: "What should booth staff ask?" })).toBeVisible();

  const evs = (await call(request, "GET", "/api/events", { token: ws.token })).json as any[];
  const b = evs.find((e) => e.name === "Hannover Messe 2028");
  expect(b).toBeTruthy();
  expect(b.id).not.toBe(ws.eventId);
  expect([b.startsOn, b.endsOn]).toEqual(["2028-04-24", "2028-04-28"]);
  const copy = (await call(request, "GET", `/api/events/${b.id}`, { token: ws.token })).json;
  expect(copy.questionnaire.questions.map((q: any) => [q.id, q.label, q.type, q.required ?? false])).toEqual(
    src.questionnaire.questions.map((q: any) => [q.id, q.label, q.type, q.required ?? false]),
  );
  const badge = (await call(request, "GET", `/api/events/${b.id}/badge-setup`, { token: ws.token })).json.source;
  expect([badge?.kind, badge?.cameraDefault]).toEqual(["id_only", "card"]);
  const members = (await call(request, "GET", "/api/members", { token: ws.token })).json as any[];
  expect(members.find((x) => x.email === staff)?.eventScopes).toEqual(expect.arrayContaining([ws.eventId, b.id]));
});
// @relation(US-111-AC1, scope=range_end)
