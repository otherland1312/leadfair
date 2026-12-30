// @relation(US-124, scope=file)
// console: the admin uploads the workspace logo (SVG light + PNG dark variant) and an accent colour; the
// preview shows the phone header, the visitor consent screen, the console and a mail; the sidebar then shows the
// customer logo with a small "via leadfair"; a sign-in step after the workspace is known (the no-console gate of a
// booth login) shows it too. Without a logo the leadfair lockup stays.
import { expect, test } from "@playwright/test";
import { encodePng } from "../../apps/api/src/branding/png.ts";
import { axe, call, login, shot, signIn, uid, watchConsole, workspace } from "./helpers.ts";

/** a wide SVG logo with a transparent margin the console trims (and a script the server strips) */
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 160"><script>window.__x=1</script><rect x="40" y="40" width="400" height="80" rx="12" fill="#7A0F2E"/><text x="240" y="95" font-family="Arial" font-size="40" fill="#FFFFFF" text-anchor="middle">KESSLER</text></svg>`;
const darkPng = () => {
  const w = 400,
    h = 100;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) rgba.set([250, 236, 240, 255], i * 4);
  return encodePng({ width: w, height: h, rgba });
};

// @relation(US-124-AC1, scope=range_start)
test("upload a logo (SVG + dark PNG) and an accent colour; the preview shows app header, consent screen, console and mail", async ({
  page,
  request,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request, `Kessler ${uid()}`);
  await signIn(page, ws.ownerEmail, { tenantId: ws.tenantId });
  // before: the leadfair lockup in the sidebar
  await expect(page.locator(".sidebar .brand svg.logo-lockup")).toBeVisible();
  await page.getByRole("link", { name: "Branding" }).click();
  await expect(page.getByRole("heading", { name: "Your logo" })).toBeVisible();
  await page
    .getByTestId("brand-ws-light")
    .setInputFiles({ name: "kessler.svg", mimeType: "image/svg+xml", buffer: Buffer.from(SVG) });
  await page
    .getByTestId("brand-ws-dark")
    .setInputFiles({ name: "kessler-dark.png", mimeType: "image/png", buffer: darkPng() });
  // the preview shows the chosen files before the upload
  for (const id of ["preview-app-light", "preview-app-dark", "preview-consent", "preview-console", "preview-mail"])
    await expect(page.getByTestId(id).locator("img").first()).toBeVisible();
  await page.getByTestId("brand-ws-save").click();
  await expect(page.getByText("Logo saved.")).toBeVisible();
  await expect(page.getByTestId("brand-ws-current-light")).toBeVisible();
  await expect(page.getByTestId("brand-ws-current-dark")).toBeVisible();
  // stored: sanitised and trimmed (the margin of 40 units is gone)
  const b = (await call(request, "GET", "/api/branding", { token: ws.token, tenant: ws.tenantId })).json;
  expect(b.workspace.light.type).toBe("image/svg+xml");
  expect(b.workspace.light.width / b.workspace.light.height).toBeCloseTo(5, 0);
  const svg = await (await request.get(b.workspace.light.url)).text();
  expect(svg).not.toContain("script");
  // the sidebar now shows the customer's logo (alt = company) with "via leadfair"
  const side = page.getByTestId("sidebar-customer-logo");
  await expect(side).toBeVisible();
  await expect(side).toHaveAttribute("alt", /^Kessler /);
  await expect(page.locator(".sidebar").getByTestId("via-leadfair")).toHaveText(/via leadfair/);
  // the preview of the saved logo: phone header light + dark (dark variant), consent screen, console, mail (PNG)
  await expect(page.getByTestId("preview-app-dark").locator("img")).toHaveAttribute("src", b.workspace.dark.url);
  await expect(page.getByTestId("preview-mail").locator("img")).toHaveAttribute("src", b.workspace.light.png.url);
  await expect(page.getByTestId("preview-consent")).toContainText("For you");
  // accent: a dark navy fails everywhere and says why; a light lime is applied in the light theme
  await page.getByTestId("brand-accent-input").fill("#1A2547");
  await page.getByTestId("brand-accent-save").click();
  await expect(page.getByTestId("brand-gate-light")).toContainText("Not applied");
  await expect(page.getByTestId("brand-gate-light")).toContainText(
    /Camera frame on the camera image: [\d.]+:1, needs 3:1/,
  );
  await page.getByTestId("brand-accent-input").fill("#C9EB3F");
  await page.getByTestId("brand-accent-save").click();
  await expect(page.getByTestId("brand-gate-light")).toContainText("Applied");
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--lc-color-accent")))
    .toBe("#C9EB3F");
  await axe(page, "branding");
  await shot(page, "us124-branding");
  // a refused upload explains itself (too light for the light themes)
  await page
    .getByTestId("brand-ws-light")
    .setInputFiles({ name: "white.png", mimeType: "image/png", buffer: darkPng() });
  await page.getByTestId("brand-ws-save").click();
  await expect(page.getByTestId("brand-error")).toContainText("too light for the light themes");
  expect(problems).toEqual([]);
});
// @relation(US-124-AC1, scope=range_end)

// @relation(US-124-AC3, scope=range_start)
test("the sidebar and a sign-in step after the workspace is known show the customer logo with a small 'via leadfair'", async ({
  page,
  request,
  browser,
}) => {
  const ws = await workspace(request, `Brandco ${uid()}`);
  const svgBody = {
    light: {
      contentType: "image/png",
      dataBase64: encodePng({
        width: 300,
        height: 100,
        rgba: new Uint8Array(300 * 100 * 4).map((_, i) => [20, 60, 120, 255][i % 4]!),
      }).toString("base64"),
    },
  };
  const up = await call(request, "POST", "/api/branding/logo", { token: ws.token, tenant: ws.tenantId, body: svgBody });
  expect(up.status, up.text).toBe(201);
  // a booth login: the console refuses it, on a page that already knows the workspace
  const staff = `staff-${uid()}@e2e.test`;
  const m = await call(request, "POST", "/api/members", {
    token: ws.token,
    tenant: ws.tenantId,
    body: { email: staff, role: "booth_staff", eventScopes: [ws.eventId] },
  });
  expect(m.status, m.text).toBe(201);
  await signIn(page, staff, { tenantId: ws.tenantId });
  await expect(page.getByTestId("no-console")).toBeVisible();
  await expect(page.getByTestId("no-console").getByTestId("customer-logo")).toHaveAttribute("alt", /^Brandco /);
  await expect(page.getByTestId("no-console").getByTestId("via-leadfair")).toBeVisible();
  // the owner's sidebar, in a dark theme: the light logo on a white plate (no dark variant)
  const ctx = await browser.newContext({ colorScheme: "dark" });
  const p2 = await ctx.newPage();
  await signIn(p2, ws.ownerEmail, { tenantId: ws.tenantId });
  await expect(p2.getByTestId("sidebar-customer-logo")).toBeVisible();
  await expect(p2.locator(".sidebar .cust-plate")).toBeVisible();
  await axe(p2, "sidebar-customer-logo-dark");
  await ctx.close();
  void login;
});
// @relation(US-124-AC3, scope=range_end)
