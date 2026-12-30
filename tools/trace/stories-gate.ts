// Story gate. Inputs: requirements/stories.json and decisions.json (generated from docs/requirements/*.sdoc),
// usability.json, stories-baseline.json, the test sources (static tags) and JUnit results from every runner.
//   pnpm gate:stories                       unit JUnit + any junit-*.xml in the repo root, all now-stories, baseline on
//   node tools/trace/stories-gate.ts [--junit a.xml,int=b.xml,e2e-web=c.xml,e2e-device=d.xml]
//        [--mode branch|release|report] [--no-baseline] [--base-ref origin/main] [--report trace-report.md]
//        [--write-baseline] [--no-evidence]
// Modes: branch (a merge into the main branch: the baseline allow-list applies), release (no allow-list, status must be
// honest), report (print and write the report, never fail: pull requests from forks). The older names wp and master
// still work as branch and release.
// Device evidence: CI has no Android emulator, so Maestro JUnit from emulator or device-lab runs is committed as
// requirements/evidence/<name>-device.xml (e2e-device) or <name>-device-lab.xml (device-lab) and read on every run.
// Links: StrictDoc markers in the test sources: a range (scope=range_start ... scope=range_end) with the UID
// US-208-AC2 around a test or a describe block, or a file marker (scope=file). See tools/trace/markers.ts. A JUnit
// case proves the criteria of the markers around its declaration, found by its file and name; the ids in a test name
// count for nothing. A marker with a bare story US-208 is reporting only. The rendered requirement pages list the
// linked tests under each criterion (criteria-tests.ts).
// Rules:
//   G1 a marker in a test source names a US id or AC number not in stories.json                -> fail (always)
//   G2 a now-story's gating AC (unit/int/e2e-web/e2e-device) has no passing tagged case at its level or higher
//      -> fail unless the AC is on the committed baseline allow-list (branch mode); release mode ignores the baseline
//   G3 a tagged case of a now-story fails or is skipped                                        -> fail (always)
//   G4 a story leaves round=now (or is deleted / DEPRECATED) without DECIDED_BY = a decision id in decisions.json -> fail
//   G5 status=done while G2 fails, or status!=done while all gating ACs pass                    -> fail in release mode,
//      else warning
//   G6 a ui now-story has no usability record in usability.json, or open-blocker (branch) / not pass (release) -> fail
//      unless the story is on the baseline usability list (branch mode)
//   G7 device-lab ACs: reported only (release job)        G8 tags of non-now stories: reported only
// Baseline (ratchet): stories-baseline.json lists the now-ACs and ui stories that fail today. An entry that passes must be
// removed (stale entry = fail), and with --base-ref an entry not on the base branch's list fails unless that AC is new to
// "now".
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import {
  LEVELS,
  validateStoriesFile,
  type DecisionsFile,
  type Level,
  type StoriesFile,
  type Story,
} from "./stories-sync.ts";
import { validateUsability, type UsabilityFile, type UsabilityRecord } from "./usability.ts";
import { allUids, caseUids, declarations, fileLinks, linkedFile, linkedFiles, type LinkedFile } from "./markers.ts";

export type Mode = "branch" | "release" | "report";
export interface Case {
  name: string;
  level: Level;
  status: "pass" | "fail" | "skip";
  file?: string;
  /** the enclosing suite names and the own name, for finding the test's declaration (markers.ts caseUids) */
  path?: string[];
  /** Playwright: the test file, relative to the test folder */
  classname?: string;
  /** the StrictDoc UIDs the case proves (markers.ts caseUids); a case without them proves nothing */
  uids?: string[];
}
export interface Baseline {
  $comment?: string;
  now_stories: string[];
  acs: string[];
  usability: string[];
}
export interface StaticTag {
  file: string;
  story: string;
  ac: number | null;
}
export type AcState = "covered" | "failing" | "low-level" | "tagged" | "missing" | "not-gating";
export interface AcRow {
  key: string;
  level: Level;
  state: AcState;
  allowed: boolean;
  passing: string[];
  failing: string[];
}
export interface StoryRow {
  id: string;
  title: string;
  status: string;
  ui: boolean;
  acs: AcRow[];
  usability: { record: UsabilityRecord | null; ok: boolean; allowed: boolean } | null;
  green: boolean;
}
export interface GateResult {
  errors: string[];
  warnings: string[];
  rows: StoryRow[];
  nonNowTags: string[];
  deviceLab: AcRow[];
  failingBaseline: { acs: string[]; usability: string[] };
}

export const GATING: Level[] = ["unit", "int", "e2e-web", "e2e-device"];
/** Does a passing case at level `got` prove an AC tagged `need`? unit < int < e2e-web | e2e-device < device-lab, where the web
 *  and device branches do not satisfy each other (a Playwright run proves nothing about the phone) and device-lab only
 *  extends the device branch. */
export function satisfies(got: Level, need: Level): boolean {
  const ok: Record<Level, Level[]> = {
    unit: ["unit", "int", "e2e-web", "e2e-device", "device-lab"],
    int: ["int", "e2e-web", "e2e-device", "device-lab"],
    "e2e-web": ["e2e-web"],
    "e2e-device": ["e2e-device", "device-lab"],
    "device-lab": ["device-lab"],
  };
  return ok[need].includes(got);
}

/** A story or criterion UID as a tag: US-208 -> story US-208, US-208-AC2 -> story US-208, AC 2. Else null. */
export function storyTag(uid: string): { story: string; ac: number | null } | null {
  const m = /^(US-\d{3}[a-z]?)(?:-AC(\d+))?$/.exec(uid);
  return m ? { story: m[1]!, ac: m[2] ? Number(m[2]) : null } : null;
}
export const tagsOf = (uids: Iterable<string>) =>
  [...uids].flatMap((u) => {
    const t = storyTag(u);
    return t ? [t] : [];
  });

const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&amp;/g, "&");
const attr = (attrs: string, k: string) => {
  const m = new RegExp(`\\b${k}="([^"]*)"`).exec(attrs);
  return m ? decode(m[1]!) : undefined;
};

/** Level of a case from its source file when the JUnit file carries no explicit level. */
export function levelFromFile(file: string | undefined): Level {
  if (!file) return "unit";
  if (/\.(int|ps)\.test\.ts$/.test(file)) return "int";
  if (/\.spec\.ts$/.test(file)) return "e2e-web";
  if (/\.ya?ml$/.test(file)) return "e2e-device";
  return "unit";
}

/** JUnit from node --test, Playwright or Maestro -> cases; the case name includes the enclosing suite names.
 *  Attribute values may contain a raw ">" (node does not escape it), so attributes are matched as quoted strings. */
export function junitCases(xml: string, level?: Level): Case[] {
  const out: Case[] = [];
  const suites: string[] = [];
  let cur: Case | null = null;
  for (const m of xml.matchAll(/<(\/?)(testsuite|testcase|failure|error|skipped)\b((?:[^>"]|"[^"]*")*?)(\/?)>/g)) {
    const [, close, tag, attrs = "", selfClose] = m;
    if (tag === "testsuite") {
      if (close) suites.pop();
      else if (!selfClose) suites.push(attr(attrs, "name") ?? "");
      continue;
    }
    if (tag === "testcase") {
      if (close) {
        if (cur) out.push(cur);
        cur = null;
        continue;
      }
      const file = attr(attrs, "file");
      const st = (attr(attrs, "status") ?? "").toUpperCase(); // Maestro: SUCCESS / ERROR / FAILED / SKIPPED
      const title = attr(attrs, "name") ?? "";
      const c: Case = {
        name: [...suites, title].join(" > "),
        path: [...suites, ...title.split(" › ")],
        level: level ?? levelFromFile(file),
        status:
          attr(attrs, "failure") !== undefined || st === "ERROR" || st === "FAILED" || st === "FAILURE"
            ? "fail"
            : st === "SKIPPED"
              ? "skip"
              : "pass",
      };
      if (file) c.file = file;
      const cls = attr(attrs, "classname");
      if (cls) c.classname = cls;
      if (selfClose) out.push(c);
      else cur = c;
      continue;
    }
    if (cur && !close) cur.status = tag === "skipped" ? (cur.status === "fail" ? "fail" : "skip") : "fail";
  }
  return out;
}

const SKIP = new Set(["node_modules", "dist", ".git", ".turbo", "requirements", "datasets", "replay", ".data"]);
/** Test sources, relative to root: node/Playwright test files and Maestro flows. tools/trace is skipped (its fixtures
 *  are not story tests). The rendered requirement pages list the tests of each criterion from the same files
 *  (criteria-tests.ts). */
export function testSources(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const n of readdirSync(dir).sort()) {
      if (SKIP.has(n) || n.startsWith(".")) continue;
      const p = join(dir, n);
      const rel = relative(root, p);
      if (rel === join("tools", "trace")) continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(test|spec)\.tsx?$/.test(n) || (/\.ya?ml$/.test(n) && rel.split("/").includes("e2e"))) out.push(rel);
    }
  };
  walk(root);
  return out;
}

/** The story and criterion UIDs that the markers of each test source name. */
export function staticTags(root: string, files?: LinkedFile[]): StaticTag[] {
  const lf = files ?? testSources(root).map((rel) => linkedFile(root, rel));
  return lf.flatMap((f) => tagsOf(allUids(f.links)).map((t) => ({ file: f.file, ...t })));
}

/** Maestro flows: a flow with story markers needs a `name:` (the JUnit case is found by its file or its name), and
 *  the ids live in the marker, not in `name:` or `tags:`. Sub-flows (_name.yaml, _harness/) are exempt from name:. */
export function flowTagErrors(rel: string, text: string): string[] {
  const e: string[] = [];
  const helper = rel.split("/").some((p) => p.startsWith("_")); // a sub-flow (runFlow) makes no JUnit case
  if (!helper && tagsOf(allUids(fileLinks(text))).length && !declarations(rel, text).length)
    e.push(`(G1) ${rel}: a flow with a story marker needs a name:`);
  const head = text.split(/^---\s*$/m)[0] ?? "";
  for (const l of head.split("\n"))
    if (/^(name:|\s+-\s)/.test(l) && /\bUS-\d{3}[a-z]?(?:\/AC\d+)?(?![\w-])/.test(l))
      e.push(
        `(G1) ${rel}: "${l.trim()}": a story id in name: or tags: links nothing, use a "# @relation(..., scope=file)" marker`,
      );
  return e;
}

/** Flow-lint errors for all Maestro flows under apps/mobile/e2e (helpers in _harness included). */
export function flowLint(root: string): string[] {
  const dir = join(root, "apps/mobile/e2e");
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.ya?ml$/.test(n)) out.push(...flowTagErrors(relative(root, p), readFileSync(p, "utf8")));
    }
  };
  walk(dir);
  return out;
}

export interface GateInput {
  stories: StoriesFile;
  decisions: DecisionsFile;
  usability: UsabilityFile;
  baseline: Baseline | null;
  cases: Case[];
  tags: StaticTag[];
  mode: Mode;
  /** files of the base branch (--base-ref), for G4 and the baseline ratchet */
  base?: { stories?: StoriesFile; baseline?: Baseline } | undefined;
  /** flowLint() output */
  flowErrors?: string[];
}

const isNow = (s: Story | undefined) => !!s && !s.deprecated && s.round === "now";
const acKey = (id: string, n: number) => `${id}/AC${n}`;

export function storyGate(inp: GateInput): GateResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const { stories } = inp.stories;
  const useBaseline = inp.mode !== "release" && inp.baseline !== null;
  const allowAc = new Set(useBaseline ? inp.baseline!.acs : []);
  const allowUx = new Set(useBaseline ? inp.baseline!.usability : []);
  const decisionIds = new Set(inp.decisions.ids);

  for (const e of validateStoriesFile(inp.stories, inp.decisions)) errors.push(`(schema) ${e}`);
  for (const e of validateUsability(inp.usability, inp.stories)) errors.push(`(G6) usability.json: ${e}`);
  errors.push(...(inp.flowErrors ?? []));

  // G1: unknown ids, in sources and in JUnit names
  const unknown = new Set<string>();
  const checkTag = (where: string, t: { story: string; ac: number | null }) => {
    const s = stories[t.story];
    if (!s) unknown.add(`${where}: unknown story ${t.story}`);
    else if (t.ac !== null && (s.deprecated || t.ac < 1 || t.ac > s.acs.length))
      unknown.add(`${where}: ${t.story} has no AC${t.ac}`);
  };
  for (const t of inp.tags) checkTag(t.file, t);
  for (const u of unknown) errors.push(`(G1) ${u}`);

  // Evidence per AC key
  const pass = new Map<string, Case[]>();
  const fail = new Map<string, Case[]>();
  const nonNow = new Set<string>();
  for (const c of inp.cases) {
    for (const t of tagsOf(c.uids ?? [])) {
      const s = stories[t.story];
      if (!s) continue;
      if (!isNow(s))
        nonNow.add(
          `${t.ac ? acKey(t.story, t.ac) : t.story} (${s.deprecated ? "deprecated" : s.round}) in "${c.name.slice(0, 80)}"`,
        );
      const k = t.ac === null ? t.story : acKey(t.story, t.ac);
      // G3: a tagged case of a now-story (bare or AC tag) fails or is skipped
      if (c.status !== "pass" && isNow(s))
        errors.push(`(G3) ${k}: case ${c.status === "skip" ? "skipped" : "failed"}: "${c.name.slice(0, 100)}"`);
      if (t.ac === null) continue;
      const m = c.status === "pass" ? pass : fail;
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(c);
    }
  }
  for (const t of inp.tags)
    if (stories[t.story] && !isNow(stories[t.story]))
      nonNow.add(
        `${t.ac ? acKey(t.story, t.ac) : t.story} (${stories[t.story]!.deprecated ? "deprecated" : stories[t.story]!.round}) in ${t.file}`,
      );
  const staticKeys = new Set(inp.tags.filter((t) => t.ac !== null).map((t) => acKey(t.story, t.ac!)));

  // G4: silent descoping
  const prevNow = inp.base?.stories
    ? Object.keys(inp.base.stories.stories).filter((id) => isNow(inp.base!.stories!.stories[id]))
    : (inp.baseline?.now_stories ?? []);
  for (const id of prevNow) {
    const s = stories[id];
    if (!s)
      errors.push(`(G4) ${id} was a now-story and was deleted (ids are stable: mark it DEPRECATED with a decision id)`);
    else if (!isNow(s) && !(s.deferred_by && decisionIds.has(s.deferred_by)))
      errors.push(
        `(G4) ${id} left round=now (${s.deprecated ? "DEPRECATED" : s.round}) without a decision id (deferred_by=${s.deferred_by ?? "null"})`,
      );
  }

  // Baseline sanity + ratchet
  const nowAcKeys = new Set<string>();
  for (const [id, s] of Object.entries(stories))
    if (isNow(s)) for (const a of s.acs) if (GATING.includes(a.level)) nowAcKeys.add(acKey(id, a.n));
  if (inp.baseline) {
    for (const k of inp.baseline.acs)
      if (!nowAcKeys.has(k))
        errors.push(`(baseline) ${k} is not a gating now-AC: remove it from stories-baseline.json`);
    for (const id of inp.baseline.usability)
      if (!isNow(stories[id]) || !stories[id]!.ui)
        errors.push(`(baseline) usability ${id} is not a ui now-story: remove it`);
    const b = inp.base?.baseline;
    if (b) {
      const baseNow = new Set<string>();
      const bs = inp.base?.stories?.stories ?? {};
      for (const [id, s] of Object.entries(bs))
        if (isNow(s)) for (const a of s.acs) if (GATING.includes(a.level)) baseNow.add(acKey(id, a.n));
      const had = new Set(b.acs);
      for (const k of inp.baseline.acs)
        if (!had.has(k) && baseNow.has(k))
          errors.push(
            `(baseline) ${k} was added to the allow-list (it may only shrink; the AC was already a now-AC on the base branch)`,
          );
      const hadUx = new Set(b.usability);
      for (const id of inp.baseline.usability)
        if (!hadUx.has(id) && isNow(bs[id]) && bs[id]!.ui)
          errors.push(`(baseline) usability ${id} was added to the allow-list (it may only shrink)`);
    }
  }

  // G2, G5, G6 per now-story
  const rows: StoryRow[] = [];
  const deviceLab: AcRow[] = [];
  const failingBaseline = { acs: [] as string[], usability: [] as string[] };
  for (const [id, s] of Object.entries(stories).sort(([a], [b]) => a.localeCompare(b))) {
    if (!isNow(s)) continue;
    const acs: AcRow[] = s.acs.map((a) => {
      const key = acKey(id, a.n);
      const p = pass.get(key) ?? [];
      const f = fail.get(key) ?? [];
      const ok = p.filter((c) => satisfies(c.level, a.level));
      const state: AcState = !GATING.includes(a.level)
        ? "not-gating"
        : f.length
          ? "failing"
          : ok.length
            ? "covered"
            : p.length
              ? "low-level"
              : staticKeys.has(key)
                ? "tagged"
                : "missing";
      return {
        key,
        level: a.level,
        state,
        allowed: allowAc.has(key),
        passing: [...new Set(ok.map((c) => `${c.level}: ${c.name}`))],
        failing: f.map((c) => c.name),
      };
    });
    for (const r of acs) {
      if (r.state === "not-gating") {
        deviceLab.push(r);
        continue;
      }
      if (r.state !== "covered") failingBaseline.acs.push(r.key);
      if (r.state === "covered") {
        if (r.allowed)
          errors.push(
            `(baseline) ${r.key} now passes: remove it from stories-baseline.json (the allow-list only shrinks)`,
          );
      } else if (!r.allowed) {
        const why =
          r.state === "low-level"
            ? `only passing below ${r.level}`
            : r.state === "tagged"
              ? `tagged but no JUnit result at ${r.level}`
              : r.state === "failing"
                ? "tagged case fails"
                : `no tagged test at ${r.level}`;
        errors.push(`(G2) ${r.key} [${r.level}]: ${why}`);
      }
    }
    let usability: StoryRow["usability"] = null;
    if (s.ui) {
      const rec = (inp.usability[id] as UsabilityRecord | undefined) ?? null;
      const ok = !!rec && (inp.mode === "release" ? rec.result === "pass" : rec.result !== "open-blocker");
      usability = { record: rec, ok, allowed: allowUx.has(id) };
      if (!ok) failingBaseline.usability.push(id);
      if (ok && usability.allowed && rec!.result === "pass")
        errors.push(`(baseline) usability ${id} has a passing usability record: remove it from stories-baseline.json`);
      if (!ok && !usability.allowed)
        errors.push(
          `(G6) ${id}: ${rec ? `usability record is ${rec.result}` : "no usability record in requirements/usability.json"}`,
        );
    }
    const gating = acs.filter((r) => r.state !== "not-gating");
    const green = gating.every((r) => r.state === "covered") && (!usability || usability.ok);
    const notGreen =
      gating
        .filter((r) => r.state !== "covered")
        .map((r) => `AC${r.key.split("AC")[1]}`)
        .join(", ") || "usability";
    const msg =
      s.status === "done" && !green
        ? `(G5) ${id}: status=done but ${notGreen} not green`
        : s.status !== "done" && green
          ? `(G5) ${id}: all gating ACs pass but status=${s.status} (update docs/requirements/stories.sdoc)`
          : null;
    if (msg) (inp.mode === "release" ? errors : warnings).push(msg);
    rows.push({ id, title: s.title, status: s.status!, ui: s.ui, acs, usability, green });
  }
  return { errors: [...new Set(errors)], warnings, rows, nonNowTags: [...nonNow].sort(), deviceLab, failingBaseline };
}

export function reportMarkdown(r: GateResult, inp: GateInput): string {
  const { stories } = inp.stories;
  const L: string[] = ["# Story gate report", ""];
  const live = Object.values(stories).filter((s) => !s.deprecated);
  const rounds = ["now", "R+1", "pilot", "later"];
  const sts = ["done", "done-code", "partial", "missing", "broken"];
  L.push(
    "## Stories per round × status (docs/requirements/stories.sdoc)",
    "",
    `| round | ${sts.join(" | ")} | total |`,
    `|---|${sts.map(() => "---|").join("")}---|`,
  );
  for (const rd of rounds) {
    const xs = live.filter((s) => s.round === rd);
    L.push(`| ${rd} | ${sts.map((st) => xs.filter((s) => s.status === st).length).join(" | ")} | ${xs.length} |`);
  }
  const acs = r.rows.flatMap((x) => x.acs).filter((a) => a.state !== "not-gating");
  const cov = acs.filter((a) => a.state === "covered").length;
  L.push(
    "",
    `Gating now-ACs: **${cov} covered**, ${acs.length - cov} not covered (${acs.filter((a) => a.allowed).length} on the baseline). Green now-stories: ${r.rows.filter((x) => x.green).length}/${r.rows.length}.`,
    "",
  );
  if (r.errors.length) L.push(`## Gate errors (${r.errors.length})`, "", ...r.errors.map((e) => `- ${e}`), "");
  if (r.warnings.length) L.push(`## Warnings (${r.warnings.length})`, "", ...r.warnings.map((e) => `- ${e}`), "");
  L.push(
    "## Per story",
    "",
    "| story | status | gate | covered | missing (level, state) | usability |",
    "|---|---|---|---|---|---|",
  );
  for (const x of r.rows) {
    const g = x.acs.filter((a) => a.state !== "not-gating");
    const miss = g
      .filter((a) => a.state !== "covered")
      .map((a) => `AC${a.key.split("AC")[1]} ${a.level} ${a.state}${a.allowed ? "*" : ""}`);
    const ux = x.usability
      ? (x.usability.record ? x.usability.record.result : "none") + (x.usability.allowed ? "*" : "")
      : "–";
    L.push(
      `| ${x.id} | ${x.status} | ${x.green ? "green → done" : "red"} | ${
        g
          .filter((a) => a.state === "covered")
          .map((a) => `AC${a.key.split("AC")[1]}`)
          .join(" ") || "–"
      } | ${miss.join("; ") || "–"} | ${ux} |`,
    );
  }
  L.push("", "`*` = on the baseline allow-list (requirements/stories-baseline.json).", "");
  if (r.deviceLab.length)
    L.push(
      "## G7 device-lab ACs (not merge-gating)",
      "",
      ...r.deviceLab.map((a) => `- ${a.key}: ${a.passing.length ? "passing run supplied" : "no run"}`),
      "",
    );
  if (r.nonNowTags.length)
    L.push("## G8 tags of non-now stories (reported only)", "", ...r.nonNowTags.map((t) => `- ${t}`), "");
  return L.join("\n") + "\n";
}

function gitShow(root: string, ref: string, path: string): string | undefined {
  try {
    return execFileSync("git", ["show", `${ref}:${path}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "../..");
  const argv = process.argv.slice(2);
  const opt = (k: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const rd = <T>(p: string, dflt?: T): T =>
    existsSync(join(root, p)) ? (JSON.parse(readFileSync(join(root, p), "utf8")) as T) : (dflt as T);
  const modeArg = opt("--mode") ?? "branch";
  const mode = ({ wp: "branch", master: "release" } as Record<string, Mode>)[modeArg] ?? (modeArg as Mode);
  if (!["branch", "release", "report"].includes(mode))
    throw new Error(`--mode ${modeArg}: use branch, release or report`);
  // JUnit: explicit list (entries "path" or "level=path"), else every junit-*.xml in the repo root
  const specs =
    opt("--junit")?.split(",").filter(Boolean) ?? readdirSync(root).filter((n) => /^junit-.*\.xml$/.test(n));
  const cases: Case[] = [];
  const seen: string[] = [];
  for (const spec of specs) {
    const m = /^(unit|int|e2e-web|e2e-device|device-lab)=(.*)$/.exec(spec);
    const path = m ? m[2]! : spec;
    const full = existsSync(path) ? path : join(root, path);
    if (!existsSync(full)) {
      console.log(`(junit ${path} not found, skipped)`);
      continue;
    }
    const level = m
      ? (m[1] as Level)
      : basename(path) === "junit-console.xml"
        ? "e2e-web"
        : basename(path) === "junit-device.xml"
          ? "e2e-device"
          : basename(path) === "junit-device-lab.xml"
            ? "device-lab"
            : undefined;
    cases.push(...junitCases(readFileSync(full, "utf8"), level));
    seen.push(`${basename(path)}${level ? `=${level}` : ""}`);
  }
  // Committed device evidence (CI has no emulator): requirements/evidence/<name>-device.xml / <name>-device-lab.xml
  const evDir = join(root, "requirements/evidence");
  if (existsSync(evDir) && !argv.includes("--no-evidence")) {
    for (const n of readdirSync(evDir)
      .filter((x) => x.endsWith(".xml"))
      .sort()) {
      const level: Level | null = n.endsWith("-device-lab.xml")
        ? "device-lab"
        : n.endsWith("-device.xml")
          ? "e2e-device"
          : null;
      if (!level)
        throw new Error(
          `requirements/evidence/${n}: only <name>-device.xml or <name>-device-lab.xml (Maestro JUnit) belong here`,
        );
      cases.push(...junitCases(readFileSync(join(evDir, n), "utf8"), level));
      seen.push(`evidence/${n}=${level}`);
    }
  }
  // the UIDs each case proves: the markers around its declaration (markers.ts)
  const linked = linkedFiles(root);
  for (const c of cases) c.uids = [...caseUids(c, linked)];
  const srcSet = new Set(testSources(root));
  const sources = linked.filter((f) => srcSet.has(f.file));
  const baseRef = opt("--base-ref");
  const baseFile = (p: string) => (baseRef ? gitShow(root, baseRef, p) : undefined);
  const bs = baseFile("requirements/stories.json");
  const bb = baseFile("requirements/stories-baseline.json");
  const inp: GateInput = {
    stories: rd<StoriesFile>("requirements/stories.json"),
    decisions: rd<DecisionsFile>("requirements/decisions.json"),
    usability: rd<UsabilityFile>("requirements/usability.json", {}),
    baseline:
      argv.includes("--no-baseline") || argv.includes("--write-baseline")
        ? null
        : rd<Baseline | null>("requirements/stories-baseline.json", null),
    cases,
    tags: staticTags(root, sources),
    flowErrors: flowLint(root),
    mode,
    base: baseRef
      ? {
          stories: bs ? (JSON.parse(bs) as StoriesFile) : undefined,
          baseline: bb ? (JSON.parse(bb) as Baseline) : undefined,
        }
      : undefined,
  };
  if (baseRef && !bs)
    console.log(
      `(base ${baseRef} has no requirements/stories.json: G4 and the ratchet compare against the committed baseline only)`,
    );
  const r = storyGate(inp);
  const levels = [...new Set(cases.map((c) => c.level))];
  console.log(
    `Story gate (${mode}): JUnit ${seen.join(", ") || "none"}; levels with results: ${levels.join(", ") || "none"}`,
  );
  const missingLevels = LEVELS.filter((l) => l !== "device-lab" && !levels.includes(l));
  if (missingLevels.length)
    console.log(`  no JUnit results for ${missingLevels.join(", ")}: ACs at those levels count as not covered`);
  if (argv.includes("--write-baseline")) {
    const g4 = r.errors.filter(
      (e) => e.startsWith("(G4)") || e.startsWith("(G1)") || e.startsWith("(G3)") || e.startsWith("(schema)"),
    );
    if (g4.length) {
      console.log(`refusing to write the baseline while these fail:\n  ${g4.join("\n  ")}`);
      process.exit(1);
    }
    const now = r.rows.map((x) => x.id);
    const b: Baseline = {
      $comment:
        "Story-gate allow-list. Now-ACs and ui now-stories that fail today. Entries may only be removed; the gate fails on an entry that passes. Regenerate only with tools/trace/stories-gate.ts --write-baseline and review the diff.",
      now_stories: now,
      acs: r.failingBaseline.acs,
      usability: r.failingBaseline.usability,
    };
    writeFileSync(join(root, "requirements/stories-baseline.json"), JSON.stringify(b, null, 1) + "\n");
    console.log(
      `baseline written: ${b.acs.length} ACs, ${b.usability.length} usability stories, ${now.length} now-stories`,
    );
    process.exit(0);
  }
  const rp = opt("--report");
  if (rp) writeFileSync(rp, reportMarkdown(r, inp));
  const acs = r.rows.flatMap((x) => x.acs).filter((a) => a.state !== "not-gating");
  console.log(
    `  now-stories ${r.rows.length} (green ${r.rows.filter((x) => x.green).length}); gating now-ACs covered ${acs.filter((a) => a.state === "covered").length}/${acs.length}, on baseline ${acs.filter((a) => a.allowed).length}`,
  );
  for (const x of r.rows) {
    const g = x.acs.filter((a) => a.state !== "not-gating");
    const cov = g.filter((a) => a.state === "covered").map((a) => a.key.split("/")[1]);
    const miss = g
      .filter((a) => a.state !== "covered")
      .map((a) => `${a.key.split("/")[1]}(${a.level},${a.state}${a.allowed ? ",baseline" : ""})`);
    console.log(
      `  ${x.green ? "✓" : "✗"} ${x.id.padEnd(8)} covered: ${cov.join(" ") || "–"}${miss.length ? `  missing: ${miss.join(" ")}` : ""}${x.usability && !x.usability.ok ? `  usability: ${x.usability.record?.result ?? "none"}${x.usability.allowed ? " (baseline)" : ""}` : ""}`,
    );
  }
  for (const w of r.warnings) console.log(`  warning ${w}`);
  if (r.nonNowTags.length) console.log(`  G8 (reported): ${r.nonNowTags.length} tags of non-now stories`);
  if (r.errors.length) {
    console.log(`\nStory gate errors (${r.errors.length}):\n  ${r.errors.join("\n  ")}`);
    if (mode !== "report") process.exit(1);
  } else console.log("Story gate: OK");
}
