// @relation(US-110, US-121, US-411, US-413, scope=file)
// Identity console E2E: e-mail-link sign-up with MFA, invites, the join QR, the
// readiness table, the device list with wipe, member removal. The server runs AUTH_MODE=dev with the memory mail
// provider; the mailed link is read through the dev-only /api/dev/last-link seam.
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { axe, call, signIn, uid, watchConsole, workspace } from "./helpers.ts";
import { fromBase32, totp } from "../../apps/api/src/auth/totp.ts";

const lastLink = async (request: APIRequestContext, email: string) => {
  const r = await call(request, "GET", `/api/dev/last-link?email=${encodeURIComponent(email)}`);
  expect(r.status, r.text).toBe(200);
  return r.json.link as string;
};
/** sign in (dev) and wait for the shell before opening the team page */
async function openTeam(page: Page, email: string) {
  await signIn(page, email);
  await expect(page.locator("nav").getByText("Team", { exact: true })).toBeVisible();
  await page.goto("/console/team");
  await expect(page.getByRole("heading", { name: "Team and roles" })).toBeVisible();
}
const device = () => `d${randomBytes(7).toString("hex")}`;

// @relation(US-110-AC1, US-412, scope=range_start)
test("a new work e-mail signs up by link, sees the EU hosting, sets up MFA and lands on the setup checklist in <= 120 s", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const t0 = Date.now();
  const email = `manager-${uid()}@friday.example`;
  await page.goto("/console/");
  await expect(page.getByTestId("eu-statement")).toHaveText("Hosted in the EU (Germany).");
  await page.getByLabel("Work e-mail").fill(email);
  await page.getByRole("button", { name: "Send sign-in link" }).click();
  await expect(page.getByText(/Check your mail/)).toContainText(email);
  await axe(page, "signin-link-sent");
  const link = await lastLink(request, email);
  expect(link).toMatch(/\/console\/#signin=lfl_/);
  await page.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  // The fragment is gone from the address bar at once; the account is named before anything happens
  await expect(page).not.toHaveURL(/signin=/);
  await expect(page.getByTestId("link-confirm")).toContainText(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Choose a workspace" })).toBeVisible();
  await expect(page.getByTestId("eu-statement")).toBeVisible();
  await page.getByLabel("Company or team name").fill(`Friday Fair ${uid()}`);
  await page.getByRole("button", { name: "Create workspace" }).click();
  // The owner cannot skip the second factor
  const step = page.getByTestId("mfa-step");
  await expect(step).toBeVisible();
  await axe(page, "mfa-enrol");
  const secret = await page.getByTestId("mfa-secret").getAttribute("data-secret");
  await expect(page.getByTestId("mfa-recovery").locator("li")).toHaveCount(8);
  await page.getByLabel("6-digit code").fill(totp(fromBase32(secret!), Date.now()));
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect(page).toHaveURL(/\/console\/setup/);
  await expect(page.locator("#page-title, h1").first()).toBeVisible();
  expect(Date.now() - t0, "first login <= 120 s").toBeLessThanOrEqual(120_000);
  expect(problems).toEqual([]);
});
// @relation(US-110-AC1, US-412, scope=range_end)

// @relation(US-121-AC2, scope=range_start)
test("the join QR of the day signs a phone in to that event; the person appears in the team list", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  await openTeam(page, ws.ownerEmail);
  await page.getByLabel("For event").selectOption(ws.eventId);
  await page.getByRole("button", { name: "Show join QR" }).click();
  const qr = page.getByTestId("join-qr");
  await expect(qr.locator("img")).toBeVisible();
  const url = (await qr.getAttribute("data-url"))!;
  expect(url).toMatch(/\/j\/lfj_/);
  // The phone: the camera opens the landing page, the app redeems the token with a name
  const landing = await request.fetch(url);
  expect(await landing.text()).toContain("leadfair://login?join=");
  const tok = url.split("/j/")[1]!;
  const dev = device();
  const j = await call(request, "POST", "/api/auth/join/redeem", {
    body: { token: tok, device: dev, name: "Lena Aushilfe" },
  });
  expect(j.status, j.text).toBe(200);
  expect(j.json.event.id).toBe(ws.eventId);
  await call(request, "POST", `/api/devices/${dev}/status`, {
    token: j.json.token,
    body: { pending: 0, appVersion: "0.2.0" },
  });
  await page.reload();
  await page.getByLabel("For event").selectOption(ws.eventId);
  const row = page.getByTestId("member-Lena Aushilfe");
  await expect(row).toContainText("via join QR");
  // a QR join waits for one-tap approval; until then the phone has no team view
  await expect(row).toContainText("Waiting for approval");
  expect((await call(request, "GET", `/api/sync/team?event=${ws.eventId}`, { token: j.json.token })).status).toBe(403);
  await row.getByRole("button", { name: "Approve Lena Aushilfe" }).click();
  await expect(row).toContainText("Yes");
  expect((await call(request, "GET", `/api/sync/team?event=${ws.eventId}`, { token: j.json.token })).status).toBe(200);
  await axe(page, "team-join-qr");
});
// @relation(US-121-AC2, scope=range_end)

// @relation(US-121-AC3, scope=range_start)
test("the team list shows per person: invited / signed in / last sync / unsent (no lead counts)", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  await openTeam(page, ws.ownerEmail);
  await page.getByLabel("For event").selectOption(ws.eventId);
  const a = `anna-${uid()}@agency.example`;
  const b = `ben-${uid()}@agency.example`;
  await page.getByLabel("E-mail addresses").fill(`${a} de\n${b}`);
  await page.getByRole("button", { name: "Send invites" }).click();
  await expect(page.getByText("2 invites sent.")).toBeVisible();
  // Anna signs in on her phone and has 2 unsent leads; Ben has not opened the mail
  const inv = (await call(request, "GET", `/api/dev/last-link?email=${encodeURIComponent(a)}`)).json.link as string;
  const dev = device();
  const s = await call(request, "POST", "/api/auth/invite/redeem", {
    body: { token: inv.split("/i/")[1]!.split("?")[0], device: dev },
  });
  expect(s.status, s.text).toBe(200);
  await call(request, "POST", `/api/devices/${dev}/status`, { token: s.json.token, body: { pending: 2 } });
  await page.reload();
  await page.getByLabel("For event").selectOption(ws.eventId);
  // web-first: after the reload the table renders asynchronously (allInnerTexts does not wait)
  const headers = page.getByTestId("readiness").locator("thead th");
  for (const [i, h] of ["invited", "signed in", "last sync", "unsent"].entries()) {
    await expect(headers.nth(i + 1)).toHaveText(new RegExp(`^${h}$`, "i"));
  }
  await expect(page.getByTestId(`member-${a}`)).toContainText("Yes");
  await expect(page.getByTestId(`member-${a}`)).toContainText("2 on the phone");
  await expect(page.getByTestId(`member-${b}`)).toContainText("Not yet");
  await expect(page.getByTestId(`member-${b}`)).toContainText("Never");
  // usability: the row actions stay inside a 1280 px window (no clipped Remove): behind the row's "…"
  await page.getByTestId(`member-${b}`).getByTestId("member-menu").click();
  const box = await page
    .getByTestId(`member-${b}`)
    .getByRole("button", { name: `Remove ${b}` })
    .boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(1280);
  expect(await page.getByTestId("readiness").innerText()).not.toMatch(/\bleads?\b/i);
  await axe(page, "team-readiness");
});
// @relation(US-121-AC3, scope=range_end)

// @relation(US-411-AC1, scope=range_start)
test("the console lists devices with person, last seen, app version and unsent; wipe states the count first", async ({
  page,
  request,
}) => {
  const ws = await workspace(request);
  const a = `lost-${uid()}@agency.example`;
  await call(request, "POST", "/api/auth/invites", {
    token: ws.token,
    body: { invitees: [{ email: a }], role: "booth_staff", eventId: ws.eventId },
  });
  const inv = (await call(request, "GET", `/api/dev/last-link?email=${encodeURIComponent(a)}`)).json.link as string;
  const dev = device();
  const s = await call(request, "POST", "/api/auth/invite/redeem", {
    body: { token: inv.split("/i/")[1]!.split("?")[0], device: dev },
  });
  await call(request, "POST", `/api/devices/${dev}/status`, {
    token: s.json.token,
    body: { pending: 4, appVersion: "0.2.0" },
  });
  // a booth device-key phone in the same workspace must not make the whole list fail (500)
  const keyDev = device();
  expect((await call(request, "GET", `/api/sync/token?device=${keyDev}`, { token: ws.deviceKey })).status).toBe(200);
  await openTeam(page, ws.ownerEmail);
  await expect(page.getByTestId(`device-${keyDev}`)).toBeVisible();
  if (process.env.FIX_SHOTS)
    await page.screenshot({ path: `${process.env.FIX_SHOTS}/b1-us411-devices.png`, fullPage: true });
  const row = page.getByTestId(`device-${dev}`);
  await expect(row).toContainText(a);
  await expect(row).toContainText("0.2.0");
  await expect(row).toContainText("4");
  await expect(row).toContainText(/ago|now/);
  await row.getByRole("button", { name: /^Wipe/ }).click();
  await expect(page.getByTestId("wipe-confirm")).toContainText("The phone holds 4 unsent leads.");
  await axe(page, "devices-wipe-confirm");
  await page.getByRole("button", { name: "Wipe phone" }).click();
  await expect(row).toContainText("Wipe requested");
  expect((await call(request, "GET", "/api/auth/session", { token: s.json.token })).json.ending).toBe("wiped");
});
// @relation(US-411-AC1, scope=range_end)

// @relation(US-413-AC2, scope=range_start)
test("'Remove' per member, with what happens to the phone stated before", async ({ page, request }) => {
  const ws = await workspace(request);
  const a = `temp-${uid()}@agency.example`;
  await call(request, "POST", "/api/auth/invites", {
    token: ws.token,
    body: { invitees: [{ email: a }], role: "booth_staff", eventId: ws.eventId },
  });
  await openTeam(page, ws.ownerEmail);
  const row = page.getByTestId(`member-${a}`);
  await row.getByTestId("member-menu").click(); // row actions behind "…"
  await row.getByRole("button", { name: `Remove ${a}` }).click();
  await expect(page.getByTestId("remove-confirm")).toContainText(
    "Their phone sends its unsent leads first, then signs out.",
  );
  await page.getByTestId("remove-confirm").getByRole("button", { name: "Remove" }).click();
  await expect(row).toHaveCount(0);
  const members = (await call(request, "GET", "/api/members", { token: ws.token })).json as { email: string }[];
  expect(members.some((m) => m.email === a)).toBe(false);
});
// @relation(US-413-AC2, scope=range_end)
