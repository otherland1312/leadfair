import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { checkContrast, contrast, loadTokens, themeParity, PKG } from "./lib.ts";

// @relation(REQ-NF-022, scope=range_start)
test("every component text/background pair meets WCAG AA in light and dark", () => {
  const failed = checkContrast().filter((r) => !r.pass);
  assert.deepEqual(
    failed.map((r) => `[${r.theme}] ${r.fg} on ${r.bg} = ${r.ratio.toFixed(2)} (min ${r.min})`),
    [],
  );
});
// @relation(REQ-NF-022, scope=range_end)

// @relation(REQ-NF-022, scope=range_start)
test("contrast maths matches WCAG reference values", () => {
  assert.equal(contrast("#000000", "#FFFFFF").toFixed(2), "21.00");
  assert.equal(contrast("#767676", "#FFFFFF").toFixed(2), "4.54");
  assert.equal(contrast("#FFFFFF", "#FFFFFF"), 1);
});
// @relation(REQ-NF-022, scope=range_end)

test("light and dark themes define the same colour roles", () => {
  assert.deepEqual(themeParity(), []);
});

// @relation(REQ-NF-021, scope=range_start)
test("touch targets suit booth use (min >= 48, hero >= 72)", () => {
  const t = Object.fromEntries(
    loadTokens()
      .filter((x) => x.path[0] === "touch")
      .map((x) => [x.path[1], (x.value as { value: number }).value]),
  );
  assert.ok(t.min! >= 48 && t.booth! >= t.min! && t.hero! >= 72, JSON.stringify(t));
});
// @relation(REQ-NF-021, scope=range_end)

test("dist outputs and preview.html are rebuilt from tokens.json (single source)", () => {
  execFileSync(process.execPath, ["--experimental-strip-types", join(PKG, "src/build.ts"), "--check"], {
    stdio: "pipe",
  });
});

test("XG-AX-4: the contrast theme exists, has every role, and reaches 7:1 for all text pairs", () => {
  const r = checkContrast().filter((x) => x.theme === "contrast");
  assert.ok(r.length > 0, "contrast theme missing");
  const text = r.filter((x) => x.level !== "ui");
  assert.deepEqual(
    text.filter((x) => x.ratio < 7).map((x) => `${x.fg}/${x.bg}=${x.ratio.toFixed(2)}`),
    [],
  );
});

test("XG-AX-4: booth-critical pairs (status, toast, consent, visitor, rating) are at 7:1 in every theme", () => {
  const booth = checkContrast().filter((x) => x.level === "booth");
  assert.ok(booth.length >= 20, `only ${booth.length} booth pairs`);
  assert.deepEqual(
    booth.filter((x) => x.ratio < 7).map((x) => `[${x.theme}] ${x.fg}/${x.bg}`),
    [],
  );
});

test("XG-VA-2/VA-3: four type roles per app (body >= 17 phone, >= 15 console); rhythm on the 4 px grid", async () => {
  const { tokens } = await import("../dist/tokens.ts");
  assert.deepEqual(Object.keys(tokens.type.phone), ["title", "body", "support", "caption"]);
  assert.deepEqual(Object.keys(tokens.type.console), ["title", "section", "body", "caption"]);
  assert.ok(tokens.type.phone.body >= 17 && tokens.type.console.body >= 15);
  for (const [k, v] of Object.entries(tokens.rhythm)) assert.equal((v as number) % 4, 0, `rhythm.${k}`);
  for (const [k, v] of Object.entries(tokens.space)) assert.equal((v as number) % 4, 0, `space.${k}`);
});

test("feel tokens: fixed timing values (app logic and tests read these)", async () => {
  const { tokens } = await import("../dist/tokens.ts");
  assert.equal(tokens.timing.lookupTimeout, 1500);
  assert.equal(tokens.timing.offlineDebounce, 3000);
  assert.equal(tokens.timing.stackUndo, 60000);
  assert.equal(tokens.motion.duration.undoWindow, 5000);
  assert.ok(tokens.font.size.visitor >= 18, "visitor body >= 18 px (XG-CL-7)");
  assert.ok(tokens.touch.booth >= 56);
});

// ---- stylized themes (switch themes in settings, less generic looks) ------------------------------------
const STYLIZED = ["editorial", "fair", "nocturne", "nordic", "studio", "studio-dark"] as const;
/** One per look: studio-dark shares Studio's shape and type on purpose (same skin, dark colours). */
const LOOKS = ["editorial", "fair", "nocturne", "nordic", "studio"] as const;

test("XG-VA-1 the stylized themes are pure token sets with every role, AA text and 7:1 booth pairs (rating, camera, status)", () => {
  const r = checkContrast();
  for (const m of STYLIZED) {
    const mine = r.filter((x) => x.theme === m);
    assert.ok(mine.length > 0, `${m} missing`);
    assert.deepEqual(
      mine.filter((x) => !x.pass).map((x) => `${x.fg}/${x.bg}=${x.ratio.toFixed(2)}`),
      [],
      m,
    );
    for (const p of [
      "on-rating-selected/rating-selected",
      "on-camera/camera",
      "on-camera/scrim",
      "accent/camera",
      "rating-idle/surface",
    ])
      assert.ok(
        mine.some((x) => `${x.fg}/${x.bg}` === p && x.pass),
        `${m}: ${p}`,
      );
  }
});

test("XG-VA-1 skins only override base paths and use bundled faces; theme() merges them, base themes stay system-font", async () => {
  const { theme, tokens } = await import("../dist/tokens.ts");
  const { existsSync } = await import("node:fs");
  for (const m of STYLIZED) {
    const t = theme(m);
    for (const f of Object.values(t.font.face))
      if (f !== "system") assert.ok(existsSync(join(PKG, "fonts", `${f}.ttf`)), `${m}: ${f}.ttf`);
    assert.deepEqual(Object.keys(t.radius), Object.keys(tokens.radius), `${m} radius keys`);
    assert.deepEqual(Object.keys(t.type.phone), ["title", "body", "support", "caption"]);
    assert.ok(t.type.phone.body >= 17, `${m} body >= 17`);
  }
  for (const m of ["light", "dark", "contrast"] as const) {
    assert.equal(theme(m).font.face.regular, "system");
    assert.equal(theme(m).radius.md, tokens.radius.md);
  }
});

test("XG-VA-6: each stylized theme is visibly its own (differs from light and from each other in colour, shape and type)", async () => {
  const { theme } = await import("../dist/tokens.ts");
  const sig = (m: (typeof LOOKS)[number] | "light") => {
    const t = theme(m);
    return {
      colour: `${t.color.bg}|${t.color.brand}|${t.color.accent}`,
      shape: `${t.radius.sm}|${t.radius.md}|${t.radius.pill}|${t.elevation[2].css}`,
      type: `${t.font.face.regular}|${t.font.face.display}|${t.font.case.title}|${t.type.phone.title}`,
    };
  };
  const all = (["light", ...LOOKS] as const).map(sig);
  for (const k of ["colour", "shape", "type"] as const)
    assert.equal(new Set(all.map((s) => s[k])).size, all.length, `${k} signatures must all differ`);
});

// ---- brand (logo concept "viewfinder + card"; docs/design/brand.md) --------------------------------------
test("brand: logo colours are fixed token roles (navy ink, saffron accent, white on dark) and feed tokens.ts and CSS", async () => {
  const { tokens } = await import("../dist/tokens.ts");
  assert.deepEqual(tokens.brand, {
    ink: "#1A2547",
    accent: "#E3B23C",
    onDark: "#FFFFFF",
    iconBg: "#FFFFFF",
    night: "#0A0F14",
  });
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(join(PKG, "dist/tokens.css"), "utf8");
  for (const [k, v] of [
    ["ink", "#1A2547"],
    ["accent", "#E3B23C"],
    ["on-dark", "#FFFFFF"],
  ])
    assert.ok(css.includes(`--lc-brand-${k}: ${v};`), k);
});

test("brand: the logo keeps its brand colours on every light theme and turns single-colour white on dark ones, readable in all 9", async () => {
  const { tokens, themeModes } = await import("../dist/tokens.ts");
  assert.equal(themeModes.length, 9);
  const dark = themeModes.filter(
    (m) => contrast(tokens.color[m].bg, "#000000") < contrast(tokens.color[m].bg, "#FFFFFF"),
  );
  assert.deepEqual(dark, ["dark", "nocturne", "studio-dark"]);
  for (const m of themeModes) {
    const c = tokens.color[m];
    const want = dark.includes(m)
      ? { ink: tokens.brand.onDark, accent: tokens.brand.onDark }
      : { ink: tokens.brand.ink, accent: tokens.brand.accent };
    assert.deepEqual({ ink: c.logoInk, accent: c.logoAccent }, want, m);
    for (const bg of [c.bg, c.surface])
      assert.ok(
        contrast(c.logoInk, bg) >= 4.5,
        `${m}: logo ${c.logoInk} on ${bg} = ${contrast(c.logoInk, bg).toFixed(2)}`,
      );
  }
});

test("brand: logo geometry is one source (mark 64 units, lockup = mark + outlined wordmark, card split by a gap)", async () => {
  const b = await import("./brand.ts");
  assert.equal(b.MARK_SIZE, 64);
  assert.ok(b.LOCKUP_WIDTH > 200 && b.LOCKUP_WIDTH < 260, String(b.LOCKUP_WIDTH));
  assert.equal(b.WORDMARK.text, "leadfair", "the name is written all lowercase, also in the logo");
  assert.ok(b.CARD.gap > 0);
  const svg = b.logoSvg("lockup", { ink: "#1A2547", accent: "#E3B23C" });
  assert.match(svg, /^<svg [^>]*viewBox="0 0 \d+ 64"[^>]*aria-label="leadfair"/);
  assert.equal((svg.match(/<path /g) ?? []).length, 4, "brackets, card ink, card accent, wordmark");
  assert.ok(!/<text|font-family/.test(svg), "wordmark is outlines, needs no font");
});

test("Studio (the dev-launcher look): light and dark share one skin (Inter text, mono uppercase labels, large radii); base themes keep plain labels", async () => {
  const { theme } = await import("../dist/tokens.ts");
  const [l, d] = [theme("studio"), theme("studio-dark")];
  assert.deepEqual(
    { r: l.radius, f: l.font.face, c: l.font.case, k: l.font.tracking },
    { r: d.radius, f: d.font.face, c: d.font.case, k: d.font.tracking },
  );
  assert.equal(l.font.face.regular, "Inter-Regular");
  assert.equal(l.font.face.label, "JetBrainsMono-Medium");
  assert.equal(l.font.case.label, "uppercase");
  assert.ok(l.font.tracking.label > 0);
  assert.ok(l.radius.lg >= 20 && l.radius.lg <= 28, "cards ~20-24 dp");
  assert.notEqual(l.color.bg, d.color.bg);
  for (const m of ["light", "dark", "contrast", "editorial", "fair", "nocturne", "nordic"] as const) {
    assert.equal(theme(m).font.case.label, "none", m);
    assert.equal(theme(m).font.face.label, "system", m);
  }
});
