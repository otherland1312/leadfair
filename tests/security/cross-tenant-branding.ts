// @relation(TST-070, US-124, scope=file)
// Part for customer branding: fixture rows in brand_asset, brand_logo and brand_setting for
// both tenants (so the RLS table sweep is not vacuous), and a cross-tenant probe per branding route, including the
// public, tenant-scoped logo files (B's file under A's id is a 404; the bytes never depend on who asks).
import assert from "node:assert/strict";
import type { Harness } from "../helpers/harness.ts";
import { encodePng } from "../../apps/api/src/branding/png.ts";

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Probe = (ctx: { route: string }) => Promise<void>;
export interface BrandingFixture {
  url: string;
  eventUrl: string;
  sha: string;
  accent: string;
}

const logo = (rgb: [number, number, number]) => ({
  light: {
    contentType: "image/png",
    dataBase64: encodePng({
      width: 300,
      height: 100,
      rgba: new Uint8Array(300 * 100 * 4).map((_, i) => [...rgb, 255][i % 4]!),
    }).toString("base64"),
  },
});

export async function brandingFixture(h: Harness, ws: Ws, who: "Alpha" | "Beta"): Promise<BrandingFixture> {
  const rgb: [number, number, number] = who === "Beta" ? [90, 10, 30] : [10, 40, 90];
  const w = await h.call("POST", "/api/branding/logo", { token: ws.ownerToken, body: logo(rgb) });
  assert.equal(w.status, 201, w.text);
  const e = await h.call("POST", `/api/events/${ws.eventId}/branding/logo`, {
    token: ws.ownerToken,
    body: logo([rgb[0] + 20, rgb[1], rgb[2]]),
  });
  assert.equal(e.status, 201, e.text);
  const accent = who === "Beta" ? "#C9EB3F" : "#B8E0FF";
  assert.equal((await h.call("PUT", "/api/branding/accent", { token: ws.ownerToken, body: { accent } })).status, 200);
  const url = w.json.logo.light.url as string;
  return { url, eventUrl: e.json.logo.light.url, sha: /([0-9a-f]{64})\.png$/.exec(url)![1]!, accent };
}

export function brandingProbes(
  getH: () => Harness,
  get: () => { A: Ws & { brand: BrandingFixture }; B: Ws & { brand: BrandingFixture } },
  noMarkers: (label: string, text: string) => void,
): Record<string, Probe> {
  const h = new Proxy({}, { get: (_t, k) => (getH() as any)[k] }) as Harness;
  const asA = (method: string, path: string, body?: unknown) =>
    h.call(method, path, { token: get().A.ownerToken, ...(body !== undefined ? { body } : {}) });
  /** B's branding as B's owner sees it: unchanged by anything A did */
  const bIntact = async () => {
    const r = (await h.call("GET", "/api/branding", { token: get().B.ownerToken })).json;
    assert.equal(r.workspace?.light.url, get().B.brand.url, "B's workspace logo untouched");
    assert.equal(
      r.events.find((e: any) => e.eventId === get().B.eventId)?.logo.light.url,
      get().B.brand.eventUrl,
      "B's event logo untouched",
    );
    assert.equal(r.accent?.color, get().B.brand.accent, "B's accent untouched");
  };
  return {
    "GET /api/branding": async () => {
      const r = await asA("GET", "/api/branding");
      assert.equal(r.status, 200);
      noMarkers("branding", r.text);
      assert.ok(!r.text.includes(get().B.brand.sha));
      assert.equal(
        (
          await h.call("GET", "/api/branding", {
            token: get().A.ownerToken,
            headers: { "x-tenant-id": get().B.tenantId },
          })
        ).status,
        403,
      );
    },
    "POST /api/branding/logo": async () => {
      const r = await asA("POST", "/api/branding/logo", logo([10, 40, 90]));
      assert.equal(r.status, 201, r.text);
      assert.ok(r.json.logo.light.url.includes(get().A.tenantId));
      assert.equal(
        (
          await h.call("POST", "/api/branding/logo", {
            token: get().A.ownerToken,
            headers: { "x-tenant-id": get().B.tenantId },
            body: logo([1, 2, 3]),
          })
        ).status,
        403,
      );
      await bIntact();
    },
    "DELETE /api/branding/logo": async () => {
      await h.call("POST", "/api/branding/logo", { token: get().A.ownerToken, body: logo([10, 40, 90]) });
      assert.equal((await asA("DELETE", "/api/branding/logo")).status, 200);
      await bIntact();
      await h.call("POST", "/api/branding/logo", { token: get().A.ownerToken, body: logo([10, 40, 90]) });
    },
    "PUT /api/branding/accent": async () => {
      assert.equal((await asA("PUT", "/api/branding/accent", { accent: "#B8E0FF" })).status, 200);
      await bIntact();
    },
    "POST /api/events/:id/branding/logo": async () => {
      assert.equal((await asA("POST", `/api/events/${get().B.eventId}/branding/logo`, logo([1, 2, 3]))).status, 404);
      assert.equal((await asA("POST", `/api/events/${get().A.eventId}/branding/logo`, logo([30, 40, 90]))).status, 201);
      await bIntact();
    },
    "DELETE /api/events/:id/branding/logo": async () => {
      assert.equal((await asA("DELETE", `/api/events/${get().B.eventId}/branding/logo`)).status, 404);
      await bIntact();
    },
    // public files: B's file is readable under B's id (by anyone, the same bytes), never under A's id
    "GET /brand/c/:tenant/:file": async () => {
      const anon = await h.call("GET", get().B.brand.url);
      const withA = await h.call("GET", get().B.brand.url, { token: get().A.ownerToken });
      assert.equal(anon.status, 200);
      assert.deepEqual(withA.buf, anon.buf);
      assert.equal(anon.headers.get("set-cookie"), null);
      assert.equal((await h.call("GET", get().B.brand.url.replace(get().B.tenantId, get().A.tenantId))).status, 404);
      assert.equal(
        (
          await h.call("GET", get().B.brand.eventUrl.replace(get().B.tenantId, get().A.tenantId), {
            token: get().A.ownerToken,
          })
        ).status,
        404,
      );
      assert.equal((await h.call("GET", `/brand/c/${get().A.tenantId}/..%2F${get().B.brand.sha}.png`)).status, 404);
    },
  };
}
