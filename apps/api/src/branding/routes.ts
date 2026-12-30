// @relation(US-124, scope=file)
// Customer branding: the workspace logo (light + optional dark variant), an optional accent colour, and
// a per-event override logo. The console uploads; the phone receives the effective branding through the sync
// contract (1.5, sync.event_v.branding) and downloads the PNG once per sha; mails and public pages sent in the
// customer's name put the logo in their header (absolute URL, alt = company name); leadfair stays a small mark.
//
// Uploads: SVG (sanitised to an allowlist, svg.ts) or PNG (decoded, trimmed to the visible pixels and re-encoded
// without metadata, png.ts), each at most 512 KB. An SVG comes with a PNG raster of itself (the console draws it;
// the phone and mail clients cannot show SVG), and an optional trim box (the console measures the visible content).
// Each variant must stay legible on the backgrounds it is shown on (light variant on the light themes, dark variant
// on the dark ones; logo-contrast rule below). Without a dark variant the dark themes show the light logo on a
// white plate.
//
// Files are content-addressed per tenant (brand_asset, sha256) and public: GET /brand/c/<tenant>/<sha>.<ext> reads
// them under that tenant's RLS context, so another tenant's sha answers 404. Immutable cache headers, the same URL for
// every viewer, no query string honoured, no access log line (the request log covers /api and /v1 only): nothing can
// work as a tracking pixel.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Db, Queryable } from "@leadfair/db";
import { inEventScope, visibleEvents } from "@leadfair/policy";
import { tokens, type ThemeMode } from "@leadfair/design-tokens";
import { ACCENT_RE, accentGate, isDarkMode } from "@leadfair/design-tokens/accent";
import * as repo from "../repo.ts";
import { fail, UUID, uuidParam, type App, type RouteHelpers, type Ctx } from "../http/index.ts";
import { brandAssetBase } from "./assets.ts";
import { decodePng, encodePng, isPng, legibleShare, PngError, trim, type Image } from "./png.ts";
import { sanitizeSvg, SVG_MAX_BYTES, SvgError } from "./svg.ts";

export const LOGO_MAX_BYTES = SVG_MAX_BYTES;
/** a PNG (or an SVG's raster) must be at least this high after trimming: 2x the 40 dp phone header */
export const LOGO_MIN_PNG_HEIGHT = 80;
/** share of the visible logo pixels that must reach 3:1 (WCAG 1.4.11 graphics) on each background */
export const LOGO_MIN_LEGIBLE_SHARE = 0.5;
/** request body cap of the upload routes (4 files of 512 KB as base64 plus JSON) */
export const BODY_LIMIT_LOGO = 4 * 1024 * 1024;

const b64 = (max: number) =>
  z
    .string()
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .max(Math.ceil((max * 4) / 3) + 4);
const TrimBox = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    w: z.number().positive().finite(),
    h: z.number().positive().finite(),
  })
  .strict();
const LogoVariant = z
  .object({
    contentType: z.enum(["image/svg+xml", "image/png"]),
    dataBase64: b64(LOGO_MAX_BYTES),
    /** for an SVG: a PNG raster of it (the console draws one), used by the phone and in mails */
    rasterBase64: b64(LOGO_MAX_BYTES).optional(),
    /** for an SVG: the visible content's bounding box in viewBox units (the console measures it) */
    trim: TrimBox.optional(),
  })
  .strict();
/** POST /api/branding/logo, POST /api/events/:id/branding/logo */
export const BrandLogoBody = z.object({ light: LogoVariant, dark: LogoVariant.nullable().optional() }).strict();
/** PUT /api/branding/accent */
export const BrandAccentBody = z.object({ accent: z.string().regex(ACCENT_RE).nullable() }).strict();

const MODES = Object.keys(tokens.color) as ThemeMode[];
/** themes with a dark page background: they show the dark variant (or the light one on a white plate) */
export const DARK_THEMES: ThemeMode[] = MODES.filter(isDarkMode);
const LIGHT_THEMES: ThemeMode[] = MODES.filter((m) => !DARK_THEMES.includes(m));
/** backgrounds a logo sits on in a theme: the page (phone header, console sidebar) and the surface (visitor screen, sign-in card) */
const backgrounds = (m: ThemeMode) => {
  const c = tokens.color[m] as Record<string, string>;
  return [c.bg!, c.surface!];
};

interface Stored {
  sha: string;
  type: "image/svg+xml" | "image/png";
  bytes: Buffer;
  width: number;
  height: number;
}
type StoredPng = Stored & { img: Image };
interface Prepared {
  display: Stored;
  png: StoredPng;
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function preparePng(raw: Buffer, what: string): StoredPng {
  // an empty file (e.g. base64 that decodes to no bytes) is not "too large": a 400 rule (422 on /v1), not 413
  if (!raw.length) fail(400, "logo_empty_file", { message: `${what}: the file is empty` });
  if (raw.length > LOGO_MAX_BYTES)
    fail(413, "logo_too_large", { message: `${what}: at most 512 KB`, limit: LOGO_MAX_BYTES });
  if (!isPng(raw)) fail(400, "logo_type", { message: `${what}: the file is not a PNG` });
  let img;
  try {
    img = decodePng(raw);
  } catch (e) {
    fail(400, "logo_unreadable", {
      message: `${what}: ${e instanceof PngError ? e.message : "the PNG cannot be read"}`,
    });
  }
  const t = trim(img!);
  if (!t) fail(422, "logo_empty", { message: `${what}: the image has no visible content` });
  if (t!.height < LOGO_MIN_PNG_HEIGHT)
    fail(422, "logo_too_small", {
      message: `${what}: the logo must be at least ${LOGO_MIN_PNG_HEIGHT} px high once its empty margins are trimmed (it is ${t!.height} px)`,
      min: LOGO_MIN_PNG_HEIGHT,
    });
  const bytes = encodePng(t!);
  if (bytes.length > LOGO_MAX_BYTES)
    fail(413, "logo_too_large", { message: `${what}: at most 512 KB after trimming`, limit: LOGO_MAX_BYTES });
  return { sha: sha256(bytes), type: "image/png", bytes, width: t!.width, height: t!.height, img: t! };
}

/** the variant's legibility on every background of the themes it is shown in */
function checkContrast(png: StoredPng, variant: "light" | "dark") {
  const themes = variant === "light" ? LIGHT_THEMES : DARK_THEMES;
  for (const m of themes) {
    for (const bg of backgrounds(m)) {
      const share = legibleShare(png.img, bg);
      if (share < LOGO_MIN_LEGIBLE_SHARE)
        fail(422, "logo_contrast", {
          variant,
          theme: m,
          background: bg,
          share: Math.round(share * 100) / 100,
          message:
            variant === "light"
              ? `The logo is too light for the light themes (${m}: only ${Math.round(share * 100)} % of it reaches 3:1 on ${bg}). Upload a darker logo, or one with its own background.`
              : `The dark variant is too dark for the dark themes (${m}: only ${Math.round(share * 100)} % of it reaches 3:1 on ${bg}). Upload a lighter variant, or leave it out: the dark themes then show the light logo on a white plate.`,
        });
    }
  }
}

function prepareVariant(v: z.infer<typeof LogoVariant>, variant: "light" | "dark"): Prepared {
  const raw = Buffer.from(v.dataBase64, "base64");
  if (!raw.length) fail(400, "logo_empty_file", { message: `${variant}: the file is empty` });
  if (raw.length > LOGO_MAX_BYTES)
    fail(413, "logo_too_large", { message: `${variant}: at most 512 KB`, limit: LOGO_MAX_BYTES });
  if (v.contentType === "image/png") {
    if (v.rasterBase64 || v.trim) fail(400, "logo_fields", { message: "rasterBase64 and trim are for SVG logos only" });
    const png = preparePng(raw, variant);
    checkContrast(png, variant);
    return { display: png, png };
  }
  let clean;
  try {
    clean = sanitizeSvg(raw, v.trim ?? null);
  } catch (e) {
    fail(400, "logo_svg", { message: `${variant}: ${e instanceof SvgError ? e.message : "the SVG cannot be read"}` });
  }
  if (!v.rasterBase64)
    fail(400, "logo_raster_missing", {
      message: `${variant}: an SVG logo needs a PNG raster of itself (rasterBase64) for the phone and the mails; the console makes it`,
    });
  const png = preparePng(Buffer.from(v.rasterBase64!, "base64"), `${variant} raster`);
  // the raster must show the same picture: aspect ratio within 5 %
  const a = clean!.width / clean!.height,
    b = png.width / png.height;
  if (Math.abs(a - b) / a > 0.05)
    fail(422, "logo_raster_mismatch", {
      message: `${variant}: the PNG raster does not have the SVG's proportions (${clean!.width}:${clean!.height})`,
    });
  checkContrast(png, variant);
  const bytes = Buffer.from(clean!.svg, "utf8");
  return {
    display: { sha: sha256(bytes), type: "image/svg+xml", bytes, width: clean!.width, height: clean!.height },
    png,
  };
}

// ---------- reading ----------

export interface LogoFile {
  url: string;
  type: string;
  width: number;
  height: number;
}
export interface LogoOut {
  light: LogoFile & { png: LogoFile };
  dark: (LogoFile & { png: LogoFile }) | null;
  version: number;
  updatedAt: string;
}

const ext = (type: string) => (type === "image/svg+xml" ? "svg" : "png");
/** the path of a brand file, under /brand (relative to the API origin) */
export const brandPath = (tenantId: string, sha: string, type: string) => `/brand/c/${tenantId}/${sha}.${ext(type)}`;

async function logoRow(q: Queryable, tenantId: string, eventId: string | null, exact: boolean) {
  const r = await q.query(
    `select b.event_id, b.version, b.updated_at, b.light, b.light_png, b.dark, b.dark_png
       from brand_logo b where b.tenant_id = $1 and ${exact ? "b.event_id is not distinct from $2::uuid" : "(b.event_id = $2::uuid or b.event_id is null)"}
      order by b.event_id is null limit 1`,
    [tenantId, eventId],
  );
  return r.rows[0] ?? null;
}

async function logoOut(q: Queryable, tenantId: string, row: Record<string, any> | null): Promise<LogoOut | null> {
  if (!row) return null;
  const shas = [row.light, row.light_png, row.dark, row.dark_png].filter(Boolean);
  const files = new Map<string, LogoFile>();
  for (const a of (
    await q.query(
      "select sha256, content_type, width, height from brand_asset where tenant_id = $1 and sha256 = any($2::text[])",
      [tenantId, shas],
    )
  ).rows)
    files.set(a.sha256, {
      url: brandPath(tenantId, a.sha256, a.content_type),
      type: a.content_type,
      width: a.width,
      height: a.height,
    });
  const v = (d: string, p: string) => ({ ...files.get(d)!, png: files.get(p)! });
  return {
    light: v(row.light, row.light_png),
    dark: row.dark ? v(row.dark, row.dark_png) : null,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

/** The effective logo of an event (its override, else the workspace logo), or the workspace logo (eventId null). */
export async function effectiveLogo(q: Queryable, tenantId: string, eventId: string | null): Promise<LogoOut | null> {
  return logoOut(q, tenantId, await logoRow(q, tenantId, eventId, false));
}

export interface BrandHeader {
  company: string;
  /** absolute URL of the PNG (mails) */
  pngUrl: string;
  /** same-origin path of the display file (pages: SVG when uploaded) */
  pagePath: string;
  width: number;
  height: number;
}
/** For mails and pages sent in the customer's name: the logo (light variant) or null (no customer logo). */
export async function brandHeader(
  q: Queryable,
  tenantId: string,
  eventId: string | null,
  company: string,
  base = brandAssetBase(),
): Promise<BrandHeader | null> {
  const l = await effectiveLogo(q, tenantId, eventId);
  if (!l) return null;
  return {
    company,
    pngUrl: `${base}${l.light.png.url.replace(/^\/brand/, "")}`,
    pagePath: l.light.url,
    width: l.light.width,
    height: l.light.height,
  };
}

const escAttr = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
/** fit into height h and at most maxW wide */
const fit = (w: number, hgt: number, h: number, maxW: number) => {
  let height = h,
    width = Math.round((w * h) / hgt);
  if (width > maxW) {
    width = maxW;
    height = Math.max(1, Math.round((hgt * maxW) / w));
  }
  return { width, height };
};
/** <img> for a mail header: absolute PNG URL, alt = company name, no query, the same for every recipient */
export function mailHeaderImg(b: BrandHeader, h = 40): string {
  const s = fit(b.width, b.height, h, 220);
  return `<img src="${escAttr(b.pngUrl)}" width="${s.width}" height="${s.height}" alt="${escAttr(b.company)}" style="display:block;border:0;outline:none;text-decoration:none;width:${s.width}px;height:${s.height}px">`;
}
/** <img> for a public page header (same origin; the page CSP allows img-src 'self') */
export function pageHeaderImg(b: BrandHeader, h = 48): string {
  const s = fit(b.width, b.height, h, 260);
  return `<img class="lc-cust" src="${escAttr(b.pagePath)}" width="${s.width}" height="${s.height}" alt="${escAttr(b.company)}">`;
}

/** The workspace accent with the per-theme gate (applied where ok; the failures say why not). */
export function accentOut(accent: string | null) {
  if (!accent) return null;
  const g = accentGate(accent);
  return {
    color: accent,
    themes: Object.fromEntries(Object.entries(g).map(([m, r]) => [m, { ok: r.ok, failures: r.failures }])),
  };
}

/** Branding of a workspace for the console shell and the sign-in steps (/api/me): logo files + accent. */
export async function workspaceBrand(q: Queryable, tenantId: string) {
  const logo = await effectiveLogo(q, tenantId, null);
  const s = (await q.query("select accent from brand_setting where tenant_id = $1", [tenantId])).rows[0];
  if (!logo && !s?.accent) return null;
  return { logo, accent: accentOut(s?.accent ?? null) };
}

// ---------- routes ----------

export function registerBrandingRoutes(app: App, d: { db: Db }, h: RouteHelpers) {
  const { db } = d;
  const { need, body, ctxOf } = h;

  /** workspace-wide branding: event.update without event scopes (owners, admins, unscoped event managers) */
  const workspaceEditor = (c: Ctx) => {
    const p = need(c, "event.update");
    if (visibleEvents(p) !== null)
      fail(403, "forbidden", {
        reason: "workspace_wide_only",
        message:
          "Only owners, admins and event managers of all events change the workspace logo; set an event logo instead.",
      });
    return p;
  };
  const managedEvent = async (c: Ctx) => {
    const p = need(c, "event.update");
    const id = uuidParam(c, "id");
    if (!inEventScope(p, id)) fail(404, "not found");
    const ev = await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, id));
    if (!ev) fail(404, "not found");
    return { p, eventId: id };
  };

  app.get("/api/branding", async (c) => {
    const p = need(c, "event.update");
    const scope = visibleEvents(p);
    const out = await db.read(p.tenantId, async (q) => {
      const company = (await q.query("select name from tenant where id = $1", [p.tenantId])).rows[0]?.name as string;
      const workspace = await effectiveLogo(q, p.tenantId, null);
      const s = (await q.query("select accent, version from brand_setting where tenant_id = $1", [p.tenantId])).rows[0];
      const evs = (
        await q.query(
          "select b.event_id, e.name from brand_logo b join event e on e.tenant_id = b.tenant_id and e.id = b.event_id where b.tenant_id = $1 and b.event_id is not null and e.deleted_at is null and ($2::uuid[] is null or b.event_id = any($2::uuid[])) order by e.name",
          [p.tenantId, scope],
        )
      ).rows;
      const events = [];
      for (const e of evs)
        events.push({
          eventId: e.event_id as string,
          name: e.name as string,
          logo: await logoOut(q, p.tenantId, await logoRow(q, p.tenantId, e.event_id, true)),
        });
      return { company, workspace, accent: accentOut(s?.accent ?? null), events };
    });
    return c.json({
      ...out,
      canEditWorkspace: scope === null,
      limits: { maxBytes: LOGO_MAX_BYTES, minPngHeight: LOGO_MIN_PNG_HEIGHT, minLegibleShare: LOGO_MIN_LEGIBLE_SHARE },
      darkThemes: DARK_THEMES,
    });
  });

  async function saveLogo(c: Ctx, p: ReturnType<typeof need>, eventId: string | null) {
    const b = await body(c, BrandLogoBody);
    const light = prepareVariant(b.light, "light");
    const dark = b.dark ? prepareVariant(b.dark, "dark") : null;
    const files = [light.display, light.png, ...(dark ? [dark.display, dark.png] : [])];
    const out = await db.command(ctxOf(c, p), async (tx) => {
      for (const f of files)
        await tx.q(
          "insert into brand_asset (tenant_id, sha256, content_type, bytes, size, width, height, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict do nothing",
          [p.tenantId, f.sha, f.type, f.bytes, f.bytes.length, f.width, f.height, p.ref.slice(0, 200)],
        );
      const cur = (
        await tx.q(
          "select id, version from brand_logo where tenant_id = $1 and event_id is not distinct from $2::uuid for update",
          [p.tenantId, eventId],
        )
      ).rows[0];
      const vals = [
        light.display.sha,
        light.png.sha,
        dark?.display.sha ?? null,
        dark?.png.sha ?? null,
        p.ref.slice(0, 200),
      ];
      if (cur)
        await tx.q(
          "update brand_logo set light = $3, light_png = $4, dark = $5, dark_png = $6, updated_by = $7, version = version + 1, updated_at = now() where tenant_id = $1 and id = $2",
          [p.tenantId, cur.id, ...vals],
        );
      else
        await tx.q(
          "insert into brand_logo (tenant_id, event_id, light, light_png, dark, dark_png, updated_by) values ($1, $2, $3, $4, $5, $6, $7)",
          [p.tenantId, eventId, ...vals],
        );
      await tx.audit("branding.logo_set", eventId ? "event" : "tenant", eventId ?? p.tenantId, {
        scope: eventId ? "event" : "workspace",
        light: {
          type: light.display.type,
          sha256: light.display.sha,
          size: light.display.bytes.length,
          png: light.png.sha,
        },
        dark: dark
          ? { type: dark.display.type, sha256: dark.display.sha, size: dark.display.bytes.length, png: dark.png.sha }
          : null,
      });
      return logoOut(tx.client, p.tenantId, await logoRow(tx.client, p.tenantId, eventId, true));
    });
    return c.json({ scope: eventId ? "event" : "workspace", eventId, logo: out }, 201);
  }

  async function removeLogo(c: Ctx, p: ReturnType<typeof need>, eventId: string | null) {
    const n = await db.command(ctxOf(c, p), async (tx) => {
      const r = await tx.q("delete from brand_logo where tenant_id = $1 and event_id is not distinct from $2::uuid", [
        p.tenantId,
        eventId,
      ]);
      if (r.rowCount)
        await tx.audit("branding.logo_removed", eventId ? "event" : "tenant", eventId ?? p.tenantId, {
          scope: eventId ? "event" : "workspace",
        });
      return r.rowCount ?? 0;
    });
    if (!n) fail(404, "not found");
    return c.json({ scope: eventId ? "event" : "workspace", eventId, deleted: true });
  }

  app.post("/api/branding/logo", async (c) => saveLogo(c, workspaceEditor(c), null));
  app.delete("/api/branding/logo", async (c) => removeLogo(c, workspaceEditor(c), null));
  app.post("/api/events/:id/branding/logo", async (c) => {
    const { p, eventId } = await managedEvent(c);
    return saveLogo(c, p, eventId);
  });
  app.delete("/api/events/:id/branding/logo", async (c) => {
    const { p, eventId } = await managedEvent(c);
    return removeLogo(c, p, eventId);
  });

  app.put("/api/branding/accent", async (c) => {
    const p = workspaceEditor(c);
    const b = await body(c, BrandAccentBody);
    const accent = b.accent ? b.accent.toUpperCase() : null;
    const gate = accentOut(accent);
    await db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        `insert into brand_setting (tenant_id, accent, updated_by) values ($1, $2, $3)
         on conflict (tenant_id) do update set accent = excluded.accent, updated_by = excluded.updated_by, version = brand_setting.version + 1, updated_at = now()`,
        [p.tenantId, accent, p.ref.slice(0, 200)],
      );
      await tx.audit("branding.accent_set", "tenant", p.tenantId, {
        accent,
        appliedIn: gate
          ? Object.entries(gate.themes)
              .filter(([, r]) => r.ok)
              .map(([m]) => m)
          : [],
      });
    });
    return c.json({ accent: gate });
  });
}

/** GET /brand/c/<tenant>/<sha>.<svg|png>: public, tenant-scoped, immutable. */
export function registerBrandFiles(app: App, db: Db) {
  app.get("/brand/c/:tenant/:file", async (c) => {
    const tenant = c.req.param("tenant");
    const m = /^([0-9a-f]{64})\.(svg|png)$/.exec(c.req.param("file"));
    if (!UUID.test(tenant) || !m) return c.notFound();
    const type = m[2] === "svg" ? "image/svg+xml" : "image/png";
    const row = (
      await db.read(tenant.toLowerCase(), (q) =>
        q.query("select bytes from brand_asset where tenant_id = $1 and sha256 = $2 and content_type = $3", [
          tenant.toLowerCase(),
          m[1],
          type,
        ]),
      )
    ).rows[0];
    if (!row) return c.notFound();
    return c.body(new Uint8Array(row.bytes as Buffer), 200, {
      "content-type": type,
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      // an SVG opened directly runs no script and loads nothing
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "cross-origin-resource-policy": "cross-origin",
      "referrer-policy": "no-referrer",
    });
  });
}
