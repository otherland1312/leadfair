// @relation(US-125, scope=file)
// int: member profile photos. Upload by the person (PNG in, 256 px JPEG without metadata out), replace,
// remove; an admin removes or sets one (confirming the person agreed) and the member sees who set it; nobody else may;
// photos are served only through short-lived signed URLs handed to members of the same workspace (cross-tenant
// probe, tampered and missing signatures); the photo goes with the membership; the connector import (fake source).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { harness, type Harness } from "../helpers/harness.ts";
import { member } from "../sync/sync-helpers.ts";
import { encodePng, type Image } from "../../apps/api/src/branding/png.ts";
import { FakePhotoSource } from "../../apps/api/src/photos/source.ts";

const directory = new FakePhotoSource();
let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let A: Ws;
let B: Ws;

function img(w: number, hgt: number, rgb: [number, number, number]): Image {
  const rgba = new Uint8Array(w * hgt * 4);
  for (let i = 0; i < w * hgt; i++) rgba.set([rgb[0], (rgb[1] + (i % w)) % 256, rgb[2], 255], i * 4);
  return { width: w, height: hgt, rgba };
}
/** a 400x300 PNG photo with an EXIF chunk carrying GPS (the server must drop it) */
function photoPng(rgb: [number, number, number] = [200, 120, 80]): Buffer {
  const png = encodePng(img(400, 300, rgb));
  const data = Buffer.from("MM\0*\0\0\0\x08GPSLatitude 52.3759 N GPSLongitude 9.7320 E", "latin1");
  const td = Buffer.concat([Buffer.from("eXIf", "latin1"), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([png.subarray(0, 33), len, td, crc, png.subarray(33)]);
}
const body = (rgb?: [number, number, number]) => ({
  contentType: "image/png",
  dataBase64: photoPng(rgb).toString("base64"),
});
const rows = async (tenantId: string) =>
  (
    await h.db.read(tenantId, (q) =>
      q.query(
        "select user_id, source, source_ref, set_by, consent_confirmed_at, size, width from member_photo where tenant_id = $1",
        [tenantId],
      ),
    )
  ).rows;
/** a query under the workspace's RLS context (the owner role is subject to forced RLS too) */
const q = async (tenantId: string, sql: string, args: unknown[]) =>
  (await h.db.read(tenantId, (c) => c.query(sql, args))).rows;
const userIdOf = (m: { ref: string }) => m.ref.slice(5);
/** an admin of the workspace (admins sign in with a second factor) */
const admin = async (ws: Ws, label: string) => {
  const email = `${label}-${Math.random().toString(36).slice(2, 8)}@team.test`;
  const r = await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email, role: "admin" } });
  assert.equal(r.status, 201, r.text);
  return { email, ref: `user:${r.json.userId}`, token: await h.login(email, true) };
};

before(async () => {
  h = await harness({ app: { photoSources: (tenantId) => (tenantId === A?.tenantId ? [directory] : []) } });
  A = await h.workspace("PhotoAlpha");
  B = await h.workspace("PhotoBeta");
});
after(() => h?.stop());

// @relation(US-125, scope=range_start)
describe("member photos", () => {
  // @relation(US-125-AC1, US-125-AC4, scope=range_start)
  test("the person sets, replaces and removes their own photo; stored small without metadata; the file needs a valid signature", async () => {
    const anna = await member(h, A.ownerToken, "booth_staff", [A.eventId], "anna");
    assert.equal((await h.call("GET", "/api/me/photo", { token: anna.token })).json.photo, null, "no photo: initials");
    const r = await h.call("PUT", "/api/me/photo", { token: anna.token, body: body() });
    assert.equal(r.status, 201, r.text);
    const p = r.json.photo;
    assert.equal(p.source, "self");
    assert.equal(p.setBy, null);
    assert.match(
      p.url,
      new RegExp(`^/photo/m/${A.tenantId}/${userIdOf(anna)}\\.${p.sha}\\.jpg\\?e=\\d+&s=[\\w-]{32}$`),
    );
    const f = await h.call("GET", p.url);
    assert.equal(f.status, 200);
    assert.equal(f.headers.get("content-type"), "image/jpeg");
    assert.match(f.headers.get("cache-control")!, /^private, max-age=\d+$/);
    assert.equal(f.headers.get("set-cookie"), null);
    assert.equal(f.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.deepEqual([...f.buf.subarray(0, 2)], [0xff, 0xd8]);
    assert.equal(f.buf.includes(Buffer.from("GPS")), false, "EXIF/GPS stripped");
    assert.deepEqual(
      (await rows(A.tenantId)).map((x) => [x.source, x.width, x.size < 64 * 1024]),
      [["self", 256, true]],
    );
    // no signature, a forged one, an extended expiry: 404 (the same answer as a missing photo)
    const path = p.url.split("?")[0];
    assert.equal((await h.call("GET", path)).status, 404);
    assert.equal((await h.call("GET", `${path}?e=${p.url.match(/e=(\d+)/)[1]}&s=${"A".repeat(32)}`)).status, 404);
    assert.equal(
      (
        await h.call(
          "GET",
          p.url.replace(/e=(\d+)/, (_m: string, e: string) => `e=${Number(e) + 600}`),
        )
      ).status,
      404,
    );
    // replace: a new sha; the old URL stops working at once
    const r2 = await h.call("PUT", "/api/me/photo", { token: anna.token, body: body([20, 60, 200]) });
    assert.equal(r2.status, 201);
    assert.notEqual(r2.json.photo.sha, p.sha);
    assert.equal(r2.json.photo.version, 2);
    assert.equal((await h.call("GET", p.url)).status, 404);
    assert.equal((await h.call("GET", r2.json.photo.url)).status, 200);
    // remove: initials again, URL gone
    assert.equal((await h.call("DELETE", "/api/me/photo", { token: anna.token })).status, 200);
    assert.equal((await h.call("GET", "/api/me/photo", { token: anna.token })).json.photo, null);
    assert.equal((await h.call("GET", r2.json.photo.url)).status, 404);
    assert.equal((await h.call("DELETE", "/api/me/photo", { token: anna.token })).status, 404);
    // refusals say why
    assert.equal(
      (
        await h.call("PUT", "/api/me/photo", {
          token: anna.token,
          body: { contentType: "image/png", dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xe1]).toString("base64") },
        })
      ).json.error,
      "photo_type",
    );
    assert.equal(
      (
        await h.call("PUT", "/api/me/photo", {
          token: anna.token,
          body: { contentType: "image/png", dataBase64: encodePng(img(40, 40, [1, 2, 3])).toString("base64") },
        })
      ).json.error,
      "photo_too_small",
    );
    assert.equal(
      (
        await h.call("PUT", "/api/me/photo", {
          token: anna.token,
          body: { contentType: "image/jpeg", dataBase64: "AAAA" },
        })
      ).status,
      400,
    );
    // audited without image data
    const audit = await q(
      A.tenantId,
      "select action, diff::text as d from audit_log where tenant_id = $1 and entity_id = $2 and action like 'member.photo%' order by seq",
      [A.tenantId, userIdOf(anna)],
    );
    assert.deepEqual(
      audit.map((a) => a.action),
      ["member.photo_set", "member.photo_set", "member.photo_removed"],
    );
    for (const a of audit) assert.doesNotMatch(a.d, /dataBase64|\/photo\/m\/|iVBOR/);
  });
  // @relation(US-125-AC1, US-125-AC4, scope=range_end)

  // @relation(US-125-AC4, scope=range_start)
  test("only the person or a workspace admin: colleagues, event managers and API keys cannot; an owner's photo only by an owner", async () => {
    const ben = await member(h, A.ownerToken, "booth_staff", [A.eventId], "ben");
    const cara = await member(h, A.ownerToken, "booth_staff", [A.eventId], "cara");
    const mgr = await member(h, A.ownerToken, "event_manager", [A.eventId], "mgr");
    const adm = await admin(A, "adm");
    const target = `/api/members/${userIdOf(ben)}/photo`;
    assert.equal((await h.call("PUT", target, { token: cara.token, body: { ...body(), consent: true } })).status, 403);
    assert.equal((await h.call("PUT", target, { token: mgr.token, body: { ...body(), consent: true } })).status, 403);
    assert.equal(
      (await h.call("PUT", "/api/me/photo", { token: A.deviceKey, body: body() })).status,
      403,
      "an API key has no profile",
    );
    await h.call("PUT", "/api/me/photo", { token: ben.token, body: body() });
    assert.equal((await h.call("DELETE", target, { token: cara.token })).status, 403);
    assert.equal((await h.call("DELETE", target, { token: mgr.token })).status, 403);
    // the owner's photo: an admin may not touch it
    const ownerId = (await h.call("GET", "/api/me/photo", { token: A.ownerToken })).json.userId;
    assert.equal(
      (await h.call("PUT", `/api/members/${ownerId}/photo`, { token: adm.token, body: { ...body(), consent: true } }))
        .status,
      403,
    );
    assert.equal(
      (
        await h.call("PUT", `/api/members/${ownerId}/photo`, {
          token: A.ownerToken,
          body: { ...body(), consent: true },
        })
      ).json.photo.source,
      "self",
    );
    // an unknown member: 404
    assert.equal(
      (await h.call("DELETE", `/api/members/00000000-0000-4000-8000-000000000001/photo`, { token: adm.token })).status,
      404,
    );
  });
  // @relation(US-125-AC4, scope=range_end)

  // @relation(US-125-AC3, US-125-AC4, scope=range_start)
  test("an admin removes, or sets with the person's agreement; the member sees who set it and replaces or removes it", async () => {
    const dana = await member(h, A.ownerToken, "booth_staff", [A.eventId], "dana");
    const adm = await admin(A, "photoadmin");
    const target = `/api/members/${userIdOf(dana)}/photo`;
    assert.equal(
      (await h.call("PUT", target, { token: adm.token, body: body() })).status,
      400,
      "the agreement checkbox is required",
    );
    assert.equal((await h.call("PUT", target, { token: adm.token, body: { ...body(), consent: false } })).status, 400);
    const set = await h.call("PUT", target, { token: adm.token, body: { ...body(), consent: true } });
    assert.equal(set.status, 201, set.text);
    assert.equal(set.json.photo.source, "admin");
    const mine = (await h.call("GET", "/api/me/photo", { token: dana.token })).json.photo;
    assert.equal(mine.setBy.userId, userIdOf(adm));
    assert.equal(mine.setBy.name, adm.email);
    assert.ok(mine.consentConfirmedAt);
    const [row] = (await rows(A.tenantId)).filter((x) => x.user_id === userIdOf(dana));
    assert.equal(row.set_by, userIdOf(adm));
    // the member replaces it: their own now
    const own = await h.call("PUT", "/api/me/photo", { token: dana.token, body: body([10, 10, 10]) });
    assert.equal(own.json.photo.source, "self");
    assert.equal(own.json.photo.setBy, null);
    // the admin removes it
    assert.equal((await h.call("DELETE", target, { token: adm.token })).status, 200);
    assert.equal((await h.call("GET", "/api/me/photo", { token: dana.token })).json.photo, null);
    const audit = await q(
      A.tenantId,
      "select action, diff->>'source' as source, diff->>'by' as by, diff->>'consentConfirmed' as consent from audit_log where tenant_id = $1 and entity_id = $2 and action like 'member.photo%' order by seq",
      [A.tenantId, userIdOf(dana)],
    );
    assert.deepEqual(
      audit.map((a) => [a.action, a.source, a.by, a.consent]),
      [
        ["member.photo_set", "admin", null, "true"],
        ["member.photo_set", "self", null, "false"],
        ["member.photo_removed", "self", "admin", null],
      ],
    );
  });
  // @relation(US-125-AC3, US-125-AC4, scope=range_end)

  // @relation(US-125-AC4, scope=range_start)
  test("visible only to members of the same workspace: team strip and member lists carry signed URLs; another workspace gets nothing", async () => {
    const eva = await member(h, A.ownerToken, "booth_staff", [A.eventId], "eva");
    const finn = await member(h, A.ownerToken, "expert", null, "finn");
    const put = await h.call("PUT", "/api/me/photo", { token: eva.token, body: body() });
    const sha = put.json.photo.sha;
    // a colleague's team strip, the console member list and the readiness table carry the photo
    const strip = (await h.call("GET", `/api/sync/team-members?event=${A.eventId}`, { token: finn.token })).json
      .members;
    const e = strip.find((m: any) => m.userId === userIdOf(eva));
    assert.equal(e.photo.sha, sha);
    assert.equal(strip.find((m: any) => m.userId === userIdOf(finn)).photo, null, "no photo: null (initials)");
    assert.equal((await h.call("GET", e.photo.url)).status, 200, "the colleague's URL works");
    assert.equal(
      (await h.call("GET", "/api/members", { token: A.ownerToken })).json.find((m: any) => m.userId === userIdOf(eva))
        .photo.sha,
      sha,
    );
    assert.equal(
      (await h.call("GET", `/api/auth/readiness?event=${A.eventId}`, { token: A.ownerToken })).json.find(
        (m: any) => m.userId === userIdOf(eva),
      ).photo.sha,
      sha,
    );
    // a device key has no team view, so no photo URLs
    assert.equal(
      (await h.call("GET", `/api/sync/team-members?event=${A.eventId}`, { token: A.deviceKey })).status,
      403,
    );
    // workspace B: its lists never name A's photo; A's photo under B's tenant id is a 404; B cannot act on A's member
    const bStaff = await member(h, B.ownerToken, "booth_staff", [B.eventId], "bstaff");
    const bStrip = await h.call("GET", `/api/sync/team-members?event=${B.eventId}`, { token: bStaff.token });
    assert.ok(!bStrip.text.includes(sha));
    assert.equal(
      (await h.call("GET", `/api/sync/team-members?event=${A.eventId}`, { token: bStaff.token })).status,
      403,
    );
    assert.ok(!(await h.call("GET", "/api/members", { token: B.ownerToken })).text.includes(sha));
    assert.equal((await h.call("GET", e.photo.url.replace(A.tenantId, B.tenantId))).status, 404);
    assert.equal(
      (
        await h.call("PUT", `/api/members/${userIdOf(eva)}/photo`, {
          token: B.ownerToken,
          body: { ...body(), consent: true },
        })
      ).status,
      404,
    );
    assert.equal((await h.call("DELETE", `/api/members/${userIdOf(eva)}/photo`, { token: B.ownerToken })).status, 404);
    assert.equal(
      (
        await h.call("PUT", `/api/members/${userIdOf(eva)}/photo`, {
          token: B.ownerToken,
          headers: { "x-tenant-id": A.tenantId },
          body: { ...body(), consent: true },
        })
      ).status,
      403,
    );
    assert.equal(
      (await rows(A.tenantId)).find((x) => x.user_id === userIdOf(eva)).source,
      "self",
      "A's photo untouched",
    );
  });
  // @relation(US-125-AC4, scope=range_end)

  // @relation(US-125-AC4, scope=range_start)
  test("the photo goes with the membership: member removal deletes it, and any membership delete cascades (backstop)", async () => {
    const gus = await member(h, A.ownerToken, "booth_staff", [A.eventId], "gus");
    const url = (await h.call("PUT", "/api/me/photo", { token: gus.token, body: body() })).json.photo.url;
    assert.equal((await h.call("DELETE", `/api/members/${userIdOf(gus)}`, { token: A.ownerToken })).status, 200);
    assert.equal((await rows(A.tenantId)).filter((x) => x.user_id === userIdOf(gus)).length, 0);
    assert.equal((await h.call("GET", url)).status, 404);
    const audit = await q(
      A.tenantId,
      "select diff->>'photoRemoved' as removed from audit_log where tenant_id = $1 and entity_id = $2 and action = 'member.removed'",
      [A.tenantId, userIdOf(gus)],
    );
    assert.deepEqual(
      audit.map((a) => a.removed),
      ["true"],
    );
    // backstop: the FK cascade removes a photo whenever a membership row goes (e.g. a revoked join QR deletes pending members)
    const hal = await member(h, A.ownerToken, "booth_staff", [A.eventId], "hal");
    await h.call("PUT", "/api/me/photo", { token: hal.token, body: body() });
    await h.db.command({ tenantId: A.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
      await tx.q("delete from seat_assignment where tenant_id = $1 and user_id = $2", [A.tenantId, userIdOf(hal)]);
      await tx.q("delete from membership where tenant_id = $1 and user_id = $2", [A.tenantId, userIdOf(hal)]);
    });
    assert.equal((await rows(A.tenantId)).filter((x) => x.user_id === userIdOf(hal)).length, 0);
  });
  // @relation(US-125-AC4, scope=range_end)

  // @relation(US-125-AC5, scope=range_start)
  test("connector photo source: an admin imports a photo for a member without one, per member, with the agreement; logged; the member can replace or remove it", async () => {
    const ida = await member(h, A.ownerToken, "booth_staff", [A.eventId], "ida");
    const jan = await member(h, A.ownerToken, "booth_staff", [A.eventId], "jan");
    const nobody = await member(h, A.ownerToken, "booth_staff", [A.eventId], "nobody");
    directory.set(ida.email, encodePng(img(300, 300, [30, 140, 90])));
    directory.set(jan.email, encodePng(img(300, 300, [90, 30, 140])));
    const adm = await admin(A, "importadmin");
    assert.deepEqual((await h.call("GET", "/api/photo-sources", { token: adm.token })).json.sources, [
      { id: "fake-directory", label: "Demo directory" },
    ]);
    assert.deepEqual(
      (await h.call("GET", "/api/photo-sources", { token: B.ownerToken })).json.sources,
      [],
      "workspace B has no connection",
    );
    assert.equal((await h.call("GET", "/api/photo-sources", { token: ida.token })).status, 403);
    const imp = (m: { ref: string }, token = adm.token, b: unknown = { source: "fake-directory", consent: true }) =>
      h.call("POST", `/api/members/${userIdOf(m)}/photo/import`, { token, body: b });
    assert.equal((await imp(ida, adm.token, { source: "fake-directory" })).status, 400, "agreement required");
    assert.equal((await imp(ida, ida.token)).status, 403);
    assert.equal((await imp(ida, adm.token, { source: "google", consent: true })).json.reason, "no_source");
    const before = directory.calls.length;
    const r = await imp(ida);
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.photo.source, "import");
    assert.equal(r.json.photo.sourceRef, "fake-directory");
    assert.equal(r.json.photo.setBy.userId, userIdOf(adm));
    assert.deepEqual(
      directory.calls.slice(before),
      [[ida.email]],
      "per member: only this member's address is asked for",
    );
    assert.equal((await imp(ida)).status, 409, "never replaces an existing photo");
    assert.equal((await imp(nobody)).json.reason, "no_photo_in_source");
    // workspace B cannot import for A's member
    assert.equal(
      (
        await h.call("POST", `/api/members/${userIdOf(jan)}/photo/import`, {
          token: B.ownerToken,
          body: { source: "fake-directory", consent: true },
        })
      ).status,
      404,
    );
    const audit = await q(
      A.tenantId,
      "select diff->>'source' as source, diff->>'sourceRef' as ref from audit_log where tenant_id = $1 and entity_id = $2 and action = 'member.photo_set'",
      [A.tenantId, userIdOf(ida)],
    );
    assert.deepEqual(audit, [{ source: "import", ref: "fake-directory" }]);
    // the member sees where it came from, and replaces or removes it
    const mine = (await h.call("GET", "/api/me/photo", { token: ida.token })).json.photo;
    assert.deepEqual([mine.source, mine.sourceRef, mine.setBy.userId], ["import", "fake-directory", userIdOf(adm)]);
    assert.equal((await h.call("DELETE", "/api/me/photo", { token: ida.token })).status, 200);
  });
  // @relation(US-125-AC5, scope=range_end)
});
// @relation(US-125, scope=range_end)
