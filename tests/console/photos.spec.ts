// @relation(US-125, scope=file)
// console: the person sets their own profile photo (choose, square preview, save; the sidebar shows it;
// remove: initials again); an admin sets a member's photo only after ticking "the person agreed", removes it, and
// imports one from the connected directory for a member without a photo; the member then sees who set it.
import { expect, test } from "@playwright/test";
import { encodePng } from "../../apps/api/src/branding/png.ts";
import { memberInitials } from "../../packages/design-tokens/src/avatar.ts";
import { axe, call, shot, signIn, uid, watchConsole, workspace } from "./helpers.ts";

/** a 600x400 "photo" (the console crops the centre square) */
const photo = (rgb: [number, number, number]) => {
  const w = 600,
    h = 400;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      rgba.set([rgb[0], (rgb[1] + x / 4) % 256, (rgb[2] + y / 4) % 256, 255], (y * w + x) * 4);
  return encodePng({ width: w, height: h, rgba });
};

// @relation(US-125-AC1, US-125-AC3, scope=range_start)
test("own photo in the profile; an admin sets one with the person's agreement, removes it, imports one; the member sees who set it", async ({
  page,
  request,
  browser,
}) => {
  const problems = watchConsole(page);
  const ws = await workspace(request, `Photos ${uid()}`);
  const reviewer = `rita-${uid()}@e2e.test`;
  const r = await call(request, "POST", "/api/members", {
    token: ws.token,
    body: { email: reviewer, role: "reviewer" },
  });
  expect(r.status, r.text).toBe(201);
  const reviewerId = r.json.userId as string;

  // 1. own photo: initials first, then choose -> preview -> save; the sidebar follows
  await signIn(page, ws.ownerEmail, { tenantId: ws.tenantId });
  await expect(page.getByTestId("sidebar-avatar")).toHaveText(memberInitials(ws.ownerEmail));
  await page.getByTestId("sidebar-profile").click();
  await expect(page.getByRole("heading", { name: "Your profile" })).toBeVisible();
  await expect(page.getByTestId("photo-none")).toBeVisible();
  await expect(page.getByTestId("photo-save")).toBeDisabled();
  await page
    .getByTestId("photo-file")
    .setInputFiles({ name: "me.png", mimeType: "image/png", buffer: photo([200, 80, 40]) });
  await expect(page.getByTestId("photo-preview").locator("img")).toBeVisible();
  const box = await page.getByTestId("photo-preview").locator("img").boundingBox();
  expect(Math.round(box!.width)).toBe(Math.round(box!.height));
  await page.getByTestId("photo-save").click();
  await expect(page.getByText("Photo saved.")).toBeVisible();
  await expect(page.getByTestId("profile-avatar").locator("img")).toBeVisible();
  await expect(page.getByTestId("sidebar-avatar").locator("img")).toBeVisible();
  const mine = (await call(request, "GET", "/api/me/photo", { token: ws.token })).json.photo;
  const file = await request.get(mine.url);
  expect(file.headers()["content-type"]).toBe("image/jpeg");
  expect((await file.body()).length).toBeLessThan(64 * 1024);
  await axe(page, "profile-photo");
  await shot(page, "us125-profile-photo");
  await page.getByTestId("photo-remove").click();
  await expect(page.getByText("Photo removed")).toBeVisible();
  await expect(page.getByTestId("sidebar-avatar")).toHaveText(memberInitials(ws.ownerEmail));

  // 2. the admin on the Team page: set needs the agreement tick; then remove; then import from the directory
  await page.getByRole("link", { name: "Team", exact: true }).click();
  await expect(page.getByTestId(`member-avatar-${reviewerId}`)).toHaveText(memberInitials(reviewer));
  await page.getByTestId(`member-${reviewer}`).getByTestId("member-menu").click(); // row actions behind "…"
  await page.getByTestId(`member-photo-${reviewerId}`).click();
  const panel = page.getByTestId("member-photo-panel");
  await expect(panel).toBeVisible();
  // the panel opens under its row, in view, with the focus on the file field
  await expect(page.getByTestId("member-photo-row")).toHaveCount(1);
  await expect(panel).toBeInViewport();
  await panel
    .getByTestId("member-photo-file")
    .setInputFiles({ name: "rita.png", mimeType: "image/png", buffer: photo([40, 90, 160]) });
  await expect(panel.getByTestId("member-photo-save")).toBeDisabled();
  await panel.getByTestId("member-photo-consent").check();
  await panel.getByTestId("member-photo-save").click();
  await expect(panel.getByTestId("member-photo-msg")).toContainText("Photo saved for");
  await expect(page.getByTestId(`member-avatar-${reviewerId}`).locator("img")).toBeVisible();
  await axe(page, "team-member-photo");
  await shot(page, "us125-team-member-photo");

  // 3. the member sees who set it (and could replace or remove it)
  const ctx = await browser.newContext();
  const rp = await ctx.newPage();
  await signIn(rp, reviewer);
  await rp.getByTestId("sidebar-profile").click();
  await expect(rp.getByTestId("photo-set-by")).toContainText(`Set by ${ws.ownerEmail} with your agreement`);
  await expect(rp.getByTestId("photo-remove")).toBeVisible();
  await ctx.close();

  // remove, then import for the member without a photo (Demo directory, the fake source)
  await panel.getByTestId("member-photo-remove").click();
  await expect(panel.getByTestId("member-photo-msg")).toContainText("removed");
  await expect(page.getByTestId(`member-avatar-${reviewerId}`)).toHaveText(memberInitials(reviewer));
  const imp = panel.getByTestId("member-photo-import-fake-directory");
  await expect(imp).toHaveText("Import photo from Demo directory");
  await expect(imp).toBeDisabled();
  await panel.getByTestId("member-photo-consent").check();
  await imp.click();
  await expect(panel.getByTestId("member-photo-msg")).toContainText("Photo imported for");
  await expect(page.getByTestId(`member-avatar-${reviewerId}`).locator("img")).toBeVisible();
  expect(problems).toEqual([]);
});
// @relation(US-125-AC1, US-125-AC3, scope=range_end)
