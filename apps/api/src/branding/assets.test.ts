// The logo on server pages and in e-mails (docs/design/brand.md): static asset route, absolute mail URL from
// config with alt text, inline SVG on pages, no tracking (one URL for every recipient, no query string).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { brandAssetBase, mailLogoImg, registerBrandAssets } from "./assets.ts";
import type { App } from "../http/index.ts";
import { inviteMail, landingPage, linkMail } from "../auth/texts.ts";
import { doiMail, noticeMail } from "../mail/texts.ts";
import { publicPage } from "../mail/tokens.ts";

test("brand: /brand/ serves the generated logo files (PNG for mail, SVG) and nothing else", async () => {
  const app: App = new Hono();
  registerBrandAssets(app);
  const png = await app.request("/brand/leadfair-mail.png");
  assert.equal(png.status, 200);
  assert.equal(png.headers.get("content-type"), "image/png");
  assert.match(png.headers.get("cache-control") ?? "", /public/);
  const bytes = Buffer.from(await png.arrayBuffer());
  assert.equal(bytes.subarray(1, 4).toString("latin1"), "PNG");
  const svg = await app.request("/brand/leadfair-lockup.svg");
  assert.equal(svg.headers.get("content-type"), "image/svg+xml");
  assert.match(svg.headers.get("content-security-policy") ?? "", /sandbox/);
  for (const bad of [
    "/brand/..%2F..%2Fpackage.json",
    "/brand/fonts",
    "/brand/png",
    "/brand/constructor",
    "/brand/toString",
  ])
    assert.equal((await app.request(bad)).status, 404, bad);
});

test("brand: the mail logo URL comes from config (BRAND_ASSET_URL, else the console origin) and is the same for everyone", () => {
  assert.equal(brandAssetBase({ BRAND_ASSET_URL: "https://cdn.example/brand/" }), "https://cdn.example/brand");
  assert.equal(
    brandAssetBase({ CONSOLE_PUBLIC_URL: "https://app.leadfair.example/console" }),
    "https://app.leadfair.example/brand",
  );
  assert.equal(brandAssetBase({ PORT: "8897" }), "http://localhost:8897/brand");
  const img = mailLogoImg({ base: "https://app.leadfair.example/brand" });
  assert.match(
    img,
    /^<img src="https:\/\/app\.leadfair\.example\/brand\/leadfair-mail\.png" width="131" height="40" alt="LeadFair"/,
  );
  assert.doesNotMatch(img, /\?/);
});

test("brand: sign-in link and invite mails open with the logo (absolute URL, alt LeadFair); the text part has no image", () => {
  const link = linkMail("https://app.example/l/tok", 15, "en");
  const invite = inviteMail(
    {
      inviter: "Ann",
      workspace: "Acme",
      event: null,
      link: "https://app.example/i/tok",
      playStore: "https://play",
      appStore: "https://apps",
      validUntil: "1 Dec",
    },
    "de",
  );
  for (const m of [link, invite]) {
    assert.match(
      m.html,
      /<body[^>]*><div[^>]*><img src="https?:\/\/[^"]+\/brand\/leadfair-mail\.png"[^>]* alt="LeadFair"/,
    );
    assert.doesNotMatch(m.text, /leadfair-mail|<img/);
  }
});

test("brand: visitor mails (DOI, notice) carry the logo small at the end only: the company is the sender", () => {
  const v = {
    firstName: "Erika",
    company: "Acme GmbH",
    eventName: "Fair",
    consentText: "Yes",
    version: "v1",
    confirmUrl: "https://x/c",
    declineUrl: "https://x/d",
    validUntil: new Date("2026-12-14"),
    notice: "n",
    noticeVersion: "1",
    privacyUrl: null,
    unsubscribeUrl: "https://x/u",
  };
  for (const html of [doiMail(v, "en").html, noticeMail(v, "de").html]) {
    const at = html.indexOf('alt="LeadFair"');
    assert.ok(at > html.indexOf("Erika"), "logo after the body");
    assert.match(html, /height="24" alt="LeadFair"/);
    assert.equal(html.match(/<img /g)?.length, 1);
  }
});

test("brand: link landing page shows the inline lockup (white in dark mode); public pages a small fixed-colour logo", () => {
  const page = landingPage("leadfair://login?link=x", { playStore: "https://p", appStore: "https://a" }, "en");
  assert.match(page, /<h1><svg class="lc-logo"[^>]*aria-label="LeadFair"/);
  assert.match(page, /prefers-color-scheme:dark\)\{[^}]*\.lc-s\{stroke:#FFFFFF\}/);
  assert.doesNotMatch(page, /<img /);
  const pub = publicPage("de", "Bestätigt", "<p>ok</p>");
  assert.match(pub, /<div class="lc-by"><svg [^>]*height="24"[^>]*aria-label="LeadFair"/);
  assert.match(pub, /stroke="#1A2547"/);
  assert.doesNotMatch(pub, /<img /);
});
