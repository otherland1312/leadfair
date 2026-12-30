// Layout check on a device: runs the Maestro layout tour once per theme x language; every
// `layout-check` step of a flow (apps/mobile/e2e/_harness/layout-check.yaml) calls this process over HTTP, which
// probes the screen (EN-1 layout probe), checks the invariants (invariants.ts) and keeps a cropped screenshot
// per violation. Any flow can carry layout-check steps: without LAYOUT_URL they do nothing.
//   node tools/layout/run.ts --serial emulator-5592 [--themes light,dark] [--langs en,de] [--out dir]
//        [--junit junit-layout-device.xml] [--flow apps/mobile/e2e/layout/tour.yaml] [-e KEY=VALUE ...]
//   node tools/layout/run.ts --serial emulator-5592 --once <screen>    probe the screen in front now, no Maestro
// Exit 1 when any violation or a tour failure; JUnit + report.md + crops under --out.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { checkAll, type Violation } from "./invariants.ts";
import { deviceUp, guardSerial, screenshot, settledProbe } from "./device.ts";
import { crop, decodePng, encodePng, hline, outline, type Box } from "./png.ts";
import { junit, markdown, violationLine, type FlowResult, type ScreenResult } from "./report.ts";

const ROOT = resolve(import.meta.dirname, "../..");
/** Screens the tour visits (SCREEN values of its layout-check steps) and the story each one belongs to. The story
 *  is data here: the report and the JUnit case names show it. The link of the tour to these stories is the marker in
 *  apps/mobile/e2e/layout/tour.yaml. */
// @relation(skip, scope=range_start)
export const SCREENS: Record<string, string> = {
  camera: "US-214",
  list: "US-211",
  "row-sheet": "US-205",
  "lead-form": "US-213",
  "lead-questions": "US-221",
  consent: "US-230",
  visitor: "US-124",
  "lead-sheet": "US-205",
  team: "US-216",
  "team-search": "US-216",
  conversation: "US-210a",
  "note-sheet": "US-210a",
  settings: "US-331",
  "theme-picker": "US-331",
};
// @relation(skip, scope=range_end)
export const THEMES = ["studio", "studio-dark", "light", "dark", "contrast", "editorial", "fair", "nocturne", "nordic"];
export const LANGS = ["en", "de"];

const args = process.argv.slice(2);
const opt = (k: string) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const serial = opt("--serial") ?? process.env.ANDROID_SERIAL ?? "emulator-5592";
guardSerial(serial);
const out = resolve(opt("--out") ?? join(ROOT, "apps/mobile/e2e/layout/results"));
const junitPath = resolve(opt("--junit") ?? join(ROOT, "junit-layout-device.xml"));
const flow = resolve(opt("--flow") ?? join(ROOT, "apps/mobile/e2e/layout/tour.yaml"));
const themes = (opt("--themes") ?? THEMES.join(",")).split(",").filter(Boolean);
const langs = (opt("--langs") ?? LANGS.join(",")).split(",").filter(Boolean);
const extra: string[] = [];
args.forEach((a, i) => a === "-e" && args[i + 1] && extra.push("-e", args[i + 1]!));
mkdirSync(out, { recursive: true });

const results: ScreenResult[] = [];
const flows: FlowResult[] = [];
let ctx = { theme: "?", lang: "?" };

async function check(screen: string): Promise<ScreenResult> {
  const t0 = Date.now();
  const { probe, settled } = await settledProbe(serial);
  const dir = join(out, `${ctx.theme}-${ctx.lang}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${screen}.probe.json`), JSON.stringify(probe));
  const vs: (Violation & { crop?: string })[] = checkAll(probe);
  if (vs.length) {
    const img = decodePng(await screenshot(serial));
    const d = probe.density;
    vs.forEach((v, k) => {
      const u: Box = [
        Math.min(...v.boxes.map((b) => b[0])),
        Math.min(...v.boxes.map((b) => b[1])),
        Math.max(...v.boxes.map((b) => b[2])),
        Math.max(...v.boxes.map((b) => b[3])),
      ];
      const pad = 24 * d;
      const area: Box = [u[0] - pad, u[1] - pad, u[2] + pad, u[3] + pad];
      const c = crop(img, area);
      const ox = Math.max(0, Math.floor(area[0]));
      const oy = Math.max(0, Math.floor(area[1]));
      for (const b of v.boxes) outline(c, [b[0] - ox, b[1] - oy, b[2] - ox, b[3] - oy], [255, 0, 170]);
      for (const g of v.guides ?? []) hline(c, g - oy, 0, c.width, [0, 120, 255]);
      const file = join(dir, `${screen}-${k + 1}-${v.rule}.png`);
      writeFileSync(file, encodePng(c));
      v.crop = relative(ROOT, file);
    });
  }
  if (!settled) console.log(`  (${screen}: the screen kept changing; checked the last probe)`);
  const r: ScreenResult = {
    screen,
    theme: ctx.theme,
    lang: ctx.lang,
    story: SCREENS[screen],
    violations: vs,
    probe: relative(ROOT, join(dir, `${screen}.probe.json`)),
    ms: Date.now() - t0,
  };
  console.log(`  ${screen} [${ctx.theme}/${ctx.lang}]: ${vs.length ? `${vs.length} violation(s)` : "ok"}`);
  for (const v of vs) console.log(`    ${violationLine(v)}`);
  return r;
}

const once = opt("--once");
if (once) {
  ctx = { theme: opt("--theme") ?? "current", lang: opt("--lang") ?? "current" };
  const r = await check(once);
  process.exit(r.violations.length ? 1 : 0);
}

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.method !== "POST" || req.url !== "/check") {
      res.writeHead(404).end();
      return;
    }
    const screen = String((JSON.parse(body || "{}") as { screen?: string }).screen ?? "unnamed");
    check(screen)
      .then((r) => {
        results.push(r);
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ violations: r.violations.length }));
      })
      .catch((e: Error) => {
        results.push({
          screen,
          theme: ctx.theme,
          lang: ctx.lang,
          story: SCREENS[screen],
          violations: [
            { rule: "text-cut", elements: [], measured: 0, limit: 0, message: `probe failed: ${e.message}`, boxes: [] },
          ],
          ms: 0,
        });
        res.writeHead(500).end(e.message);
      });
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;
const maestro = process.env.MAESTRO ?? "maestro";

for (const theme of themes)
  for (const lang of langs) {
    ctx = { theme, lang };
    if (!(await deviceUp(serial))) {
      flows.push({
        theme,
        lang,
        ok: false,
        error: `${serial} is gone (emulator stopped?)`,
        missing: Object.keys(SCREENS),
      });
      console.log(`tour ${theme}/${lang}: ${serial} is gone, not run`);
      continue;
    }
    console.log(`tour ${theme}/${lang}`);
    const before = results.length;
    const code = await new Promise<number>((done) => {
      const p = spawn(
        maestro,
        [
          "--device",
          serial,
          "test",
          "-e",
          `LAYOUT_URL=http://localhost:${port}`,
          "-e",
          `THEME=${theme}`,
          "-e",
          `UI_LANG=${lang}`,
          ...extra,
          "--format",
          "junit",
          "--output",
          join(out, `maestro-${theme}-${lang}.xml`),
          flow,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let log = "";
      p.stdout.on("data", (c) => (log += c));
      p.stderr.on("data", (c) => (log += c));
      p.on("close", (c) => {
        writeFileSync(join(out, `maestro-${theme}-${lang}.log`), log);
        done(c ?? 1);
      });
    });
    const seen = new Set(results.slice(before).map((r) => r.screen));
    const missing = Object.keys(SCREENS).filter((s) => !seen.has(s));
    flows.push({
      theme,
      lang,
      ok: code === 0,
      error:
        code === 0
          ? undefined
          : `maestro exit ${code} (log: ${relative(ROOT, join(out, `maestro-${theme}-${lang}.log`))})`,
      missing,
    });
    if (code !== 0) console.log(`  tour failed (exit ${code}); not checked: ${missing.join(", ") || "-"}`);
  }
server.close();

writeFileSync(junitPath, junit(results, flows, relative(ROOT, flow)));
writeFileSync(join(out, "report.md"), markdown(results, flows));
writeFileSync(join(out, "results.json"), JSON.stringify({ results, flows }, null, 1));
const bad = results.reduce((n, r) => n + r.violations.length, 0);
console.log(
  `\n${results.length} screen checks, ${bad} violation(s), ${flows.filter((f) => !f.ok || f.missing.length).length} failed tour(s). JUnit: ${relative(ROOT, junitPath)}; report: ${relative(ROOT, join(out, "report.md"))}`,
);
process.exit(bad || flows.some((f) => !f.ok || f.missing.length) ? 1 : 0);
