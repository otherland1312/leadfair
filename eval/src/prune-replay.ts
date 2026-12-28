// Delete replay fixtures that no card of the published datasets uses any more (after a dataset or
// prompt change and a `--record-missing` run).
//   node eval/src/prune-replay.ts [--dry-run]
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { CardPipeline } from "@leadfair/extraction";
import { RecordReplayClient } from "@leadfair/llm-gateway";
import { loadDataset } from "./run.ts";

process.env.LEADFAIR_ENV ??= "dev";
const root = resolve(import.meta.dirname, "../..");
const replayDir = join(root, "eval/replay");
const used = new Set<string>();
const client = new RecordReplayClient({
  inner: null,
  mode: "replay",
  dir: replayDir,
  onCall: (c) => void used.add(c.requestHash),
});
const pipeline = new CardPipeline(client);
const datasets = readdirSync(join(root, "eval/datasets")).map((d) => join(root, "eval/datasets", d));
for (const gt of loadDataset(datasets.join(","))) {
  const image = { mediaType: "image/jpeg" as const, base64: readFileSync(gt.file).toString("base64") };
  await pipeline
    .extract(
      { image, ocrText: gt.deviceOcr, qrText: gt.deviceQr },
      { tenant: { id: "eval-synthetic", residency: "eu", nonEuOptIn: true } },
    )
    .catch(() => undefined);
}
let removed = 0;
for (const task of readdirSync(replayDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)) {
  for (const f of readdirSync(join(replayDir, task))) {
    if (used.has(f.replace(/\.json$/, ""))) continue;
    removed++;
    if (!process.argv.includes("--dry-run")) rmSync(join(replayDir, task, f));
  }
}
console.log(
  `${used.size} fixtures in use, ${removed} unused ${process.argv.includes("--dry-run") ? "(dry run, kept)" : "removed"}`,
);
