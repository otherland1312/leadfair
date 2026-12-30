// Generate the synthetic card benchmark: plans -> HTML -> PNG/JPEG via headless Chromium.
//   pnpm eval:generate [--set dev|plus] [--out <dir>] [--chrome <path>] [--seed N] [--gt-only] [--render-ids a,b]
// Deterministic for a seed (plans and ground truth); pixel output depends on Chromium and the
// installed fonts, which are recorded in the datasheet. Chromium: --chrome, else CHROME_PATH, else
// the browser that playwright-core installs (`pnpm --filter @leadfair/eval exec playwright-core install chromium`).
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import QRCode from "qrcode";
import { chromium } from "playwright-core";
import { stringify } from "yaml";
import { GENERATOR_VERSION, cardHtml, makePlan, type Scenario } from "./cards.ts";
import { LEGAL_BASIS, LICENCE, phoneSources } from "./datasheet.ts";

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1]! : def;
};
const root = resolve(import.meta.dirname, "../../..");
const set = arg("--set", "dev"); // dev = cards-synth-v1, plus = cards-synth-v1-plus (hard cases)
const out = resolve(
  root,
  arg("--out", set === "plus" ? "eval/datasets/cards-synth-v1-plus" : "eval/datasets/cards-synth-v1"),
);
const seed = Number(arg("--seed", set === "plus" ? "20261128" : "20261127"));
const renderIds = process.argv.includes("--render-ids") ? new Set(arg("--render-ids", "").split(",")) : null;

/**
 * Label fixes after a human readability check. card-161 and card-160 were labelled "unreadable", but
 * their large name and company lines stay legible through the blur; ground truth is the partial print
 * a person can read. card-160 was fixed in generator 1.1.0, after the recording of its re-rendered
 * image read the name correctly; the earlier recording had flagged it unreadable.
 */
const partial = (p: ReturnType<typeof makePlan>, expected: ReturnType<typeof makePlan>["gt"]["expected"]) => {
  p.gt.expected = expected;
  p.gt.expect.legible = true;
  p.gt.tags = [...p.gt.tags.filter((t) => t !== "unreadable"), "heavy-blur-partial"];
};
const LABEL_FIXES: Record<string, (p: ReturnType<typeof makePlan>) => void> = {
  "card-160": (p) =>
    partial(p, { firstName: p.identity.givenName, lastName: p.identity.familyName, company: p.identity.company }),
  "card-161": (p) =>
    partial(p, {
      firstName: p.identity.givenName,
      lastName: p.identity.familyName,
      jobTitle: p.identity.jobTitle,
      company: p.identity.company,
    }),
};

/** Dev-set additions with the hard cases the first set avoided. */
export function plusScenarios(): Scenario[] {
  const s: Scenario[] = [];
  const cc = ["DE", "AT", "CH", "GB", "US", "FR", "IT", "PL", "CN", "JP"];
  for (let i = 0; i < 40; i++) {
    const c = cc[i % cc.length]!;
    const tags = ["brand-domain"];
    if (i % 2 === 0) tags.push("national-phone");
    if (i % 3 === 0) tags.push("hall-address");
    if (i % 7 === 3) tags.push("ocr");
    if (i % 10 === 9) tags.push("injection");
    s.push({ cc: c, layout: (["classic", "split", "logo-left", "centered", "vertical"] as const)[i % 5]!, tags });
  }
  return s;
}
const chrome = arg("--chrome", process.env.CHROME_PATH ?? chromium.executablePath());

/** The scenario mix: 10 countries x 13 regular cards + trick cases. */
export function scenarios(): Scenario[] {
  const countries = ["DE", "AT", "CH", "GB", "US", "FR", "IT", "PL", "CN", "JP"];
  const latinLayouts = ["classic", "centered", "split", "logo-left", "vertical"] as const;
  const s: Scenario[] = [];
  for (const cc of countries) {
    const cjk = cc === "CN" || cc === "JP";
    for (let i = 0; i < 13; i++) {
      const tags: string[] = [];
      if (i === 3) tags.push("rotated");
      if (i === 5) tags.push("blur");
      if (i === 7) tags.push("glare");
      if (i === 9) tags.push("qr");
      if (i === 11) tags.push("ocr");
      if (i === 12) tags.push("image-only");
      const layout =
        i === 10 || i === 4 ? "badge" : cjk ? (i % 2 ? "cjk" : "logo-left") : latinLayouts[i % latinLayouts.length]!;
      if (layout === "badge" && i === 4) tags.push("qr");
      s.push({ cc, layout, tags });
    }
  }
  const pickCc = (i: number) => countries[i % countries.length]!;
  for (let i = 0; i < 6; i++)
    s.push({ cc: pickCc(i * 3), layout: i % 2 ? "centered" : "logo-left", tags: ["two-people"] });
  for (let i = 0; i < 5; i++) s.push({ cc: pickCc(i * 2 + 1), layout: "classic", tags: ["logo-only"] });
  for (let i = 0; i < 15; i++)
    s.push({
      cc: ["GB", "DE", "FR", "IT", "PL", "CN", "JP", "US", "AT", "CH"][i % 10]!,
      layout: (["classic", "split", "logo-left"] as const)[i % 3],
      tags: ["injection", ...(i % 2 ? ["ocr"] : [])],
    });
  for (let i = 0; i < 5; i++) s.push({ cc: pickCc(i * 3 + 2), layout: "classic", tags: ["unreadable"] });
  return s;
}

async function main() {
  if (!existsSync(chrome))
    throw new Error(
      `Chromium not found at ${chrome} (use --chrome <path>, CHROME_PATH or playwright-core install chromium)`,
    );
  mkdirSync(join(out, "images"), { recursive: true });
  const plans =
    set === "plus"
      ? plusScenarios().map((sc, i) => makePlan(seed, i + 1, sc, "plus"))
      : scenarios().map((sc, i) => makePlan(seed, i + 1, sc));
  for (const p of plans) LABEL_FIXES[p.gt.id]?.(p);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1 });
  const gtOnly = process.argv.includes("--gt-only"); // keep the committed images byte-identical
  for (const plan of plans) {
    if (gtOnly || (renderIds && !renderIds.has(plan.gt.id))) {
      if (!existsSync(join(out, plan.gt.file))) throw new Error(`${plan.gt.file} missing (render it first)`);
      continue;
    }
    const qr = plan.gt.qr
      ? await QRCode.toDataURL(plan.gt.qr, { margin: 1, width: 300, errorCorrectionLevel: "M" })
      : undefined;
    await page.setContent(cardHtml(plan, qr), { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    const jpg = await page.screenshot({ type: "jpeg", quality: 78 });
    writeFileSync(join(out, plan.gt.file), jpg);
  }
  const version = await browser.version();
  await browser.close();

  writeFileSync(join(out, "ground-truth.jsonl"), plans.map((p) => JSON.stringify(p.gt)).join("\n") + "\n");
  const counts = (f: (g: (typeof plans)[number]["gt"]) => string[]) => {
    const m: Record<string, number> = {};
    for (const p of plans) for (const k of f(p.gt)) m[k] = (m[k] ?? 0) + 1;
    return Object.fromEntries(Object.entries(m).sort());
  };
  const fonts = (() => {
    try {
      return execFileSync("fc-list", [":", "family"], { encoding: "utf8" })
        .split("\n")
        .filter((l) => /DejaVu|Liberation|Noto Sans( CJK (JP|SC))?$|Fira Sans$|Cantarell|Bitstream Vera Serif/.test(l))
        .sort()
        .slice(0, 40);
    } catch {
      return ["(fc-list unavailable)"];
    }
  })();
  const pkg = JSON.parse(readFileSync(join(root, "eval/package.json"), "utf8"));
  const datasheet = {
    // @relation(REQ-NF-066, scope=range_start)
    // source, legal basis, count, licence, date (+ how it was made)
    name: set === "plus" ? "cards-synth-v1-plus" : "cards-synth-v1",
    // @relation(REQ-NF-066, scope=range_end)
    split: "dev (tuning allowed; never report as the headline)",
    // the text names the requirement for its readers
    // @relation(skip, scope=range_start)
    source: "synthetic: rendered from generated identities (REQ-NF-066 source b)",
    // @relation(skip, scope=range_end)
    legal_basis: LEGAL_BASIS,
    count: plans.length,
    licence: LICENCE,
    phone_sources: phoneSources(
      plans.flatMap((p) => [p.gt.expected.phone, p.gt.expected.mobile]).filter((x): x is string => !!x),
    ),
    date: new Date().toISOString().slice(0, 10),
    generator: {
      version: GENERATOR_VERSION,
      seed,
      script: "eval/src/generate/main.ts",
      renderer: `Chromium ${version} (playwright-core ${pkg.devDependencies["playwright-core"]})`,
      image: "JPEG q78, 1024x768",
      fonts,
    },
    changes: [
      "1.1.0: e-mail and web domains all use .example, phone numbers replaced by fictional ones " +
        "(phone_sources); every other field and random choice is unchanged; replay fixtures re-recorded and the regression baseline rewritten",
      ...(set === "plus"
        ? []
        : [
            "1.1.0: card-160 relabelled from unreadable to partially legible (LABEL_FIXES in eval/src/generate/main.ts)",
          ]),
    ],
    device_signals:
      "deviceOcr is SIMULATED device OCR (printed lines with injected character swaps and dropped lines), not Apple Vision / ML Kit output; deviceQr is the decoded QR payload for vCard QR codes",
    composition: {
      by_country: counts((g) => [g.country]),
      by_language: counts((g) => [g.lang]),
      by_layout: counts((g) => [g.layout]),
      by_tag: counts((g) => g.tags),
      with_device_ocr: plans.filter((p) => p.gt.deviceOcr).length,
    },
    known_gaps: [
      "no handwriting, no Cyrillic, no real camera noise; CSS blur/glare/perspective approximate real photos",
      // the text names the requirement for its readers
      // @relation(skip, scope=range_start)
      "benchmark target is 500 cards from 15+ countries (REQ-NF-005, ADR-007); this set has " +
        plans.length +
        " cards from 10 countries",
      // @relation(skip, scope=range_end)
      // the text names the requirement for its readers
      // @relation(skip, scope=range_start)
      "injection set here has " +
        plans.filter((p) => p.gt.expect.injection).length +
        " card images; REQ-NF-067 asks for >= 100 cases (the text-level injection cases are unit tests in packages/extraction)",
      // @relation(skip, scope=range_end)
    ],
  };
  writeFileSync(join(out, "datasheet.yaml"), stringify(datasheet));
  console.log(`wrote ${plans.length} cards to ${out}`);
}

if (import.meta.main) await main();
