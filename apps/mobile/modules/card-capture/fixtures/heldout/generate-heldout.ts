// HELD-OUT detector set. Never used to tune the detector: it is generated once with
// its own seed and its own scene code, and only evaluated (QuadHeldoutCheck). Categories:
//   dim, glossy, far, rot90, rot180, two-cards, in-hand      (card present; label = every card's corners)
//   free-phone, free-tablet, free-notepad, free-badgeholder  (no business card; any detection is false)
// Frames are 1280 x 960 like the camera analysis frames.
//   node apps/mobile/modules/card-capture/fixtures/heldout/generate-heldout.ts
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { makePlan, cardHtml, type Scenario } from "../../../../../../eval/src/generate/cards.ts";
import { rng, type Rand } from "../../../../../../eval/src/generate/identities.ts";

const root = resolve(import.meta.dirname, "../../../../../..");
const req = createRequire(join(root, "eval/package.json"));
const { chromium } = req("playwright-core") as typeof import("playwright-core");
const chrome = process.env.CHROME_PATH ?? chromium.executablePath();
const out = resolve(import.meta.dirname);
const SEED = 77_031; // distinct from the tuning set (20261128)
const W = 1280,
  H = 960,
  PER = 8;
type Pt = [number, number];
type Quad = [Pt, Pt, Pt, Pt];

function homography(w: number, h: number, q: Quad): number[] {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2,
    dx2 = x3 - x2,
    dy1 = y1 - y2,
    dy2 = y3 - y2,
    sx = x0 - x1 + x2 - x3,
    sy = y0 - y1 + y2 - y3;
  const den = dx1 * dy2 - dx2 * dy1,
    g = (sx * dy2 - dx2 * sy) / den,
    hh = (dx1 * sy - sx * dy1) / den;
  return [
    (x1 - x0 + g * x1) / w,
    (x3 - x0 + hh * x3) / h,
    x0,
    (y1 - y0 + g * y1) / w,
    (y3 - y0 + hh * y3) / h,
    y0,
    g / w,
    hh / h,
    1,
  ];
}
const m3d = (m: number[]) =>
  `matrix3d(${[m[0], m[3], 0, m[6], m[1], m[4], 0, m[7], 0, 0, 1, 0, m[2], m[5], 0, m[8]].map((v) => v!.toFixed(10)).join(",")})`;

/** Rectangle of size w x h centred at (cx, cy), rotated by deg, slight perspective. Order tl tr br bl of the object. */
function place(r: Rand, w: number, h: number, cx: number, cy: number, deg: number): Quad {
  const a = (deg * Math.PI) / 180,
    t = (r() - 0.5) * 0.2;
  const b: Pt[] = [
    [-w / 2, (-h / 2) * (1 + t)],
    [w / 2, (-h / 2) * (1 - t)],
    [w / 2, (h / 2) * (1 - t)],
    [-w / 2, (h / 2) * (1 + t)],
  ];
  return b.map(
    ([x, y]) => [cx + x * Math.cos(a) - y * Math.sin(a), cy + x * Math.sin(a) + y * Math.cos(a)] as Pt,
  ) as Quad;
}
const obj = (w: number, h: number, q: Quad, inner: string, extra = "") =>
  `<div style="position:absolute;left:0;top:0;width:${w}px;height:${h}px;transform-origin:0 0;transform:${m3d(homography(w, h, q))};${extra}">${inner}</div>`;

const tables = [
  "linear-gradient(120deg,#5d4630,#7b5b3d)",
  "radial-gradient(circle at 30% 30%,#a8aeb4,#666d74)",
  "linear-gradient(90deg,#24323a,#3a4d55)",
  "repeating-linear-gradient(0deg,#d8cfbf 0 6px,#cfc5b3 6px 12px)",
];
const table = (r: Rand) =>
  `<div style="position:absolute;inset:0;background:${tables[Math.floor(r() * tables.length)]}"></div>`;
function scene(body: string, filter = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:${W}px;height:${H}px;overflow:hidden;position:relative}</style></head><body><div style="position:absolute;inset:0;${filter}">${body}</div></body></html>`;
}

async function main() {
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  const flat = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  rmSync(join(out, "img"), { recursive: true, force: true });
  mkdirSync(join(out, "img"), { recursive: true });
  let n = 0;
  async function card(i: number): Promise<{ png: string; w: number; h: number }> {
    const layouts: Scenario["layout"][] = ["classic", "centered", "split", "logo-left"];
    const plan = makePlan(
      4242,
      300 + i,
      { cc: ["DE", "GB", "FR", "US", "IT"][i % 5]!, layout: layouts[i % 4]!, tags: [] },
      "ho",
    );
    plan.gt.render = { ...plan.gt.render, rotateDeg: 0, perspective: 0, blurPx: 0, glare: 0 };
    await flat.setContent(cardHtml(plan), { waitUntil: "load" });
    await flat.addStyleTag({
      content:
        "html,body{background:transparent!important;width:auto!important;height:auto!important} .scene{perspective:none!important} .card{transform:none!important;box-shadow:none!important;filter:none!important}",
    });
    const png = (await (await flat.$(".card"))!.screenshot({ type: "png", omitBackground: true })).toString("base64");
    return { png, w: plan.gt.render.width, h: plan.gt.render.height };
  }
  const cardDiv = (c: { png: string; w: number; h: number }, q: Quad, overlay = "") =>
    obj(
      c.w,
      c.h,
      q,
      `<img style="display:block;width:${c.w}px;height:${c.h}px;border-radius:10px" src="data:image/png;base64,${c.png}">${overlay}`,
      "box-shadow:0 8px 20px rgba(0,0,0,.4);border-radius:10px",
    );
  const items: { file: string; category: string; cards: Quad[] }[] = [];
  async function shot(category: string, html: string, cards: Quad[]) {
    await page.setContent(html, { waitUntil: "load" });
    const file = `img/${category}-${String(++n).padStart(3, "0")}.jpg`;
    writeFileSync(join(out, file), await page.screenshot({ type: "jpeg", quality: 82 }));
    items.push({
      file,
      category,
      cards: cards.map((q) => q.map(([x, y]) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10]) as Quad),
    });
  }

  for (let i = 0; i < PER; i++) {
    const r = rng(SEED + i);
    const c = await card(i);
    const cw = 560 + r() * 160,
      ch = cw / (c.w / c.h);
    // dim hall
    let q = place(r, cw, ch, 640 + (r() - 0.5) * 200, 480 + (r() - 0.5) * 120, (r() - 0.5) * 40);
    await shot("dim", scene(table(r) + cardDiv(c, q), "filter:brightness(.38) contrast(.6)"), [q]);
    // glossy: specular highlight across one long edge
    q = place(r, cw, ch, 640 + (r() - 0.5) * 200, 480 + (r() - 0.5) * 120, (r() - 0.5) * 40);
    await shot(
      "glossy",
      scene(
        table(r) +
          cardDiv(
            c,
            q,
            `<div style="position:absolute;left:${10 + r() * 40}%;top:-15%;width:55%;height:60%;border-radius:50%;background:radial-gradient(ellipse,rgba(255,255,255,.95),rgba(255,255,255,0) 70%)"></div>`,
          ),
      ),
      [q],
    );
    // far away (card 3-9 % of the frame)
    const fw = 260 + r() * 140;
    q = place(r, fw, fw / (c.w / c.h), 640 + (r() - 0.5) * 500, 480 + (r() - 0.5) * 300, (r() - 0.5) * 40);
    await shot("far", scene(table(r) + cardDiv(c, q)), [q]);
    // rotated ~90 and ~180 in the frame
    q = place(r, cw * 0.8, ch * 0.8, 640, 480, 90 + (r() - 0.5) * 30);
    await shot("rot90", scene(table(r) + cardDiv(c, q)), [q]);
    q = place(r, cw, ch, 640, 480, 180 + (r() - 0.5) * 30);
    await shot("rot180", scene(table(r) + cardDiv(c, q)), [q]);
    // two cards
    const c2 = await card(i + 50);
    const q1 = place(r, cw * 0.62, ch * 0.62, 380, 470, (r() - 0.5) * 30);
    const q2 = place(r, cw * 0.55, ch * 0.55, 920, 500, (r() - 0.5) * 30);
    await shot("two-cards", scene(table(r) + cardDiv(c, q1) + cardDiv(c2, q2)), [q1, q2]);
    // in hand: skin background, thumb + two fingers over edges
    q = place(r, cw, ch, 640, 470, (r() - 0.5) * 25);
    const finger = (p: Pt, rot: number, w: number, h: number) =>
      `<div style="position:absolute;left:${p[0] - w / 2}px;top:${p[1] - h / 2}px;width:${w}px;height:${h}px;border-radius:${w / 2}px;background:radial-gradient(circle at 40% 30%,#eab996,#c38663);transform:rotate(${rot}deg);box-shadow:0 4px 10px rgba(0,0,0,.35)"></div>`;
    const mid = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const hand = `<div style="position:absolute;left:300px;top:560px;width:760px;height:600px;border-radius:300px;background:radial-gradient(circle at 50% 30%,#d9a37f,#a96f4f)"></div>`;
    await shot(
      "in-hand",
      scene(
        `<div style="position:absolute;inset:0;background:linear-gradient(#35404a,#1f262c)"></div>` +
          hand +
          cardDiv(c, q) +
          finger(mid(q[3], q[2], 0.3), 10, 90, 150) +
          finger(mid(q[3], q[2], 0.75), -10, 85, 140) +
          finger(mid(q[0], q[3], 0.6), 70, 80, 160),
      ),
      [q],
    );
  }
  // card-free scenes with card-like objects
  for (let i = 0; i < PER; i++) {
    const r = rng(SEED + 900 + i);
    const at = (w: number, h: number) =>
      place(r, w, h, 640 + (r() - 0.5) * 300, 480 + (r() - 0.5) * 200, (r() - 0.5) * 50);
    // phone: black glass, rounded, a lock screen with clock + a few icons
    let w = 300 + r() * 80,
      h = w * (2.05 + r() * 0.15);
    if (r() < 0.5) [w, h] = [h, w];
    const phone = `<div style="width:100%;height:100%;border-radius:36px;background:#111;padding:10px;box-sizing:border-box"><div style="width:100%;height:100%;border-radius:28px;background:linear-gradient(160deg,#2b4f7a,#1a2433);color:#fff;font:600 54px sans-serif;display:flex;align-items:center;justify-content:center">${10 + i}:4${i}</div></div>`;
    await shot(
      "free-phone",
      scene(table(r) + obj(Math.round(w), Math.round(h), at(w, h), phone, "box-shadow:0 10px 24px rgba(0,0,0,.5)")),
      [],
    );
    // tablet: photo / video app (no text body)
    w = 760 + r() * 120;
    h = w / (1.33 + r() * 0.27);
    const tablet = `<div style="width:100%;height:100%;border-radius:28px;background:#1b1b1b;padding:18px;box-sizing:border-box"><div style="width:100%;height:100%;border-radius:8px;background:linear-gradient(${Math.round(r() * 360)}deg,#6a8f4e,#c9b26b 50%,#4d6a8a)"></div></div>`;
    await shot(
      "free-tablet",
      scene(table(r) + obj(Math.round(w), Math.round(h), at(w, h), tablet, "box-shadow:0 10px 24px rgba(0,0,0,.5)")),
      [],
    );
    // notepad: ruled paper with a spiral, a few handwritten-looking scribbles
    w = 600 + r() * 150;
    h = w / (1.4 + r() * 0.3);
    const scrib = Array.from(
      { length: 3 },
      (_, k) =>
        `<div style="position:absolute;left:${60 + r() * 100}px;top:${70 + k * 46}px;width:${150 + r() * 250}px;height:3px;background:#2a3d8f;transform:rotate(${(r() - 0.5) * 4}deg)"></div>`,
    ).join("");
    const pad = `<div style="position:relative;width:100%;height:100%;background:#fbfaf3;background-image:repeating-linear-gradient(0deg,transparent 0 22px,#9fb7d9 22px 24px);border-top:26px solid #555">${scrib}</div>`;
    await shot(
      "free-notepad",
      scene(table(r) + obj(Math.round(w), Math.round(h), at(w, h), pad, "box-shadow:0 6px 16px rgba(0,0,0,.4)")),
      [],
    );
    // empty badge holder: clear plastic sleeve with a lanyard slot, nothing inside
    w = 520 + r() * 100;
    h = w * (r() < 0.5 ? 0.68 : 1.4);
    const holder = `<div style="position:relative;width:100%;height:100%;border-radius:14px;background:rgba(235,240,245,.55);border:3px solid rgba(255,255,255,.8)"><div style="position:absolute;left:40%;top:4%;width:20%;height:5%;border-radius:8px;background:rgba(0,0,0,.35)"></div></div>`;
    await shot(
      "free-badgeholder",
      scene(table(r) + obj(Math.round(w), Math.round(h), at(w, h), holder, "box-shadow:0 4px 12px rgba(0,0,0,.25)")),
      [],
    );
  }
  await browser.close();
  writeFileSync(
    join(out, "heldout.json"),
    JSON.stringify({ version: 1, seed: SEED, width: W, height: H, items }, null, 1) + "\n",
  );
  console.log(`held-out: ${items.length} scenes`);
}
await main();
