// requirements/usability.json: per ui story the latest usability review (a person or an agent works through the task on
// the running app, emulator or console in a browser). Schema (keys starting with "$" are comments):
//   { "US-231": { "result": "pass" | "open-major" | "open-blocker", "date": "YYYY-MM-DD",
//                 "reviewer"?: "agent" | "human" | "agent+human", "findings"?: { "blocker": 0, "major": 0, "minor": 2 } } }
// "result" is the worst open finding: open-blocker (fails a branch merge), open-major (fails a release), pass.
//   node tools/trace/usability.ts            validate the committed file
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { StoriesFile } from "./stories-sync.ts";

export const RESULTS = ["pass", "open-major", "open-blocker"] as const;
export interface UsabilityRecord {
  result: (typeof RESULTS)[number];
  date: string;
  reviewer?: "agent" | "human" | "agent+human";
  findings?: { blocker: number; major: number; minor: number };
}
export type UsabilityFile = Record<string, UsabilityRecord | string>;

const KEYS = new Set(["result", "date", "reviewer", "findings"]);

export function validateUsability(f: UsabilityFile, stories: StoriesFile): string[] {
  const e: string[] = [];
  if (typeof f !== "object" || f === null || Array.isArray(f)) return ["not an object"];
  const today = new Date().toISOString().slice(0, 10);
  for (const [id, v] of Object.entries(f)) {
    if (id.startsWith("$")) continue;
    const s = stories.stories[id];
    if (!s) {
      e.push(`${id}: unknown story`);
      continue;
    }
    if (typeof v !== "object" || v === null) {
      e.push(`${id}: record must be an object`);
      continue;
    }
    if (!s.ui) e.push(`${id}: not a ui story (no usability record expected)`);
    for (const k of Object.keys(v)) if (!KEYS.has(k)) e.push(`${id}: unknown field ${k}`);
    if (!RESULTS.includes(v.result)) e.push(`${id}: result must be one of ${RESULTS.join(" | ")}`);
    if (typeof v.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v.date) || Number.isNaN(Date.parse(v.date)))
      e.push(`${id}: date must be YYYY-MM-DD`);
    else if (v.date > today) e.push(`${id}: date ${v.date} is in the future`);
    if (v.reviewer !== undefined && !["agent", "human", "agent+human"].includes(v.reviewer))
      e.push(`${id}: bad reviewer`);
    if (v.findings !== undefined) {
      const fd = v.findings;
      if (
        !["blocker", "major", "minor"].every(
          (k) => Number.isInteger((fd as Record<string, unknown>)[k]) && (fd as Record<string, number>)[k]! >= 0,
        )
      )
        e.push(`${id}: findings needs integer blocker/major/minor`);
      else if (
        (fd.blocker > 0 && v.result !== "open-blocker") ||
        (fd.blocker === 0 && fd.major > 0 && v.result !== "open-major") ||
        (fd.blocker + fd.major === 0 && v.result !== "pass")
      )
        e.push(`${id}: result ${v.result} contradicts findings (blocker ${fd.blocker}, major ${fd.major})`);
    }
  }
  return e;
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "../..");
  const f = JSON.parse(readFileSync(join(root, "requirements/usability.json"), "utf8")) as UsabilityFile;
  const s = JSON.parse(readFileSync(join(root, "requirements/stories.json"), "utf8")) as StoriesFile;
  const e = validateUsability(f, s);
  if (e.length) {
    console.log(e.join("\n"));
    process.exit(1);
  }
  console.log(`usability.json OK (${Object.keys(f).filter((k) => !k.startsWith("$")).length} records)`);
}
