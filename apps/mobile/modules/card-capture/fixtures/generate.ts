// Fixture set for the fixture build and the detector checks: card photos on cluttered backgrounds with exactly known card corners,
// "no card" scenes, and QR/badge frames. Deterministic for the seed (pixels depend on Chromium and
// the installed fonts, as for the eval set).
//
//   node apps/mobile/modules/card-capture/fixtures/generate.ts [--chrome <path>]
//
// Cards are the flat renders of the eval generator (eval/src/generate/cards.ts, same identities),
// placed into a scene by a CSS matrix3d homography, so the labelled corners are exact by
// construction. Clutter: papers and sheets with strong edges, a pen, a cup ring, a thumb over one
// card edge, uneven light, mild blur and JPEG noise.
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { makePlan, type Plan, type Scenario, cardHtml } from "../../../../../eval/src/generate/cards.ts";
import { rng, type Rand } from "../../../../../eval/src/generate/identities.ts";

const root = resolve(import.meta.dirname, "../../../../..");
const req = createRequire(join(root, "eval/package.json"));
const { chromium } = req("playwright-core") as typeof import("playwright-core");
const QRCode = req("qrcode") as { toDataURL(text: string, o: object): Promise<string> };

const arg = (n: string, d: string) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1]! : d);
const chrome = arg("--chrome", process.env.CHROME_PATH ?? chromium.executablePath());
const out = resolve(import.meta.dirname);
const SEED = 20261128;
const W = 1280;
const H = 960;

type Pt = [number, number];
export interface CardLabel {
  file: string;
  /** tl, tr, br, bl of the card in image pixels (reading orientation of the card) */
  corners: [Pt, Pt, Pt, Pt];
  portrait: boolean;
  firstName: string;
  lastName: string;
  company: string;
  tags: string[];
}

/** 3x3 homography from the unit rectangle (0..w, 0..h) to the quad. */
function homography(w: number, h: number, q: [Pt, Pt, Pt, Pt]): number[] {
  // Solve for the projective map of the unit square, then scale by 1/w, 1/h.
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2,
    dx2 = x3 - x2,
    dy1 = y1 - y2,
    dy2 = y3 - y2;
  const sx = x0 - x1 + x2 - x3,
    sy = y0 - y1 + y2 - y3;
  const den = dx1 * dy2 - dx2 * dy1;
  const g = (sx * dy2 - dx2 * sy) / den;
  const hh = (dx1 * sy - sx * dy1) / den;
  const a = x1 - x0 + g * x1,
    b = x3 - x0 + hh * x3,
    c = x0;
  const d = y1 - y0 + g * y1,
    e = y3 - y0 + hh * y3,
    f = y0;
  return [a / w, b / h, c, d / w, e / h, f, g / w, hh / h, 1];
}
const matrix3d = (m: number[]) =>
  `matrix3d(${[m[0], m[3], 0, m[6], m[1], m[4], 0, m[7], 0, 0, 1, 0, m[2], m[5], 0, m[8]].map((v) => v!.toFixed(10)).join(",")})`;

function quadFor(r: Rand, aspect: number, portrait: boolean, scale: number): [Pt, Pt, Pt, Pt] {
  const cw = (portrait ? H * 0.62 : W * 0.62) * scale;
  const w = portrait ? cw / aspect : cw;
  const h = portrait ? cw : cw / aspect;
  const cx = W / 2 + (r() - 0.5) * (W - w) * 0.45;
  const cy = H / 2 + (r() - 0.5) * (H - h) * 0.4;
  const rot = ((r() - 0.5) * 50 * Math.PI) / 180;
  // perspective: shrink one side (tilt), up to 18 %
  const tilt = (r() - 0.5) * 0.36;
  const tiltV = (r() - 0.5) * 0.2;
  const base: Pt[] = [
    [(-w / 2) * (1 - tiltV), (-h / 2) * (1 + tilt)],
    [(w / 2) * (1 - tiltV), (-h / 2) * (1 - tilt)],
    [(w / 2) * (1 + tiltV), (h / 2) * (1 - tilt)],
    [(-w / 2) * (1 + tiltV), (h / 2) * (1 + tilt)],
  ];
  return base.map(
    ([x, y]) => [cx + x * Math.cos(rot) - y * Math.sin(rot), cy + x * Math.sin(rot) + y * Math.cos(rot)] as Pt,
  ) as [Pt, Pt, Pt, Pt];
}

function clutter(r: Rand, hard: boolean, noCardShapes = false): string {
  const tables = [
    "linear-gradient(115deg,#6b4a2f,#8a623f 40%,#5a3c25)",
    "radial-gradient(circle at 70% 30%,#9aa3ad,#5f6872 70%)",
    "linear-gradient(90deg,#2d3a3f,#41545b)",
    "repeating-linear-gradient(45deg,#c9b79c 0 18px,#bba98d 18px 36px)",
    "radial-gradient(circle at 20% 80%,#e7e2d8,#bdb6a8)",
  ];
  let s = `<div style="position:absolute;inset:0;background:${tables[Math.floor(r() * tables.length)]}"></div>`;
  const n = hard ? 7 : 3;
  for (let i = 0; i < n; i++) {
    const w = 120 + r() * 420;
    let h = 80 + r() * 320;
    // "no card" scenes: only squarish sheets or long strips, nothing with a card's aspect (1.35..2.3)
    if (noCardShapes) h = r() < 0.5 ? w * (0.85 + r() * 0.3) : w / (2.8 + r() * 1.5);
    const x = r() * W - w / 2,
      y = r() * H - h / 2;
    const col = ["#f4f1ea", "#ffffff", "#d9e4ef", "#f7e08f", "#2b2b2b", "#a9c8a0"][Math.floor(r() * 6)];
    const lines = r() < 0.6 ? `repeating-linear-gradient(0deg,transparent 0 14px,rgba(0,0,0,.18) 14px 16px)` : "none";
    s += `<div style="position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px;background:${col};background-image:${lines};transform:rotate(${(r() - 0.5) * 80}deg);box-shadow:0 4px 12px rgba(0,0,0,.35)"></div>`;
  }
  // pen + cup ring
  s += `<div style="position:absolute;left:${r() * W}px;top:${r() * H}px;width:${260 + r() * 120}px;height:14px;border-radius:7px;background:#1b3d8f;transform:rotate(${r() * 180}deg)"></div>`;
  s += `<div style="position:absolute;left:${r() * W}px;top:${r() * H}px;width:180px;height:180px;border-radius:50%;border:10px solid rgba(80,40,10,.35)"></div>`;
  return s;
}

function thumb(r: Rand, q: [Pt, Pt, Pt, Pt]): string {
  // a thumb over the middle of one long edge, covering ~12 % of that edge
  const e = r() < 0.5 ? [q[3], q[2]] : [q[0], q[3]];
  const t = 0.35 + r() * 0.3;
  const x = e[0]![0] + (e[1]![0] - e[0]![0]) * t,
    y = e[0]![1] + (e[1]![1] - e[0]![1]) * t;
  return `<div style="position:absolute;left:${x - 55}px;top:${y - 40}px;width:110px;height:170px;border-radius:55px 55px 40px 40px;background:radial-gradient(circle at 40% 30%,#e8b896,#c58a66);transform:rotate(${(r() - 0.5) * 60}deg);box-shadow:0 6px 14px rgba(0,0,0,.4)"></div>`;
}

function scene(body: string, r: Rand, blur: number): string {
  const light = `radial-gradient(circle at ${Math.round(r() * 100)}% ${Math.round(r() * 100)}%,rgba(255,255,255,${(0.1 + r() * 0.2).toFixed(2)}),rgba(0,0,0,${(0.15 + r() * 0.25).toFixed(2)}))`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:${W}px;height:${H}px;overflow:hidden;position:relative}</style></head>
<body><div style="position:absolute;inset:0;filter:blur(${blur}px)">${body}<div style="position:absolute;inset:0;background:${light};pointer-events:none"></div></div></body></html>`;
}

async function main() {
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  const flat = await browser.newPage({ viewport: { width: 1400, height: 1100 }, deviceScaleFactor: 1 });
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  for (const d of ["cards", "empty", "codes"]) {
    rmSync(join(out, d), { recursive: true, force: true });
    mkdirSync(join(out, d), { recursive: true });
  }

  // ---- card scenes ----
  const countries = ["DE", "GB", "US", "FR", "AT", "IT", "CH", "PL"];
  const layouts: Scenario["layout"][] = [
    "classic",
    "centered",
    "split",
    "logo-left",
    "classic",
    "split",
    "vertical",
    "logo-left",
  ];
  const labels: CardLabel[] = [];
  const N = 24;
  for (let i = 0; i < N; i++) {
    const r = rng(SEED + i);
    const sc: Scenario = { cc: countries[i % countries.length]!, layout: layouts[i % layouts.length]!, tags: [] };
    const plan: Plan = makePlan(SEED, i + 1, sc, "fx");
    plan.gt.render = { ...plan.gt.render, rotateDeg: 0, perspective: 0, blurPx: 0, glare: 0 };
    await flat.setContent(cardHtml(plan), { waitUntil: "load" });
    await flat.addStyleTag({
      content:
        "html,body{background:transparent!important;width:auto!important;height:auto!important} .scene{perspective:none!important} .card{transform:none!important;box-shadow:none!important;filter:none!important}",
    });
    await flat.evaluate(() => document.fonts.ready);
    const png = await (await flat.$(".card"))!.screenshot({ type: "png", omitBackground: true });
    const cw = plan.gt.render.width,
      ch = plan.gt.render.height;
    const portrait = ch > cw;
    const hard = i % 3 !== 0;
    const scale = 0.7 + r() * 0.45;
    const q = quadFor(r, portrait ? ch / cw : cw / ch, portrait, scale);
    const m = homography(cw, ch, q);
    const tags = [
      hard ? "clutter-hard" : "clutter",
      ...(i % 4 === 1 ? ["thumb"] : []),
      ...(portrait ? ["portrait"] : []),
    ];
    const blur = i % 5 === 2 ? 1.2 : 0.4;
    const body =
      clutter(r, hard) +
      `<div style="position:absolute;left:0;top:0;width:${cw}px;height:${ch}px;transform-origin:0 0;transform:${matrix3d(m)};box-shadow:0 10px 26px rgba(0,0,0,.45);border-radius:10px"><img style="display:block;width:${cw}px;height:${ch}px" src="data:image/png;base64,${png.toString("base64")}"></div>` +
      (tags.includes("thumb") ? thumb(r, q) : "");
    await page.setContent(scene(body, r, blur), { waitUntil: "load" });
    const file = `cards/fx-${String(i + 1).padStart(2, "0")}.jpg`;
    writeFileSync(join(out, file), await page.screenshot({ type: "jpeg", quality: 82 }));
    const e = plan.gt.expected;
    labels.push({
      file,
      corners: q.map(([x, y]) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10]) as CardLabel["corners"],
      portrait,
      firstName: e.firstName ?? "",
      lastName: e.lastName ?? "",
      company: e.company ?? "",
      tags,
    });
  }

  // ---- no card (for "no edges in 3 s") ----
  const empty: string[] = [];
  for (let i = 0; i < 4; i++) {
    const r = rng(SEED + 500 + i);
    await page.setContent(scene(clutter(r, i % 2 === 0, true), r, 1), { waitUntil: "load" });
    const file = `empty/empty-${i + 1}.jpg`;
    writeFileSync(join(out, file), await page.screenshot({ type: "jpeg", quality: 80 }));
    empty.push(file);
  }

  // ---- QR / badge frames: 40 distinct codes (vCard, MeCard, ID-only), badges and phone screens ----
  const codes: {
    file: string;
    payload: string;
    kind: "vcard" | "mecard" | "badge_id";
    name: string | null;
    carrier: "badge" | "phone";
  }[] = [];
  const first = ["Anna", "Jonas", "Lea", "Felix", "Mia", "Paul", "Emma", "Ben", "Lina", "Noah"];
  const last = ["Becker", "Weber", "Wolf", "Krause", "Hahn", "Vogel", "Sauer", "Lang", "Roth", "Brandt"];
  // 40 distinct codes for the throughput run, then the ID-only badge the dev "fake" provider knows (LC-1001)
  for (let i = 0; i < 41; i++) {
    const r = rng(SEED + 900 + i);
    const fn = first[i % 10]!,
      ln = last[(i * 3) % 10]!;
    const kind = i === 40 || i % 4 === 3 ? "badge_id" : i % 4 === 2 ? "mecard" : "vcard";
    const company = `Kessler Antriebe ${i + 1} GmbH`;
    const payload =
      kind === "vcard"
        ? `BEGIN:VCARD\nVERSION:3.0\nN:${ln};${fn}\nFN:${fn} ${ln}\nORG:${company}\nEMAIL:${fn.toLowerCase()}.${ln.toLowerCase()}${i}@kessler.example\nEND:VCARD`
        : kind === "mecard"
          ? `MECARD:N:${ln},${fn};ORG:${company};EMAIL:${fn.toLowerCase()}${i}@kessler.example;;`
          : i === 40
            ? "LC-1001"
            : `HM27-${String(100000 + i * 7919).slice(0, 6)}`;
    const carrier = i % 5 === 4 ? "phone" : "badge";
    const qr = await QRCode.toDataURL(payload, { margin: 2, width: 360, errorCorrectionLevel: "M" });
    const x = 340 + (r() - 0.5) * 200,
      y = 200 + (r() - 0.5) * 120,
      rot = (r() - 0.5) * 30;
    const holder =
      carrier === "phone"
        ? `<div style="position:absolute;left:${x}px;top:${y - 60}px;width:420px;height:720px;border-radius:44px;background:#111;transform:rotate(${rot}deg);padding:30px;box-sizing:border-box"><div style="background:#fff;border-radius:16px;padding:20px"><img style="width:340px" src="${qr}"><div style="font:600 28px sans-serif;text-align:center">${fn} ${ln}</div></div></div>`
        : `<div style="position:absolute;left:${x}px;top:${y - 80}px;width:520px;height:700px;background:#fff;border-radius:12px;transform:rotate(${rot}deg);box-shadow:0 8px 20px rgba(0,0,0,.4);text-align:center"><div style="height:110px;background:#0b6e99;color:#fff;font:700 36px sans-serif;line-height:110px">HANNOVER MESSE</div><div style="font:700 44px sans-serif;margin:24px 0 8px">${fn} ${ln}</div><img style="width:330px" src="${qr}"></div>`;
    await page.setContent(scene(clutter(r, false) + holder, r, 0.3), { waitUntil: "load" });
    const file = i === 40 ? "codes/id-lc1001.jpg" : `codes/code-${String(i + 1).padStart(2, "0")}.jpg`;
    writeFileSync(join(out, file), await page.screenshot({ type: "jpeg", quality: 70 }));
    codes.push({ file, payload, kind, name: kind === "badge_id" ? null : `${fn} ${ln}`, carrier });
  }
  await browser.close();
  writeFileSync(
    join(out, "labels.json"),
    JSON.stringify({ version: 1, seed: SEED, width: W, height: H, cards: labels, empty, codes }, null, 1) + "\n",
  );
  console.log(`cards ${labels.length}, empty ${empty.length}, codes ${codes.length}`);
}

await main();
