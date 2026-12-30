// @relation(TST-070, US-125, scope=file)
// Part for member photos: a photo row per tenant (so the RLS table sweep of member_photo is
// not vacuous) and a cross-tenant probe per photo route: A's credentials never read, set, remove or import a photo of
// B's members, and B's signed photo URL never answers under A's tenant id or with A's signature.
import assert from "node:assert/strict";
import type { Harness } from "../helpers/harness.ts";
import { encodePng } from "../../apps/api/src/branding/png.ts";

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Probe = (ctx: { route: string }) => Promise<void>;
export interface PhotoFixture {
  ownerUserId: string;
  url: string;
  sha: string;
}

const png = (rgb: [number, number, number]) =>
  encodePng({ width: 96, height: 96, rgba: new Uint8Array(96 * 96 * 4).map((_, i) => [...rgb, 255][i % 4]!) }).toString(
    "base64",
  );
export const photoBody = (rgb: [number, number, number] = [90, 120, 60]) => ({
  contentType: "image/png",
  dataBase64: png(rgb),
});

export async function photoFixture(h: Harness, ws: Ws, who: "Alpha" | "Beta"): Promise<PhotoFixture> {
  const r = await h.call("PUT", "/api/me/photo", {
    token: ws.ownerToken,
    body: photoBody(who === "Beta" ? [150, 40, 70] : [40, 90, 150]),
  });
  assert.equal(r.status, 201, r.text);
  return { ownerUserId: r.json.userId, url: r.json.photo.url, sha: r.json.photo.sha };
}

export function photoProbes(
  getH: () => Harness,
  get: () => { A: Ws & { photo: PhotoFixture }; B: Ws & { photo: PhotoFixture } },
  noMarkers: (label: string, text: string) => void,
): Record<string, Probe> {
  const h = new Proxy({}, { get: (_t, k) => (getH() as any)[k] }) as Harness;
  const asA = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    h.call(method, path, {
      token: get().A.ownerToken,
      ...(body !== undefined ? { body } : {}),
      ...(headers ? { headers } : {}),
    });
  /** B's owner photo as B sees it: unchanged by anything A did */
  const bIntact = async () => {
    const r = (await h.call("GET", "/api/me/photo", { token: get().B.ownerToken })).json;
    assert.equal(r.photo?.sha, get().B.photo.sha, "B's photo untouched");
  };
  const bMember = () => `/api/members/${get().B.photo.ownerUserId}/photo`;
  return {
    "GET /api/me/photo": async () => {
      const r = await asA("GET", "/api/me/photo");
      assert.equal(r.status, 200);
      noMarkers("me/photo", r.text);
      assert.ok(!r.text.includes(get().B.photo.sha));
      assert.equal((await asA("GET", "/api/me/photo", undefined, { "x-tenant-id": get().B.tenantId })).status, 403);
    },
    "PUT /api/me/photo": async () => {
      const r = await asA("PUT", "/api/me/photo", photoBody([40, 90, 150]));
      assert.equal(r.status, 201, r.text);
      assert.ok(r.json.photo.url.includes(get().A.tenantId));
      assert.equal(
        (await asA("PUT", "/api/me/photo", photoBody([1, 2, 3]), { "x-tenant-id": get().B.tenantId })).status,
        403,
      );
      await bIntact();
    },
    "DELETE /api/me/photo": async () => {
      assert.equal((await asA("DELETE", "/api/me/photo", undefined, { "x-tenant-id": get().B.tenantId })).status, 403);
      assert.equal((await asA("DELETE", "/api/me/photo")).status, 200);
      await bIntact();
      await asA("PUT", "/api/me/photo", photoBody([40, 90, 150]));
    },
    "PUT /api/members/:userId/photo": async () => {
      assert.equal((await asA("PUT", bMember(), { ...photoBody([1, 2, 3]), consent: true })).status, 404);
      await bIntact();
    },
    "DELETE /api/members/:userId/photo": async () => {
      assert.equal((await asA("DELETE", bMember())).status, 404);
      await bIntact();
    },
    "POST /api/members/:userId/photo/import": async () => {
      assert.equal((await asA("POST", `${bMember()}/import`, { source: "fake-directory", consent: true })).status, 404);
      await bIntact();
    },
    "GET /api/photo-sources": async () => {
      const r = await asA("GET", "/api/photo-sources");
      assert.equal(r.status, 200);
      noMarkers("photo-sources", r.text);
    },
    // signed files: B's URL works as handed out; under A's tenant id, or re-signed by nobody, it is a 404
    "GET /photo/m/:tenant/:file": async () => {
      const { A, B } = get();
      assert.equal((await h.call("GET", B.photo.url)).status, 200);
      assert.equal(
        (await h.call("GET", B.photo.url.replace(B.tenantId, A.tenantId), { token: A.ownerToken })).status,
        404,
      );
      assert.equal(
        (await h.call("GET", B.photo.url.split("?")[0]!, { token: A.ownerToken })).status,
        404,
        "a token is no substitute for the signature",
      );
      // A's own valid signature does not open B's file
      const aSig = new URL(A.photo.url, "http://x").search;
      assert.equal((await h.call("GET", `${B.photo.url.split("?")[0]}${aSig}`)).status, 404);
      assert.equal(
        (await h.call("GET", `/photo/m/${A.tenantId}/..%2F${B.photo.ownerUserId}.${B.photo.sha}.jpg${aSig}`)).status,
        404,
      );
    },
  };
}
