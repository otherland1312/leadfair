// pnpm lint:ui [--update-baseline] [--all] [--base <ref>]
//   default: fail (exit 1) on findings beyond lint-baseline.json, on stale (too high) baseline counts, and on
//   any finding in a file changed since the merge base with <ref> (default: master; env DS_LINT_BASE).
//   --all: print every finding;  --update-baseline: lower the counts to the current findings (it never raises a
//   count and never adds a file; new findings must be fixed or exempted with `ds-lint-allow <rule>: <reason>`)
import { writeFileSync } from "node:fs";
import { BASELINE, changedFiles, countByFile, lintRepo, loadBaseline, overBaseline, type Baseline } from "./run.ts";

const findings = lintRepo();
const args = process.argv.slice(2);
const bi = args.indexOf("--base");
const base = bi >= 0 ? args[bi + 1]! : (process.env.DS_LINT_BASE ?? "master");
if (args.includes("--update-baseline")) {
  const now = countByFile(findings);
  const old = loadBaseline();
  const files: Baseline = {};
  for (const [file, rules] of Object.entries(old))
    for (const [rule, was] of Object.entries(rules)) {
      const n = Math.min(was!, now[file]?.[rule as keyof typeof rules] ?? 0);
      if (n > 0) (files[file] ??= {})[rule as keyof typeof rules] = n;
    }
  const sorted = Object.fromEntries(
    Object.keys(files)
      .sort()
      .map((k) => [k, files[k]]),
  );
  writeFileSync(
    BASELINE,
    JSON.stringify(
      {
        $description:
          "Ratchet for the design-system lint (src/lint). Counts of existing findings per file and rule; a file may not gain findings, files not listed must be clean. Lower these as screens are polished; never raise them to make a change pass.",
        files: sorted,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`lint:ui baseline written: ${findings.length} findings in ${Object.keys(files).length} files`);
  process.exit(0);
}
const bad = overBaseline(findings, loadBaseline(), changedFiles(base));
if (args.includes("--all")) for (const f of findings) console.log(`${f.file}:${f.line} [${f.rule}] ${f.message}`);
for (const f of bad) console.error(`FAIL ${f.file}:${f.line} [${f.rule}] ${f.message}`);
console.log(`lint:ui: ${findings.length - bad.length} baseline findings (warn), ${bad.length} new (fail)`);
process.exit(bad.length ? 1 : 0);
