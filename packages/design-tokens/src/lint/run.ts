// Walk the app and console sources and lint them against the ratchet baseline (lint-baseline.json):
// a file may not gain findings for a rule; files not in the baseline must be clean. New and changed
// screens therefore fail on any finding ("fail"), untouched old ones only report ("warn").
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fontPx, lintCss, lintSource, type Finding, type Rule } from "./rules.ts";

export const ROOT = join(import.meta.dirname, "../../../..");
export const BASELINE = join(import.meta.dirname, "../../lint-baseline.json");

const TARGETS = ["apps/mobile/app", "apps/mobile/src", "apps/mobile/modules/capture-ui", "apps/console/src"];
/** Packages the phone bundles: checked for Hermes-only APIs. */
const PHONE_PACKAGES = [
  "packages/design-tokens/src",
  "packages/capture-core/src",
  "packages/domain/src",
  "packages/questionnaire-engine/src",
  "packages/sync-core/src",
  "packages/badge/src",
];
const SKIP = /(\.test\.tsx?$|\/i18n\/|\/gallery\/|\/model\/|\/lint\/|\/testing\/)/;

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (n === "node_modules" || n === "dist") continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx?|css)$/.test(n)) out.push(p);
  }
  return out;
}

function tokenSizes(root: string) {
  const j = JSON.parse(readFileSync(join(root, "packages/design-tokens/tokens.json"), "utf8"));
  const sizes: Record<string, number> = {};
  for (const [k, v] of Object.entries(j.font.size))
    if (!k.startsWith("$")) sizes[k] = (v as { $value: { value: number } }).$value.value;
  const typePhone: Record<string, number> = {};
  for (const [k, v] of Object.entries(j.type.phone))
    if (!k.startsWith("$"))
      typePhone[k] = sizes[/\{font\.size\.([\w-]+)\}/.exec((v as { $value: string }).$value)![1]!]!;
  return { sizes, typePhone };
}

/** Font sizes (px) of a screen = its own + those of the DS components it imports (one level, components only). */
function screenFontPx(root: string, abs: string, src: string, t: ReturnType<typeof tokenSizes>): Map<number, string> {
  const all = fontPx(src, t.sizes, t.typePhone);
  for (const m of src.matchAll(/from\s+"([./]+src\/components\/[\w]+)"/g)) {
    const f = resolve(dirname(abs), m[1]!) + ".tsx";
    if (!existsSync(f)) continue;
    for (const [px, n] of fontPx(readFileSync(f, "utf8"), t.sizes, t.typePhone))
      if (!all.has(px)) all.set(px, `${n} via ${relative(root, f).split("/").pop()}`);
  }
  return all;
}

export function lintRepo(root = ROOT): Finding[] {
  const out: Finding[] = [];
  const t = tokenSizes(root);
  for (const target of TARGETS) {
    for (const abs of walk(join(root, target))) {
      const file = relative(root, abs);
      if (SKIP.test(file)) continue;
      const src = readFileSync(abs, "utf8");
      if (file.endsWith(".css")) out.push(...lintCss(file, src));
      else {
        const screen = file.startsWith("apps/mobile/app/") && !/\/_layout\.tsx$/.test(file);
        out.push(
          ...lintSource(file, src, {
            screen,
            phone: file.startsWith("apps/mobile/"),
            pressableBase: file.endsWith("PressableBase.tsx"),
            iconBase: file.endsWith("components/Icon.tsx"),
            fontPx: screen ? screenFontPx(root, abs, src, t) : undefined,
          }),
        );
      }
    }
  }
  for (const pkg of PHONE_PACKAGES) {
    for (const abs of walk(join(root, pkg))) {
      const file = relative(root, abs);
      if (SKIP.test(file) || file.endsWith(".css")) continue;
      out.push(
        ...lintSource(file, readFileSync(abs, "utf8"), { screen: false, phone: true, pressableBase: true }).filter(
          (f) => f.rule === "hermes-intl",
        ),
      );
    }
  }
  return out;
}

/** Files changed since `base` (merge base with it), or null when git or the ref is unavailable. */
export function changedFiles(base: string, root = ROOT): Set<string> | null {
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const names = (...args: string[]) =>
      new Set(
        git("diff", "--name-only", ...args)
          .split("\n")
          .filter(Boolean),
      );
    const mb = git("merge-base", "HEAD", base).trim();
    const changed = names(mb);
    for (const f of git("ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean)) changed.add(f);
    // a mechanical commit (the code formatter) does not make a file "changed": it gets no new findings
    for (const rev of ignoredRevs(root)) {
      let inRange = true;
      try {
        git("merge-base", "--is-ancestor", mb, `${rev}^`);
        git("merge-base", "--is-ancestor", rev, "HEAD");
      } catch {
        inRange = false;
      }
      if (inRange) for (const f of excused(names(`${rev}^`, rev), names(mb, `${rev}^`), names(rev))) changed.delete(f);
    }
    return changed;
  } catch {
    return null;
  }
}

/** Commits listed in .git-blame-ignore-revs (full hashes). */
function ignoredRevs(root: string): string[] {
  const f = join(root, ".git-blame-ignore-revs");
  return existsSync(f)
    ? readFileSync(f, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => /^[0-9a-f]{40}$/.test(l))
    : [];
}

/** Files the mechanical commit touched that have no other change before it (since the merge base) or after it. */
export function excused(
  touched: ReadonlySet<string>,
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
): Set<string> {
  return new Set([...touched].filter((f) => !before.has(f) && !after.has(f)));
}

/** The baseline as committed at `base` (merge base), for the "never grows" check. */
export function baselineAt(base: string, root = ROOT): Baseline | null {
  try {
    const mb = execFileSync("git", ["merge-base", "HEAD", base], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const txt = execFileSync("git", ["show", `${mb}:packages/design-tokens/lint-baseline.json`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return (JSON.parse(txt) as { files: Baseline }).files;
  } catch {
    return null;
  }
}

export type Baseline = Record<string, Partial<Record<Rule, number>>>;

export function countByFile(findings: Finding[]): Baseline {
  const b: Baseline = {};
  for (const f of findings) (b[f.file] ??= {})[f.rule] = ((b[f.file] ??= {})[f.rule] ?? 0) + 1;
  return b;
}

/**
 * Ratchet: findings beyond the baseline fail; a count below the baseline also fails ("stale": lower the
 * baseline, so fixed findings cannot come back); files changed on the branch (vs the base ref) have no allowance.
 */
export function overBaseline(findings: Finding[], baseline: Baseline, changed: Set<string> | null = null): Finding[] {
  const counts = countByFile(findings);
  const bad: Finding[] = [];
  for (const [file, rules] of Object.entries(counts)) {
    for (const [rule, n] of Object.entries(rules) as [Rule, number][]) {
      const allowed = changed?.has(file) ? 0 : (baseline[file]?.[rule] ?? 0);
      if (n > allowed) bad.push(...findings.filter((f) => f.file === file && f.rule === rule).slice(allowed));
    }
  }
  for (const [file, rules] of Object.entries(baseline)) {
    for (const [rule, allowed] of Object.entries(rules) as [Rule, number][]) {
      const n = counts[file]?.[rule] ?? 0;
      if (n < allowed && !changed?.has(file))
        bad.push({
          file,
          line: 0,
          rule,
          message: `stale baseline: ${n} findings, baseline allows ${allowed}. Lower lint-baseline.json to ${n} (pnpm lint:ui --update-baseline)`,
        });
    }
  }
  return bad;
}

/** Entries that grew compared with the committed baseline at the base ref (must be empty). */
export function baselineGrowth(current: Baseline, before: Baseline | null): string[] {
  if (!before) return [];
  const out: string[] = [];
  for (const [file, rules] of Object.entries(current))
    for (const [rule, n] of Object.entries(rules)) {
      const was = before[file]?.[rule as Rule] ?? 0;
      if (n! > was) out.push(`${file} [${rule}] ${was} -> ${n}`);
    }
  return out;
}

export const loadBaseline = (): Baseline =>
  existsSync(BASELINE) ? (JSON.parse(readFileSync(BASELINE, "utf8")) as { files: Baseline }).files : {};
