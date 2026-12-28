// Story registry: derive requirements/stories.json and requirements/decisions.json from docs/requirements/stories.sdoc
// and docs/requirements/decisions.sdoc. The .sdoc files are the source. The JSON is derived, hash-locked and never
// edited by hand.
//   pnpm trace:stories-sync            regenerate the JSON
//   pnpm trace:stories-sync --check    fail if the committed JSON differs from the .sdoc sources (CI)
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSdoc } from "./sdoc.ts";
export const LEVELS = ["unit", "int", "e2e-web", "e2e-device", "device-lab"] as const;
export type Level = (typeof LEVELS)[number];
export const ROUNDS = ["now", "R+1", "pilot", "later"] as const;
export type Round = (typeof ROUNDS)[number];
export const STATUSES = ["done", "done-code", "partial", "missing", "broken"] as const;
export type Status = (typeof STATUSES)[number];

export interface Ac {
  n: number;
  level: Level;
  text: string;
}
export interface Story {
  title: string;
  pri: string;
  round: Round | null;
  status: Status | null;
  ui: boolean;
  acs: Ac[];
  /** Decision id that moved the story out of "now" (or that set its target round), e.g. "D22"; null when none is named. */
  deferred_by: string | null;
  deprecated?: true;
  merged_into?: string;
}
export interface StoriesFile {
  source: { file: string; sha256: string };
  content_sha256: string;
  stories: Record<string, Story>;
}
export interface DecisionsFile {
  source: { file: string; sha256: string };
  ids: string[];
}

const ROOT = join(import.meta.dirname, "../..");
const REQ_DIR = join(ROOT, "requirements");
const STORIES_SDOC = "docs/requirements/stories.sdoc";
const DECISIONS_SDOC = "docs/requirements/decisions.sdoc";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** The ACCEPTANCE field: one criterion per paragraph, "AC<n> [<level>] <text>", numbered 1, 2, 3 ... in order. */
export function parseAcceptance(id: string, text: string): Ac[] {
  const acs: Ac[] = [];
  for (const para of text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean)) {
    const m = /^AC(\d+) \[([a-z0-9-]+)\] (.+)$/.exec(para);
    if (!m) throw new Error(`${id}: acceptance criterion must read "AC<n> [<level>] <text>": ${para.slice(0, 80)}`);
    if (!LEVELS.includes(m[2] as Level)) throw new Error(`${id}/AC${m[1]}: unknown level ${m[2]}`);
    if (+m[1]! !== acs.length + 1) throw new Error(`${id}: AC${m[1]} out of order (expected AC${acs.length + 1})`);
    acs.push({ n: acs.length + 1, level: m[2] as Level, text: m[3]! });
  }
  return acs;
}

export function parseStories(sdoc: string): Record<string, Story> {
  const out: Record<string, Story> = {};
  for (const n of parseSdoc(sdoc).filter((x) => x.tag === "STORY")) {
    const f = n.fields;
    const id = f.UID ?? "";
    if (!/^US-\d{3}[a-z]?$/.test(id)) throw new Error(`bad story id ${id}`);
    if (out[id]) throw new Error(`duplicate story id ${id}`);
    const title = f.TITLE ?? "";
    if (/^DEPRECATED\b/.test(title)) {
      out[id] = {
        title,
        pri: "",
        round: null,
        status: null,
        ui: false,
        acs: [],
        deferred_by: f.DECIDED_BY ?? null,
        deprecated: true,
      };
      if (f.MERGED_INTO) out[id]!.merged_into = f.MERGED_INTO;
      continue;
    }
    if (!ROUNDS.includes(f.ROUND as Round)) throw new Error(`${id}: ROUND must be one of ${ROUNDS.join(", ")}`);
    if (!STATUSES.includes(f.STATUS as Status)) throw new Error(`${id}: STATUS must be one of ${STATUSES.join(", ")}`);
    if (!f.ACCEPTANCE) throw new Error(`${id}: no ACCEPTANCE`);
    out[id] = {
      title,
      pri: f.PRIORITY ?? "",
      round: f.ROUND as Round,
      status: f.STATUS as Status,
      ui: f.UI === "yes",
      acs: parseAcceptance(id, f.ACCEPTANCE),
      deferred_by: f.DECIDED_BY ?? null,
    };
  }
  return out;
}

export function parseDecisions(sdoc: string): string[] {
  const ids = parseSdoc(sdoc)
    .filter((x) => x.tag === "DECISION")
    .map((x) => x.fields.UID!);
  return [...new Set(ids)].sort((a, b) => +a.slice(1) - +b.slice(1));
}

export const contentHash = (stories: Record<string, Story>) => sha(JSON.stringify(stories));

export function buildFiles(
  storiesSdoc: string,
  decisionsSdoc: string,
): { stories: StoriesFile; decisions: DecisionsFile } {
  const stories = parseStories(storiesSdoc);
  return {
    stories: {
      source: { file: STORIES_SDOC, sha256: sha(storiesSdoc) },
      content_sha256: contentHash(stories),
      stories,
    },
    decisions: { source: { file: DECISIONS_SDOC, sha256: sha(decisionsSdoc) }, ids: parseDecisions(decisionsSdoc) },
  };
}

/** Structural check of stories.json. Returns errors. */
export function validateStoriesFile(f: StoriesFile, decisions?: DecisionsFile): string[] {
  const e: string[] = [];
  if (!f?.source?.sha256 || typeof f.content_sha256 !== "string" || typeof f.stories !== "object")
    return ["stories.json: missing source / content_sha256 / stories"];
  if (contentHash(f.stories) !== f.content_sha256)
    e.push("stories.json: content hash mismatch (hand-edited? regenerate with pnpm trace:stories-sync)");
  for (const [id, s] of Object.entries(f.stories)) {
    if (!/^US-\d{3}[a-z]?$/.test(id)) e.push(`${id}: bad id`);
    if (s.deprecated) continue;
    if (!ROUNDS.includes(s.round as Round)) e.push(`${id}: bad round ${s.round}`);
    if (!STATUSES.includes(s.status as Status)) e.push(`${id}: bad status ${s.status}`);
    if (!Array.isArray(s.acs) || s.acs.length === 0) e.push(`${id}: no ACs`);
    s.acs?.forEach((a, i) => {
      if (a.n !== i + 1) e.push(`${id}: AC numbering broken at ${i + 1}`);
      if (!LEVELS.includes(a.level)) e.push(`${id}/AC${a.n}: bad level ${a.level}`);
    });
    if (s.deferred_by !== null && !/^D\d{1,3}$/.test(s.deferred_by)) e.push(`${id}: bad deferred_by ${s.deferred_by}`);
    if (s.deferred_by && decisions && !decisions.ids.includes(s.deferred_by))
      e.push(`${id}: deferred_by ${s.deferred_by} is not in decisions.json`);
  }
  return e;
}

const stable = (x: unknown) => JSON.stringify(x, null, 1) + "\n";

if (import.meta.main) {
  const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
  const gen = buildFiles(read(STORIES_SDOC), read(DECISIONS_SDOC));
  const errs = validateStoriesFile(gen.stories, gen.decisions);
  if (errs.length) {
    console.log(errs.join("\n"));
    process.exit(1);
  }
  const storiesPath = join(REQ_DIR, "stories.json");
  const decisionsPath = join(REQ_DIR, "decisions.json");
  if (process.argv.includes("--check")) {
    const drift: string[] = [];
    if (stable(gen.stories) !== readFileSync(storiesPath, "utf8"))
      drift.push(`requirements/stories.json differs from ${STORIES_SDOC}`);
    if (stable(gen.decisions) !== readFileSync(decisionsPath, "utf8"))
      drift.push(`requirements/decisions.json differs from ${DECISIONS_SDOC}`);
    if (drift.length) {
      console.log(`${drift.join("\n")}\nrun pnpm trace:stories-sync and commit`);
      process.exit(1);
    }
    console.log(
      `stories.json OK (${Object.keys(gen.stories.stories).length} stories, ${gen.decisions.ids.length} decisions)`,
    );
  } else {
    writeFileSync(storiesPath, stable(gen.stories));
    writeFileSync(decisionsPath, stable(gen.decisions));
    const s = Object.values(gen.stories.stories).filter((x) => !x.deprecated);
    const now = s.filter((x) => x.round === "now");
    console.log(
      `synced ${s.length} stories (${now.length} now, ${now.reduce((n, x) => n + x.acs.length, 0)} now-ACs), ${gen.decisions.ids.length} decisions`,
    );
  }
}
