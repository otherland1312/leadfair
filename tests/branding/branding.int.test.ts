// @relation(US-124, scope=file)
// int: customer logo upload (limits, sanitising, trimming, contrast), the public tenant-scoped file
// route (cache headers, no tracking, cross-tenant probe), override precedence, the accent gate, the sync projection
// (contract 1.5), /v1 parity, audit, and the logo in mails and pages sent in the customer's name.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { boothConsent, readyToSend } from "../helpers/mail-ready.ts";
import { MemoryMailProvider } from "../../apps/api/src/followup/mail.ts";
import { encodePng, type Image } from "../../apps/api/src/branding/png.ts";
import { brandHeader, mailHeaderImg } from "../../apps/api/src/branding/routes.ts";
import { followUpHtml } from "../../apps/api/src/followup/routes.ts";

const mail = new MemoryMailProvider();
let h: Harness;
before(async () => {
  h = await harness({ service: { mail } });
});
after(() => h?.stop());
type Ws = Awaited<ReturnType<Harness["workspace"]>>;

function img(w: number, hgt: number, paint: (x: number, y: number) => [number, number, number, number]): Image {
  const rgba = new Uint8Array(w * hgt * 4);
  for (let y = 0; y < hgt; y++) for (let x = 0; x < w; x++) rgba.set(paint(x, y), (y * w + x) * 4);
  return { width: w, height: hgt, rgba };
}
/** a navy block with a transparent margin of 20 px (trimmed away by the server) */
const pngLogo = (w = 440, hgt = 160, rgb: [number, number, number] = [26, 37, 71]) =>
  encodePng(
    img(w, hgt, (x, y) => (x >= 20 && x < w - 20 && y >= 20 && y < hgt - 20 ? [...rgb, 255] : [0, 0, 0, 0])),
  ).toString("base64");
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 120"><script>alert(1)</script><rect x="0" y="0" width="400" height="120" fill="#1A2547" onclick="alert(1)"/><image href="https://tracker.example/p.png"/></svg>';
const raster = pngLogo(400, 120).toString();
const png = (data = pngLogo()) => ({ contentType: "image/png", dataBase64: data });
const svg = () => ({
  contentType: "image/svg+xml",
  dataBase64: Buffer.from(SVG).toString("base64"),
  rasterBase64: encodePng(img(400, 120, () => [26, 37, 71, 255])).toString("base64"),
});
void raster;

const branding = (ws: Ws) => h.call("GET", "/api/branding", { token: ws.ownerToken });
const projection = async (ws: Ws, eventId = ws.eventId) => {
  const r = (
    await h.owner.query("select branding from sync.event_v where tenant_id = $1 and id = $2", [ws.tenantId, eventId])
  ).rows[0];
  return r?.branding ? JSON.parse(r.branding) : null;
};

// @relation(US-124, scope=range_start)
describe("customer branding", () => {
  // @relation(US-124-AC1, scope=range_start)
  test("upload: PNG trimmed, SVG sanitised with its raster, files public per tenant with immutable cache headers", async () => {
    const ws = await h.workspace("Brandup");
    const r = await h.call("POST", "/api/branding/logo", {
      token: ws.ownerToken,
      body: { light: svg(), dark: png(pngLogo(440, 160, [240, 240, 240])) },
    });
    assert.equal(r.status, 201, r.text);
    const logo = r.json.logo;
    assert.equal(logo.light.type, "image/svg+xml");
    assert.deepEqual([logo.light.png.width, logo.light.png.height], [400, 120]);
    assert.deepEqual([logo.dark.width, logo.dark.height], [400, 120], "PNG trimmed to its visible pixels");
    const file = await h.call("GET", logo.light.url);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), "image/svg+xml");
    assert.equal(file.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.match(file.headers.get("content-security-policy")!, /sandbox/);
    assert.equal(file.headers.get("set-cookie"), null);
    assert.doesNotMatch(file.text, /script|onclick|tracker|<image/);
    assert.match(file.text, /<rect/);
    // the same bytes with or without a token, and with a query string (nothing per viewer)
    const q = await h.call("GET", `${logo.light.url}?r=${randomUUID()}`, { token: ws.ownerToken });
    assert.deepEqual(q.buf, file.buf);
    const pngFile = await h.call("GET", logo.dark.png.url);
    assert.equal(pngFile.headers.get("content-type"), "image/png");
    // audit
    const audit = (await h.call("GET", "/api/audit?entity=tenant", { token: ws.ownerToken })).json.map(
      (a: any) => a.action,
    );
    assert.ok(audit.includes("branding.logo_set"), audit.join(","));
  });
  // @relation(US-124-AC1, scope=range_end)

  // @relation(US-124-AC1, scope=range_start)
  test("limits: size, type, content, SVG without raster, too small, too light for the light themes", async () => {
    const ws = await h.workspace("Brandlim");
    const up = (body: unknown) => h.call("POST", "/api/branding/logo", { token: ws.ownerToken, body });
    const big = await up({
      light: { contentType: "image/png", dataBase64: Buffer.alloc(600 * 1024, 1).toString("base64") },
    });
    assert.equal(big.status, 400, "over the schema cap (512 KB as base64)");
    // base64 that decodes to no bytes is an empty file, not a too-large one (contract run: 413 for "0")
    const empty = await up({ light: { contentType: "image/png", dataBase64: "0" } });
    assert.deepEqual([empty.status, empty.json.error], [400, "logo_empty_file"]);
    const notPng = await up({
      light: { contentType: "image/png", dataBase64: Buffer.from("<svg/>").toString("base64") },
    });
    assert.deepEqual([notPng.status, notPng.json.error], [400, "logo_type"]);
    const noRaster = await up({
      light: { contentType: "image/svg+xml", dataBase64: Buffer.from(SVG).toString("base64") },
    });
    assert.deepEqual([noRaster.status, noRaster.json.error], [400, "logo_raster_missing"]);
    const doctype = await up({
      light: {
        ...svg(),
        dataBase64: Buffer.from('<!DOCTYPE svg [<!ENTITY x "y">]><svg viewBox="0 0 1 1"><rect/></svg>').toString(
          "base64",
        ),
      },
    });
    assert.deepEqual([doctype.status, doctype.json.error], [400, "logo_svg"]);
    const small = await up({ light: png(pngLogo(200, 60)) });
    assert.deepEqual([small.status, small.json.error], [422, "logo_too_small"]);
    const light = await up({ light: png(pngLogo(440, 160, [250, 250, 250])) });
    assert.deepEqual([light.status, light.json.error, light.json.variant], [422, "logo_contrast", "light"]);
    assert.match(light.json.message, /too light for the light themes/);
    const darkDark = await up({ light: png(), dark: png() });
    assert.deepEqual([darkDark.status, darkDark.json.error, darkDark.json.variant], [422, "logo_contrast", "dark"]);
    const mismatch = await up({ light: { ...svg(), rasterBase64: pngLogo(440, 440) } });
    assert.deepEqual([mismatch.status, mismatch.json.error], [422, "logo_raster_mismatch"]);
    assert.equal((await branding(ws)).json.workspace, null, "nothing stored by a refused upload");
  });
  // @relation(US-124-AC1, scope=range_end)

  // @relation(US-124-AC6, scope=range_start)
  test("override precedence: event logo first, else workspace logo; removal falls back; event managers set their event only", async () => {
    const ws = await h.workspace("Brandovr");
    assert.equal(await projection(ws), null, "no branding: the phone keeps the leadfair logo");
    const w = await h.call("POST", "/api/branding/logo", { token: ws.ownerToken, body: { light: png() } });
    assert.equal(w.status, 201, w.text);
    const p1 = await projection(ws);
    assert.equal(p1.name, "Brandovr");
    assert.equal(p1.light, w.json.logo.light.png.url.match(/([0-9a-f]{64})\.png$/)[1]);
    assert.equal(p1.dark, null);
    // a second event: the workspace logo too
    const ev2 = await h.call("POST", "/api/events", {
      token: ws.ownerToken,
      body: { slug: "fair2", name: "Fair 2", questionnaire: { fields: [] } },
    });
    const ev2Id = ev2.json.id ?? ws.eventId;
    const o = await h.call("POST", `/api/events/${ws.eventId}/branding/logo`, {
      token: ws.ownerToken,
      body: { light: png(pngLogo(600, 160, [120, 0, 40])) },
    });
    assert.equal(o.status, 201, o.text);
    const p2 = await projection(ws);
    assert.notEqual(p2.light, p1.light, "the event override wins");
    if (ev2.status === 201)
      assert.equal((await projection(ws, ev2Id)).light, p1.light, "other events keep the workspace logo");
    const hdr = await h.db.read(ws.tenantId, (q) =>
      brandHeader(q, ws.tenantId, ws.eventId, "Brandovr", "https://app.example/brand"),
    );
    assert.ok(hdr!.pngUrl.endsWith(`${p2.light}.png`));
    const list = (await branding(ws)).json;
    assert.equal(list.events.length, 1);
    assert.equal(list.events[0].eventId, ws.eventId);
    // removing the override falls back to the workspace logo
    assert.equal(
      (await h.call("DELETE", `/api/events/${ws.eventId}/branding/logo`, { token: ws.ownerToken })).status,
      200,
    );
    assert.equal((await projection(ws)).light, p1.light);
    assert.equal(
      (await h.call("DELETE", `/api/events/${ws.eventId}/branding/logo`, { token: ws.ownerToken })).status,
      404,
    );
    // an event-scoped manager: their event yes, the workspace logo no
    const mgr = `mgr-${randomUUID().slice(0, 6)}@brandovr.test`;
    const inv = await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email: mgr, role: "event_manager", eventScopes: [ws.eventId] },
    });
    assert.ok([200, 201].includes(inv.status), inv.text);
    const mt = await h.login(mgr);
    const hdrs = { "x-tenant-id": ws.tenantId };
    const mw = await h.call("POST", "/api/branding/logo", { token: mt, headers: hdrs, body: { light: png() } });
    assert.deepEqual([mw.status, mw.json.reason], [403, "workspace_wide_only"]);
    const me = await h.call("POST", `/api/events/${ws.eventId}/branding/logo`, {
      token: mt,
      headers: hdrs,
      body: { light: png() },
    });
    assert.equal(me.status, 201, me.text);
    // the workspace logo removed: the event keeps its own
    assert.equal((await h.call("DELETE", "/api/branding/logo", { token: ws.ownerToken })).status, 200);
    assert.ok((await projection(ws)).light);
    if (ev2.status === 201) assert.equal(await projection(ws, ev2Id), null);
  });
  // @relation(US-124-AC6, scope=range_end)

  // @relation(US-124-AC5, scope=range_start)
  test("accent colour: applied per theme only where the contrast pairs pass; the failures say why", async () => {
    const ws = await h.workspace("Brandacc");
    const bad = await h.call("PUT", "/api/branding/accent", { token: ws.ownerToken, body: { accent: "#1A2547" } });
    assert.equal(bad.status, 200, bad.text);
    for (const [m, r] of Object.entries(bad.json.accent.themes) as [string, any][]) {
      assert.equal(r.ok, false, m);
      assert.ok(
        r.failures.some((f: any) => f.fg === "accent" && f.bg === "camera" && f.ratio < f.min),
        m,
      );
    }
    const lime = await h.call("PUT", "/api/branding/accent", { token: ws.ownerToken, body: { accent: "#c9eb3f" } });
    assert.equal(lime.json.accent.color, "#C9EB3F");
    assert.equal(lime.json.accent.themes.light.ok, true);
    assert.equal((await projection(ws)).accent, "#C9EB3F", "the phone gets the colour and gates it per theme itself");
    assert.equal(
      (await h.call("PUT", "/api/branding/accent", { token: ws.ownerToken, body: { accent: "red" } })).status,
      400,
    );
    const me = (await h.call("GET", "/api/me", { token: ws.ownerToken, headers: { "x-tenant-id": ws.tenantId } })).json;
    assert.equal(me.memberships.find((m: any) => m.tenantId === ws.tenantId).brand.accent.color, "#C9EB3F");
    assert.equal(
      (await h.call("PUT", "/api/branding/accent", { token: ws.ownerToken, body: { accent: null } })).status,
      200,
    );
    assert.equal(await projection(ws), null);
  });
  // @relation(US-124-AC5, scope=range_end)

  // @relation(US-124, scope=range_start)
  test("tenant isolation: a file of workspace B under workspace A's id is a 404; A cannot read or change B's branding", async () => {
    const A = await h.workspace("Brandisoa");
    const B = await h.workspace("Brandisob");
    const b = await h.call("POST", "/api/branding/logo", {
      token: B.ownerToken,
      body: { light: png(pngLogo(500, 160, [90, 10, 10])) },
    });
    const url: string = b.json.logo.light.url;
    assert.equal((await h.call("GET", url)).status, 200);
    const probe = url.replace(B.tenantId, A.tenantId);
    assert.equal((await h.call("GET", probe)).status, 404, "cross-tenant probe");
    assert.equal((await h.call("GET", url.replace(/\.png$/, ".svg"))).status, 404, "type must match");
    assert.equal((await h.call("GET", `/brand/c/${B.tenantId}/../x.png`)).status, 404);
    assert.equal((await h.call("GET", "/brand/c/not-a-uuid/abc.png")).status, 404);
    assert.equal((await branding(A)).json.workspace, null);
    // B's event id under A's token
    assert.equal(
      (await h.call("POST", `/api/events/${B.eventId}/branding/logo`, { token: A.ownerToken, body: { light: png() } }))
        .status,
      404,
    );
    assert.equal(
      (await h.call("DELETE", `/api/events/${B.eventId}/branding/logo`, { token: A.ownerToken })).status,
      404,
    );
    assert.ok((await projection(B)).light);
    // device keys / API keys cannot brand
    assert.equal(
      (await h.call("POST", "/api/branding/logo", { token: A.deviceKey, body: { light: png() } })).status,
      403,
    );
  });
  // @relation(US-124, scope=range_end)

  // @relation(US-124, scope=range_start)
  test("/v1 parity: the same upload through the public API (event.update), body cap included", async () => {
    const ws = await h.workspace("Brandv1");
    const r = await h.call("POST", "/v1/branding/logo", {
      token: ws.ownerToken,
      headers: { "x-tenant-id": ws.tenantId },
      body: { light: png() },
    });
    assert.equal(r.status, 201, r.text);
    assert.ok(r.json.logo.light.url);
    const ev = await h.call("POST", `/v1/events/${ws.eventId}/branding/logo`, {
      token: ws.ownerToken,
      headers: { "x-tenant-id": ws.tenantId },
      body: { light: svg() },
    });
    assert.equal(ev.status, 201, ev.text);
    const acc = await h.call("PUT", "/v1/branding/accent", {
      token: ws.ownerToken,
      headers: { "x-tenant-id": ws.tenantId },
      body: { accent: "#C9EB3F" },
    });
    assert.equal(acc.status, 200, acc.text);
    const bad = await h.call("POST", "/v1/branding/logo", {
      token: ws.ownerToken,
      headers: { "x-tenant-id": ws.tenantId },
      body: { light: { contentType: "image/gif", dataBase64: "R0lG" } },
    });
    assert.equal(bad.status, 400);
  });
  // @relation(US-124, scope=range_end)

  // @relation(US-124-AC4, scope=range_start)
  test("mails and pages in the customer's name: logo header (absolute URL, alt = company), leadfair small at the end, no tracking", async () => {
    const ws = await h.workspace("Brandmail");
    await readyToSend(h, ws);
    await h.call("PUT", "/api/mail/policy", {
      token: ws.ownerToken,
      body: {
        doiTiming: "on_sync",
        doiReminderDays: 3,
        doiExpiryDays: 14,
        noticeMail: false,
        privacyUrl: "https://brandmail.example/datenschutz",
      },
    });
    const up = await h.call("POST", "/api/branding/logo", { token: ws.ownerToken, body: { light: png() } });
    const pngPath: string = up.json.logo.light.png.url;
    const to = `visitor-${randomUUID().slice(0, 8)}@visitor.example`;
    const l = h.lead(ws.eventId, {
      contact: { firstName: "Erika", lastName: "Muster", email: to, company: "Muster AG" },
      consent: boothConsent({ language: "en" }),
    });
    assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
    const m = (await h.until(() => mail.sent.find((x) => x.to === to) ?? null))!;
    const html = m.html!;
    const head = html.indexOf(`alt="Brandmail"`);
    assert.ok(head > 0, "the company logo with alt = company name");
    assert.match(
      html,
      new RegExp(`<img src="https?://[^"]+${pngPath.replace(/\//g, "\\/")}" [^>]*alt="Brandmail"`),
      "absolute URL, no query",
    );
    assert.ok(head < html.indexOf("<p"), "the logo heads the mail");
    assert.ok(html.indexOf('alt="leadfair"') > html.lastIndexOf("<p"), "leadfair only as the small mark at the end");
    // the DOI page carries the logo too (same origin)
    const link = /https?:\/\/[^\s]+\/doi\/[^\s?]+/.exec(m.text)![0];
    const page = await h.call("GET", new URL(link).pathname);
    assert.equal(page.status, 200);
    assert.match(
      page.text,
      new RegExp(
        `<header class="lc-head"><img class="lc-cust" src="${pngPath.replace(/\//g, "\\/").replace(/\.png$/, "")}\\.png"[^>]*alt="Brandmail"`,
      ),
    );
    assert.match(page.headers.get("content-security-policy")!, /img-src 'self'/);
    // unsubscribe page
    const u = /https?:\/\/[^\s]+\/u\/[^\s?]+/.exec(m.text)![0];
    const up2 = await h.call("GET", new URL(u).pathname);
    assert.match(up2.text, /class="lc-cust"[^>]*alt="Brandmail"/);
    // works-council page with the workspace id; without it: no customer data
    const wc = await h.call("GET", `/info/works-council?lang=en&w=${ws.tenantId}`);
    assert.match(wc.text, /class="lc-cust"[^>]*alt="Brandmail"/);
    assert.doesNotMatch((await h.call("GET", "/info/works-council?lang=en")).text, /class="lc-cust"/);
    // follow-up default template: an HTML part headed by the logo
    const hdr = (await h.db.read(ws.tenantId, (q) =>
      brandHeader(q, ws.tenantId, ws.eventId, "Brandmail", "https://app.example/brand"),
    ))!;
    const fu = followUpHtml(
      "Hello Erika,\n\nthank you <b>!</b> https://brandmail.example/info",
      "Unsubscribe: https://app.example/u/x",
      hdr,
      "en",
    );
    assert.ok(fu.indexOf(mailHeaderImg(hdr)) > 0 && fu.indexOf(mailHeaderImg(hdr)) < fu.indexOf("<p"));
    assert.match(fu, /&lt;b&gt;!&lt;\/b&gt;/);
    assert.doesNotMatch(fu, /alt="leadfair"/);
    assert.match(
      mailHeaderImg(hdr),
      /^<img src="https:\/\/app\.example\/brand\/c\/[0-9a-f-]{36}\/[0-9a-f]{64}\.png" width="\d+" height="\d+" alt="Brandmail"/,
    );
  });
  // @relation(US-124-AC4, scope=range_end)
});
// @relation(US-124, scope=range_end)
