// @relation(US-125, scope=file)
// Member profile photos. Optional; initials stay the fallback everywhere.
//   - The person sets, replaces or removes their own photo (phone Settings -> profile, console profile).
//   - A workspace admin (member.manage; an owner's photo only with member.manage_owner) may remove a member's photo,
//     or set / replace one after confirming the person agreed (KUG §22): stored as source "admin" with the admin and
//     the confirmation time; the member sees "set by <admin>" and can replace or remove it.
//   - Connector import (PhotoSource, source.ts): an admin imports a photo for a member who has none, per member,
//     with the same confirmation; stored as source "import" (the member can replace or remove it).
// Visibility: photos are never public. Lists that name members to other members of the same workspace
// (team strip, members, readiness) carry a short-lived signed URL; GET /photo/m/<tenant>/<user>.<sha>.jpg checks the
// signature (per-tenant HMAC key), the expiry and reads the row under the URL tenant's RLS context. A replaced or
// removed photo answers 404 at once (the URL names the sha). Every change is audited without image data.
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Db, Queryable } from "@leadfair/db";
import { can } from "@leadfair/policy";
import type { Principal } from "../auth/principal.ts";
import { fail, UUID, uuidParam, type App, type RouteHelpers, type Ctx } from "../http/index.ts";
import { tenantHashKey } from "../repo.ts";
import { PHOTO_MAX_INPUT_BYTES, PHOTO_SIDE, PhotoError, preparePhoto, type PreparedPhoto } from "./image.ts";
import { resolvePhotoSources, type PhotoSourceResolver } from "./source.ts";

/** request body cap of the photo uploads (3 MB PNG as base64 plus JSON) */
export const BODY_LIMIT_PHOTO = 4 * 1024 * 1024 + 4096;
/** a signed photo URL is valid for at least this long ... */
export const PHOTO_URL_TTL_S = 15 * 60;
/** ... and expiries are rounded up to this step, so a URL stays the same for a while (browser cache) */
export const PHOTO_URL_STEP_S = 10 * 60;

const b64 = z
  .string()
  .regex(/^[A-Za-z0-9+/]+={0,2}$/)
  .max(Math.ceil((PHOTO_MAX_INPUT_BYTES * 4) / 3) + 4);
/** PUT /api/me/photo: a PNG (the phone and the console crop and convert on the device) */
export const PhotoBody = z.object({ contentType: z.literal("image/png"), dataBase64: b64 }).strict();
/** PUT /api/members/:userId/photo: an admin sets a member's photo; `consent` = "the person agreed" (KUG §22) */
export const MemberPhotoBody = PhotoBody.extend({ consent: z.literal(true) }).strict();
/** POST /api/members/:userId/photo/import: import from a connected photo source (source.ts) */
export const PhotoImportBody = z
  .object({ source: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), consent: z.literal(true) })
  .strict();

// ---------- signed URLs ----------

const sign = (hashSecret: string, tenantId: string, file: string, exp: number) =>
  createHmac("sha256", tenantHashKey(hashSecret, tenantId))
    .update(`member-photo:${tenantId}/${file}:${exp}`)
    .digest("base64url")
    .slice(0, 32);

/** The signed path of a member's photo (relative to the API origin). */
export function photoPath(
  hashSecret: string,
  tenantId: string,
  userId: string,
  sha: string,
  nowMs = Date.now(),
): string {
  const exp = Math.ceil((Math.floor(nowMs / 1000) + PHOTO_URL_TTL_S) / PHOTO_URL_STEP_S) * PHOTO_URL_STEP_S;
  const file = `${userId}.${sha}.jpg`;
  return `/photo/m/${tenantId}/${file}?e=${exp}&s=${sign(hashSecret, tenantId, file, exp)}`;
}

/** Verify a signed photo path's query (exported for the unit test). */
export function photoSigOk(
  hashSecret: string,
  tenantId: string,
  file: string,
  e: string | undefined,
  s: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (!e || !s || !/^\d{1,12}$/.test(e) || !/^[A-Za-z0-9_-]{32}$/.test(s)) return false;
  const exp = Number(e);
  const now = Math.floor(nowMs / 1000);
  if (exp <= now || exp > now + PHOTO_URL_TTL_S + PHOTO_URL_STEP_S) return false;
  const want = Buffer.from(sign(hashSecret, tenantId, file, exp));
  const got = Buffer.from(s);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** what lists hand out per member with a photo */
export interface PhotoRef {
  url: string;
  /** content address: the phone caches one file per sha (a new photo = a new sha) */
  sha: string;
  version: number;
}

/** Photo refs of the given members (one query, no image bytes). */
export async function photoRefs(
  q: Queryable,
  hashSecret: string,
  tenantId: string,
  userIds: readonly string[],
): Promise<Map<string, PhotoRef>> {
  const out = new Map<string, PhotoRef>();
  if (!userIds.length) return out;
  const r = await q.query(
    "select user_id, sha256, version from member_photo where tenant_id = $1 and user_id = any($2::uuid[])",
    [tenantId, userIds],
  );
  for (const row of r.rows)
    out.set(row.user_id, {
      url: photoPath(hashSecret, tenantId, row.user_id, row.sha256),
      sha: row.sha256,
      version: row.version,
    });
  return out;
}

export interface PhotoOut extends PhotoRef {
  source: "self" | "admin" | "import";
  /** the connector a photo was imported from */
  sourceRef: string | null;
  /** who set it when it was not the person: the admin's name (or e-mail) */
  setBy: { userId: string; name: string } | null;
  consentConfirmedAt: string | null;
  updatedAt: string;
}

async function photoOut(q: Queryable, hashSecret: string, tenantId: string, userId: string): Promise<PhotoOut | null> {
  const r = (
    await q.query(
      `select p.sha256, p.version, p.source, p.source_ref, p.set_by, p.consent_confirmed_at, p.updated_at, coalesce(u.display_name, u.email) as set_by_name
         from member_photo p left join app_user u on u.id = p.set_by where p.tenant_id = $1 and p.user_id = $2`,
      [tenantId, userId],
    )
  ).rows[0];
  if (!r) return null;
  return {
    url: photoPath(hashSecret, tenantId, userId, r.sha256),
    sha: r.sha256,
    version: r.version,
    source: r.source,
    sourceRef: r.source_ref ?? null,
    // the admin's name is visible to the member: it says who set their photo (member.read is not needed for that)
    setBy: r.set_by && r.set_by !== userId ? { userId: r.set_by, name: r.set_by_name ?? "" } : null,
    consentConfirmedAt: r.consent_confirmed_at ?? null,
    updatedAt: r.updated_at,
  };
}

// ---------- routes ----------

export interface PhotoDeps {
  db: Db;
  hashSecret: string;
  photoSources?: PhotoSourceResolver;
}

const userIdOf = (p: Principal) => (p.kind === "user" && p.actor.type === "user" ? p.actor.id : null);

function prepared(dataBase64: string): PreparedPhoto {
  try {
    return preparePhoto(Buffer.from(dataBase64, "base64"));
  } catch (e) {
    if (e instanceof PhotoError) fail(e.status, e.code, { message: e.message });
    throw e;
  }
}

export function registerPhotoRoutes(app: App, d: PhotoDeps, h: RouteHelpers) {
  const { db, hashSecret } = d;
  const { need, body, ctxOf } = h;

  /** the signed-in person (a user of this workspace; API keys and device keys have no profile) */
  const self = (c: Ctx) => {
    const p = need(c, "tenant.read");
    const userId = userIdOf(p);
    if (!userId)
      fail(403, "forbidden", { reason: "user_only", message: "Only a signed-in person has a profile photo." });
    return { p, userId: userId! };
  };
  /** an admin acting on a member of this workspace (an owner's photo only with member.manage_owner) */
  const adminOn = async (c: Ctx) => {
    const p = need(c, "member.manage");
    const userId = uuidParam(c, "userId");
    const m = await db.read(
      p.tenantId,
      async (q) =>
        (
          await q.query(
            "select m.role, u.email from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and m.user_id = $2",
            [p.tenantId, userId],
          )
        ).rows[0],
    );
    if (!m) fail(404, "not found");
    if (m.role === "owner" && userId !== userIdOf(p)) need(c, "member.manage_owner");
    return { p, userId, email: (m.email as string | null) ?? null };
  };

  async function save(
    c: Ctx,
    p: Principal,
    userId: string,
    photo: PreparedPhoto,
    how: { source: "self" | "admin" | "import"; sourceRef?: string },
  ) {
    const by = userIdOf(p);
    if (!by) fail(403, "forbidden", { reason: "user_only" });
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const consent = how.source === "self" ? null : new Date().toISOString();
      const r = await tx.q(
        `insert into member_photo (tenant_id, user_id, sha256, bytes, size, width, height, source, source_ref, set_by, consent_confirmed_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (tenant_id, user_id) do update set sha256 = excluded.sha256, bytes = excluded.bytes, size = excluded.size, width = excluded.width,
           height = excluded.height, source = excluded.source, source_ref = excluded.source_ref, set_by = excluded.set_by,
           consent_confirmed_at = excluded.consent_confirmed_at, version = member_photo.version + 1, updated_at = now()
         returning version`,
        [
          p.tenantId,
          userId,
          photo.sha,
          photo.bytes,
          photo.bytes.length,
          photo.width,
          photo.height,
          how.source,
          how.sourceRef ?? null,
          by,
          consent,
        ],
      );
      // no image data and no URL in the audit trail: who, whose, how, and the content address
      await tx.audit("member.photo_set", "membership", userId, {
        source: how.source,
        sourceRef: how.sourceRef ?? null,
        consentConfirmed: how.source !== "self",
        sha256: photo.sha,
        size: photo.bytes.length,
        version: r.rows[0].version,
      });
      return photoOut(tx.client, hashSecret, p.tenantId, userId);
    });
    return c.json({ userId, photo: out }, 201);
  }

  async function remove(c: Ctx, p: Principal, userId: string, by: "self" | "admin") {
    const n = await db.command(ctxOf(c, p), async (tx) => {
      const r = await tx.q("delete from member_photo where tenant_id = $1 and user_id = $2 returning source", [
        p.tenantId,
        userId,
      ]);
      if (r.rowCount) await tx.audit("member.photo_removed", "membership", userId, { by, source: r.rows[0].source });
      return r.rowCount ?? 0;
    });
    if (!n) fail(404, "not found");
    return c.json({ userId, photo: null, deleted: true });
  }

  const limits = { maxBytes: PHOTO_MAX_INPUT_BYTES, side: PHOTO_SIDE, contentType: "image/png" };

  app.get("/api/me/photo", async (c) => {
    const { p, userId } = self(c);
    const photo = await db.read(p.tenantId, (q) => photoOut(q, hashSecret, p.tenantId, userId));
    return c.json({ userId, photo, limits });
  });
  app.put("/api/me/photo", async (c) => {
    const { p, userId } = self(c);
    const b = await body(c, PhotoBody);
    return save(c, p, userId, prepared(b.dataBase64), { source: "self" });
  });
  app.delete("/api/me/photo", async (c) => {
    const { p, userId } = self(c);
    return remove(c, p, userId, "self");
  });

  app.put("/api/members/:userId/photo", async (c) => {
    const { p, userId } = await adminOn(c);
    const b = await body(c, MemberPhotoBody);
    return save(c, p, userId, prepared(b.dataBase64), { source: userId === userIdOf(p) ? "self" : "admin" });
  });
  app.delete("/api/members/:userId/photo", async (c) => {
    const { p, userId } = await adminOn(c);
    return remove(c, p, userId, userId === userIdOf(p) ? "self" : "admin");
  });

  /** the connector photo sources this workspace has (empty until a Microsoft 365 / Google Workspace connection exists) */
  app.get("/api/photo-sources", async (c) => {
    const p = need(c, "member.manage");
    const sources = await resolvePhotoSources(d.photoSources, p.tenantId);
    return c.json({ sources: sources.map((s) => ({ id: s.id, label: s.label })) });
  });

  app.post("/api/members/:userId/photo/import", async (c) => {
    const { p, userId, email } = await adminOn(c);
    const b = await body(c, PhotoImportBody);
    const src = (await resolvePhotoSources(d.photoSources, p.tenantId)).find((s) => s.id === b.source);
    if (!src) fail(404, "not found", { reason: "no_source", message: "This photo source is not connected." });
    const has = await db.read(
      p.tenantId,
      async (q) =>
        (await q.query("select 1 from member_photo where tenant_id = $1 and user_id = $2", [p.tenantId, userId]))
          .rowCount,
    );
    // only for members without a photo: an import never replaces a photo the person (or an admin) chose
    if (has)
      fail(409, "photo_exists", {
        message: "This member already has a photo; import is only for members without one.",
      });
    if (!email)
      fail(404, "not found", { reason: "no_photo_in_source", message: `No photo for this member in ${src!.label}.` });
    const found = (await src!.listPhotos([email!])).get(email!.toLowerCase());
    if (!found)
      fail(404, "not found", { reason: "no_photo_in_source", message: `No photo for this member in ${src!.label}.` });
    let photo: PreparedPhoto;
    try {
      photo = preparePhoto(found!.bytes);
    } catch (e) {
      if (e instanceof PhotoError)
        fail(422, "photo_unusable", { message: `The photo from ${src!.label} cannot be used: ${e.message}` });
      throw e;
    }
    return save(c, p, userId, photo!, { source: "import", sourceRef: src!.id });
  });
}

/** GET /photo/m/<tenant>/<user>.<sha>.jpg?e=<expiry>&s=<signature>: members of the workspace only (signed, short-lived). */
export function registerPhotoFiles(app: App, db: Db, hashSecret: string) {
  app.get("/photo/m/:tenant/:file", async (c) => {
    const tenant = c.req.param("tenant").toLowerCase();
    const file = c.req.param("file").toLowerCase();
    const m = /^([0-9a-f-]{36})\.([0-9a-f]{64})\.jpg$/.exec(file);
    if (!UUID.test(tenant) || !m || !UUID.test(m[1]!)) return c.notFound();
    if (!photoSigOk(hashSecret, tenant, file, c.req.query("e"), c.req.query("s")))
      return c.json({ error: "not found" }, 404);
    const row = (
      await db.read(tenant, (q) =>
        q.query("select bytes from member_photo where tenant_id = $1 and user_id = $2 and sha256 = $3", [
          tenant,
          m[1],
          m[2],
        ]),
      )
    ).rows[0];
    if (!row) return c.json({ error: "not found" }, 404);
    const left = Math.max(0, Math.min(PHOTO_URL_STEP_S, Number(c.req.query("e")) - Math.floor(Date.now() / 1000)));
    return c.body(new Uint8Array(row.bytes as Buffer), 200, {
      "content-type": "image/jpeg",
      "cache-control": `private, max-age=${left}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
    });
  });
}

/** member.manage on the principal (lists show the admin actions) */
export const mayManagePhotos = (p: Principal) => can(p, "member.manage").allow;
