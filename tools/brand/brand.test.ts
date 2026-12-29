// Brand assets (docs/design/brand.md): every configured icon file exists with the size the platform needs,
// configs point only at generated files, and the SVG sources are fresh (node tools/brand/build.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tokens } from "../../packages/design-tokens/dist/tokens.ts";
import { BRAND_FILES, MAIL_LOGO } from "../../apps/api/src/branding/assets.ts";
import { API_BRAND_FILES, RASTERS, SVGS } from "./assets.ts";
import { pngSize } from "./png.ts";

const ROOT = join(import.meta.dirname, "../..");
const size = (file: string) => pngSize(readFileSync(join(ROOT, file)));
const raster = (file: string) => {
  const r = RASTERS.find((x) => x.file === file);
  assert.ok(r, `${file} is not a generated brand raster`);
  return r;
};

test("brand: every raster exists with its manifest size; opaque ones have no alpha channel (iOS)", () => {
  for (const r of RASTERS) {
    assert.ok(existsSync(join(ROOT, r.file)), `${r.file} missing`);
    const s = size(r.file);
    assert.deepEqual([s.w, s.h], [r.w, r.h], r.file);
    assert.equal(s.colorType, r.background ? 2 : 6, `${r.file}: colour type ${s.colorType}`);
  }
});

test("brand: SVG sources and the console SVG favicon are rebuilt from the geometry and tokens", () => {
  execFileSync(process.execPath, [join(ROOT, "tools/brand/build.ts"), "--check"], { stdio: "pipe" });
  for (const f of Object.keys(SVGS))
    assert.match(readFileSync(join(ROOT, f), "utf8"), /^<svg [^>]*aria-label="leadfair"/, f);
});

test("brand: app.json icon, adaptive icon, splash and notification icon point at generated files of the right size", () => {
  const app = JSON.parse(readFileSync(join(ROOT, "apps/mobile/app.json"), "utf8")).expo;
  const at = (p: string) => join("apps/mobile", p).replace(/\\/g, "/");
  const sq = (p: string, px: number) => {
    const r = raster(at(p));
    assert.deepEqual([r.w, r.h], [px, px], p);
  };
  sq(app.icon, 1024);
  sq(app.ios.icon, 1024);
  assert.equal(raster(at(app.ios.icon)).background !== undefined, true, "iOS icon must be opaque");
  sq(app.android.adaptiveIcon.foregroundImage, 1024);
  sq(app.android.adaptiveIcon.monochromeImage, 1024);
  assert.equal(app.android.adaptiveIcon.backgroundColor, tokens.brand.iconBg);
  const plugin = (name: string) =>
    (app.plugins as unknown[]).find((p) => Array.isArray(p) && p[0] === name) as
      [string, Record<string, any>] | undefined;
  const splash = plugin("expo-splash-screen")?.[1];
  assert.ok(splash, "expo-splash-screen configured");
  sq(splash.image, 1024);
  sq(splash.dark.image, 1024);
  assert.equal(splash.backgroundColor, tokens.brand.iconBg);
  assert.equal(splash.dark.backgroundColor, tokens.brand.night);
  const notif = plugin("expo-notifications")?.[1];
  assert.ok(notif, "expo-notifications icon configured");
  sq(notif.icon, 96);
  assert.equal(raster(at(notif.icon)).colors.ink, tokens.brand.onDark, "notification icon is a white silhouette");
  assert.equal(notif.color, tokens.brand.ink);
});

test("brand: console index.html links the SVG favicon, PNG fallbacks and the apple-touch-icon", () => {
  const html = readFileSync(join(ROOT, "apps/console/index.html"), "utf8");
  const links = [...html.matchAll(/<link rel="(icon|apple-touch-icon)" href="\/([^"]+)"([^>]*)>/g)].map((m) => {
    const sz = /sizes="(\d+)x(\d+)"/.exec(m[3]!);
    return [m[0], m[1], m[2], sz?.[1], sz?.[2]] as const;
  });
  assert.ok(
    links.some((m) => m[2] === "favicon.svg"),
    "SVG favicon",
  );
  assert.ok(
    links.some((m) => m[1] === "apple-touch-icon" && m[3] === "180"),
    "apple-touch-icon 180",
  );
  for (const m of links) {
    const file = `apps/console/public/${m[2]}`;
    assert.ok(existsSync(join(ROOT, file)), file);
    if (m[3]) assert.deepEqual([size(file).w, size(file).h], [Number(m[3]), Number(m[4])], file);
  }
  assert.doesNotMatch(html, /href="data:,"/);
});

test("brand: the API serves exactly the manifest's mail files; the mail logo's shown size keeps the PNG's ratio", () => {
  assert.deepEqual(Object.keys(BRAND_FILES).sort(), [...API_BRAND_FILES].sort());
  for (const [name, f] of Object.entries(BRAND_FILES))
    assert.ok(existsSync(join(ROOT, "packages/design-tokens/brand", f.path)), name);
  const r = raster(`packages/design-tokens/brand/png/${MAIL_LOGO.file}`);
  assert.equal(r.h, MAIL_LOGO.height * 3);
  assert.ok(Math.abs(r.w / 3 - MAIL_LOGO.width) < 1, `${r.w / 3} vs ${MAIL_LOGO.width}`);
});
