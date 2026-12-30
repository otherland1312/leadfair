// Render the held-out test set heldout-v3 (parts A and B) and write its ground truth and datasheet.
//   node eval/src/heldout/main.ts [--out eval/datasets/heldout-v3] [--chrome <path>]
// Needs Chromium (--chrome, CHROME_PATH or `playwright-core install chromium`) and the `tesseract`
// CLI with English data on PATH: the cards marked `ocr` get real tesseract output as device OCR.
// The set is frozen: do not change labels or tune the pipeline on these cards (eval/README.md).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { stringify } from "yaml";
import { LEGAL_BASIS, LICENCE, phoneSources } from "../generate/datasheet.ts";
import { format } from "../generate/fictional-phones.ts";
import { setA } from "./set-a.ts";
import { setB } from "./set-b.ts";

export interface HeldoutCard {
  id: string;
  html: string;
  jpegQuality: number;
  /** run tesseract on the rendered image and store the text as device OCR */
  ocr: boolean;
  /** every text line printed on the card */
  printed: string[];
  gt: {
    expected: Record<string, string>;
    alternatives?: Record<string, string[]>;
    tags: string[];
    [k: string]: unknown;
  };
}

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1]! : def;
};
const root = resolve(import.meta.dirname, "../../..");
const OUT = resolve(root, arg("--out", "eval/datasets/heldout-v3"));
const chrome = arg("--chrome", process.env.CHROME_PATH ?? chromium.executablePath());
const FROZEN = "2026-12-28";

/**
 * Labelling rule for the national-phone cards: when the card prints neither the country nor an
 * international prefix, the national number as printed is also correct (eval/LABELLING.md). These
 * cards once carried a ccTLD as the only country evidence; the published `.example` domains do not.
 */
export function nationalAlternatives(c: HeldoutCard): void {
  const ex = c.gt.expected;
  if (ex.country || !c.gt.tags.includes("national-phone")) return;
  for (const k of ["phone", "mobile"] as const) {
    if (!ex[k]) continue;
    const nat = format(ex[k]).national;
    const digits = nat.replace(/\D/g, "");
    const line = c.printed.find((l) => l.replace(/\D/g, "").includes(digits));
    if (!line || line.includes("+")) continue;
    const alts = (c.gt.alternatives ??= {});
    const have = (alts[k] ?? []).map((a) => a.replace(/\D/g, ""));
    if (!have.includes(digits)) alts[k] = [...(alts[k] ?? []), nat];
  }
}

export function heldoutCards(): HeldoutCard[] {
  const cards = [...setA(), ...setB()];
  for (const c of cards) {
    c.gt.tags = [...c.gt.tags, c.id.startsWith("h") ? "part-a" : "part-b"];
    nationalAlternatives(c);
  }
  return cards;
}

async function main() {
  if (!existsSync(chrome))
    throw new Error(
      `Chromium not found at ${chrome} (use --chrome <path>, CHROME_PATH or playwright-core install chromium)`,
    );
  const cards = heldoutCards();
  mkdirSync(join(OUT, "images"), { recursive: true });
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 }, deviceScaleFactor: 1 });
  const rows: unknown[] = [];
  for (const c of cards) {
    await page.setContent(c.html, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    const file = join(OUT, "images", `${c.id}.jpg`);
    writeFileSync(file, await page.screenshot({ type: "jpeg", quality: c.jpegQuality }));
    let deviceOcr: string | undefined;
    if (c.ocr) {
      deviceOcr =
        execFileSync("tesseract", [file, "-", "-l", "eng", "--psm", "3"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim() || undefined;
    }
    const { render, ...gt } = c.gt;
    rows.push({
      ...gt,
      tags: [...c.gt.tags, ...(deviceOcr ? ["tesseract-ocr"] : [])],
      ...(deviceOcr ? { deviceOcr } : {}),
      render,
    });
  }
  const version = await browser.version();
  await browser.close();
  writeFileSync(join(OUT, "ground-truth.jsonl"), rows.map((g) => JSON.stringify(g)).join("\n") + "\n");
  const tesseract = execFileSync("tesseract", ["--version"], { encoding: "utf8" }).split("\n")[0];
  const pkg = JSON.parse(readFileSync(join(root, "eval/package.json"), "utf8"));
  writeFileSync(
    join(OUT, "datasheet.yaml"),
    stringify({
      name: "heldout-v3",
      split: `test (frozen ${FROZEN} before its first run; labels are not changed and the pipeline is not tuned on these cards)`,
      author:
        "written separately from the extraction pipeline; two card generators that share no template code " +
        "(part A: eval/src/heldout/set-a.ts, cards h01-h20; part B: eval/src/heldout/set-b.ts, cards v01-v30); labels per eval/LABELLING.md",
      // the text names the requirement for its readers
      // @relation(skip, scope=range_start)
      source: "synthetic, rendered from hand-written fictional identities (REQ-NF-066 source b)",
      // @relation(skip, scope=range_end)
      legal_basis: LEGAL_BASIS,
      phone_sources: phoneSources(
        cards.flatMap((c) => [c.gt.expected.phone, c.gt.expected.mobile]).filter((x): x is string => !!x),
      ),
      count: cards.length,
      licence: LICENCE,
      date: new Date().toISOString().slice(0, 10),
      history: [
        "Part A continues heldout-v1 (frozen 2026-11-27; its author ran it live once before that freeze, before later pipeline fixes) " +
          "and part B continues heldout-v2 (frozen 2026-11-27 before its first run). Those two sets printed registered e-mail domains " +
          "and assignable phone numbers, so they are not published.",
        "For heldout-v3 every e-mail and web domain became .example (injection payload domains too), every phone number a fictional " +
          "one, and the cards were rendered again. A national number whose country only the ccTLD gave now also accepts the " +
          "national form (LABELLING.md). Names, companies, addresses, layouts, effects and all other labels are unchanged.",
        "Still on 2026-12-28, before any publication: names that point to real companies, fairs or venues were replaced by " +
          "fictional ones (h07, h15, h18 company and fair, v08 venue, v11, v26, v27); those cards were rendered and recorded again. " +
          "h15 changed from a sole trader (e.K.) to a GmbH, so its company and legal-form labels changed with it.",
      ],
      renderer:
        `Chromium ${version} (playwright-core ${pkg.devDependencies["playwright-core"]}); JPEG q62 (part A) / q70 (part B), 1280x960; ` +
        "CSS and SVG noise, blur, contrast, lighting, perspective, rotation",
      device_signals: `deviceOcr is real tesseract OCR (${tesseract}, eng) on the cards marked ocr, not simulated`,
      composition:
        "26 countries: DE, ES, FR, JP, US, GB, NL, IT, PL, CN, RU (Cyrillic), CH, NO, SE, AE, CZ, IE, BE, PT, GR (Greek), DK, CA, " +
        "MX, AU, IN, FI; national numbers without any country evidence, state/province lines, booth address, particles and double " +
        "surnames, unknown legal forms (AB, AS, s.r.o., ApS, Oy, Lda., Pty Ltd, S.A. de C.V.), two e-mails, 5 injections (subtle " +
        "and visible), one card with two people, two unreadable, one logo-only, three badges, two 90-degree rotations",
      known_gaps: [
        "n=50: the 95% interval of the micro-F1 is about +-2.5 points",
        "labels follow the conventions of eval/LABELLING.md; a field has alternatives only where the guide names them",
      ],
    }),
  );
  console.log(`wrote ${cards.length} held-out cards to ${OUT}`);
}

if (import.meta.main) await main();
