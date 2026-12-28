// XG-SM-5 numbers from the fixture build's INS lines (LEADFAIR_INS {json} in logcat): capture -> toast,
// capture -> stored, on-device OCR time, crop sizes and IoU. Markdown on stdout.
import { readFileSync } from "node:fs";

type Ev = { name: string; t: number; key?: string; path?: string; [k: string]: unknown };
const evs: Ev[] = readFileSync(process.argv[2]!, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => {
    try {
      return JSON.parse(l.replace(/^LEADFAIR_INS /, ""));
    } catch {
      return null;
    }
  })
  .filter(Boolean);
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]! : NaN;
};
const pair = (from: string, to: string, path?: string) => {
  const start = new Map<string, number>();
  const d: number[] = [];
  for (const e of evs) {
    if (!e.key) continue;
    if (e.name === from && (!path || e.path === path)) start.set(e.key, e.t);
    else if (e.name === to && start.has(e.key)) {
      d.push(e.t - start.get(e.key)!);
      start.delete(e.key);
    }
  }
  return d;
};
const row = (label: string, d: number[], target: string) =>
  `| ${label} | ${d.length} | ${Math.round(pct(d, 0.5))} | ${Math.round(pct(d, 0.95))} | ${target} |`;
const ocr = evs.filter((e) => e.name === "ocr.done").map((e) => Number(e.ms));
const crops = evs.filter((e) => e.name === "en1.crop");
const ious = crops.map((e) => e.iou).filter((x): x is number => typeof x === "number");
const ready = evs.filter((e) => e.name === "camera.ready").map((e) => Number(e.startMs));
console.log(
  `# XG-SM-5 on the emulator (fixture frames as NV21 + rotation 90 through the camera code path, INS) — ${new Date().toISOString()}\n`,
);
console.log("| Path | n | p50 ms | p95 ms | Target (reference phone) |\n|---|---|---|---|---|");
console.log(row("Badge/QR decode -> toast", pair("capture.shutter", "toast.shown", "code"), "<= 300"));
console.log(row("Card auto-capture -> toast", pair("capture.shutter", "toast.shown", "card"), "<= 800"));
console.log(row("Card capture -> stored", pair("capture.shutter", "capture.stored", "card"), "-"));
const stored = evs.filter((e) => e.name === "capture.stored" && typeof e.seenToStoredMs === "number");
const seen = stored.map((e) => Number(e.seenToStoredMs));
const conv = stored.map((e) => Number(e.convertMs));
console.log(
  `| Card first seen -> stored (detection + 400 ms hold + gate + YUV->ARGB + rotate + warp + encrypt) | ${seen.length} | ${Math.round(pct(seen, 0.5))} | ${Math.round(pct(seen, 0.95))} | - |`,
);
console.log(
  `| of which YUV -> ARGB conversion (camera path, rotation ${[...new Set(stored.map((e) => e.rotation))].join("/")}) | ${conv.length} | ${Math.round(pct(conv, 0.5))} | ${Math.round(pct(conv, 0.95))} | - |`,
);
console.log(
  `| On-device OCR (native, after the crop) | ${ocr.length} | ${Math.round(pct(ocr, 0.5))} | ${Math.round(pct(ocr, 0.95))} | name <= 1500 after capture (device-lab) |`,
);
console.log(
  `| Camera/fixture source ready after mount | ${ready.length} | ${Math.round(pct(ready, 0.5))} | ${Math.round(pct(ready, 0.95))} | <= 1000 warm (device-lab) |`,
);
console.log(
  `\nCrops: ${crops.length}, IoU vs labels n=${ious.length} min=${ious.length ? Math.min(...ious) : "-"}; max size ${Math.max(0, ...crops.map((c) => Number(c.bytes)))} B.`,
);
