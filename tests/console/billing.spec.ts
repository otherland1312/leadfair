// @relation(TST-043, REQ-F-091, scope=file)
// Console part: the event pass is bought through Stripe Checkout (stripe-mock in
// test mode); the signed webhook activates it and the billing page shows it. Prices come from the catalogue.
import { expect, test } from "@playwright/test";
import { signWebhook } from "../../apps/api/src/billing/stripe.ts";
import { WEBHOOK_SECRET, BASE } from "./env.ts";
import { axe, call, shot, signIn, watchConsole, workspace } from "./helpers.ts";

// @relation(TST-043, REQ-F-091, scope=range_start)
test("billing page: buy an event pass, webhook activates it", async ({ page, request }) => {
  const problems = watchConsole(page);
  const ws = await workspace(request);
  await signIn(page, ws.ownerEmail);
  await page.getByRole("link", { name: "Billing", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Billing", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Event pass S" })).toBeVisible();
  await expect(page.getByText(/Trial: 10 more leads/)).toBeVisible();
  await axe(page, "billing");
  await shot(page, "10-billing");

  const stripeUp = (await call(request, "GET", "/api/billing", { token: ws.token })).json.stripe.configured;
  test.skip(!stripeUp, "billing not configured");
  // Checkout: stripe-mock answers with a checkout.stripe.com URL; the browser does not leave the test
  await page.route(/https:\/\/checkout\.stripe\.com\/.*/, (r) =>
    r.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<title>Stripe Checkout (test)</title><h1>Stripe Checkout (test)</h1>",
    }),
  );
  await page.getByRole("button", { name: /^Buy pass – Buy Event pass S for Hannover Messe 2027/ }).click();
  await expect(page).toHaveURL(/checkout\.stripe\.com/);
  const lic = (await call(request, "GET", "/api/billing", { token: ws.token })).json.licences[0];
  expect(lic.status).toBe("pending");
  const event = {
    id: `evt_e2e_${Date.now()}`,
    type: "checkout.session.completed",
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: lic.checkoutSessionId,
        object: "checkout.session",
        amount_total: lic.amountCents,
        currency: lic.currency,
        payment_status: "paid",
        payment_intent: "pi_e2e",
        metadata: { tenant_id: ws.tenantId, licence_id: lic.id },
      },
    },
  };
  const raw = JSON.stringify(event);
  const r = await request.fetch(`${BASE}/api/billing/webhook`, {
    method: "POST",
    headers: { "stripe-signature": signWebhook(raw, WEBHOOK_SECRET), "content-type": "application/json" },
    data: raw,
  });
  expect(await r.json()).toMatchObject({ outcome: "activated" });
  await page.goto("/console/billing?checkout=success");
  await expect(page.getByText("Payment received. The pass is active within a minute.")).toBeVisible();
  await expect(page.getByText(/Pass active until/)).toBeVisible();
  await expect(page.getByText("Active", { exact: true })).toBeVisible();
  await axe(page, "billing-active");
  await shot(page, "11-billing-active");
  expect(problems).toEqual([]);
});
// @relation(TST-043, REQ-F-091, scope=range_end)
