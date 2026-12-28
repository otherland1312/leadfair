// Trace report and CI gate. Registry: requirements/ids.json (built from docs/requirements, docs/adr and docs/spec by
// tools/trace/sync-ids.ts).
//   pnpm trace                      coverage report
//   pnpm trace:gate [--junit a.xml,b.xml]
// Gate rules:
//   (d) a test or source tag cites an unknown REQ / TST / SPEC / ADR / XG / ARCH id   -> fail
//   (e) a test file cites a TST without citing that TST's REQ                           -> fail
//   (g) with --junit: a gated TST (GATE: yes in docs/requirements/tests.sdoc) has a failing case -> fail
// Reported only: MVP requirements with no tagged test, gated TSTs without automation.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export interface Registry {
  reqs: Record<string, { title: string; mvp: boolean; verify: string }>;
  tests: Record<string, { reqs: string[]; level: string; case: string }>;
  specs: string[];
  adrs: string[];
  /** experience goals (docs/spec/experience-goals.md); absent in old registries */
  xgs?: string[];
  /** architecture elements (docs/requirements/architecture.sdoc); absent in old registries */
  archs?: string[];
  /** TST ids whose failing JUnit cases fail the gate */
  gated: string[];
}

const ID =
  /\b(REQ-(?:F|NF)-\d{3}|TST-\d{3}|SPEC-\d{2}|ADR-\d{3}|XG-[A-Z]{2}-\d+|ARCH-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*)\b/g;
// eval/ holds tagged tests (eval/src); its datasets/replay folders contain no .ts files.
const SKIP = new Set(["node_modules", "dist", ".git", ".turbo", "requirements", "datasets", "replay"]);
const MANUAL_LEVELS = new Set(["inspection", "analysis", "usability"]);

export function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (SKIP.has(n) || n.startsWith(".")) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|sql)$/.test(n)) out.push(p);
  }
  return out;
}

/** Every id that a code or test file of the repository cites. */
export function citedIds(root: string): Set<string> {
  const ids = new Set<string>();
  for (const f of walk(root)) for (const m of readFileSync(f, "utf8").matchAll(ID)) ids.add(m[1]!);
  return ids;
}

export interface TraceResult {
  errors: string[];
  testFiles: number;
  /** id -> files that cite it in tests */
  tagged: Map<string, Set<string>>;
  mvpCovered: string[];
  mvpUncovered: string[];
  gated: { tst: string; level: string; status: "pass" | "fail" | "tagged" | "manual" | "missing" }[];
}

/** JUnit (node --test-reporter=junit): TST id -> did every case citing it (or its suite) pass? */
export function junitStatus(xmls: string[]): Map<string, boolean> {
  const st = new Map<string, boolean>();
  for (const xml of xmls) {
    const stack: string[] = [];
    for (const m of xml.matchAll(/<(\/?)(testsuite|testcase)\b([^>]*?)(\/?)>|<(failure)\b/g)) {
      if (m[5]) {
        for (const t of stack.join(" ").match(/TST-\d{3}/g) ?? []) st.set(t, false);
        continue;
      }
      const [, close, , attrs, selfClose] = m;
      if (close) {
        stack.pop();
        continue;
      }
      stack.push(/name="([^"]*)"/.exec(attrs ?? "")?.[1] ?? "");
      for (const t of stack.join(" ").match(/TST-\d{3}/g) ?? []) if (!st.has(t)) st.set(t, true);
      if (selfClose) stack.pop();
    }
  }
  return st;
}

export function trace(root: string, reg: Registry, junit?: Map<string, boolean>): TraceResult {
  const errors: string[] = [];
  const known = new Set([
    ...Object.keys(reg.reqs),
    ...Object.keys(reg.tests),
    ...reg.specs,
    ...reg.adrs,
    ...(reg.xgs ?? []),
    ...(reg.archs ?? []),
  ]);
  const tagged = new Map<string, Set<string>>();
  let testFiles = 0;
  for (const f of walk(root)) {
    const rel = relative(root, f);
    const text = readFileSync(f, "utf8");
    const ids = new Set([...text.matchAll(ID)].map((m) => m[1]!));
    const isTest = /\.test\.ts$/.test(f);
    if (isTest) testFiles++;
    for (const id of ids) {
      if (!known.has(id)) errors.push(`(d) ${rel}: unknown id ${id}`);
      if (isTest) {
        if (!tagged.has(id)) tagged.set(id, new Set());
        tagged.get(id)!.add(rel);
      }
    }
    if (isTest) {
      for (const id of ids) {
        const t = reg.tests[id];
        if (t && !t.reqs.some((r) => ids.has(r)))
          errors.push(`(e) ${rel}: ${id} cited without its requirement ${t.reqs.join("/")}`);
      }
    }
  }
  const mvp = Object.keys(reg.reqs)
    .filter((r) => reg.reqs[r]!.mvp)
    .sort();
  const mvpCovered = mvp.filter((r) => tagged.has(r));
  const gated = [...new Set(reg.gated)].sort().map((tst) => {
    const level = reg.tests[tst]?.level ?? "?";
    const j = junit?.get(tst);
    const status =
      j === false
        ? "fail"
        : j === true
          ? "pass"
          : tagged.has(tst)
            ? "tagged"
            : MANUAL_LEVELS.has(level)
              ? "manual"
              : "missing";
    if (status === "fail") errors.push(`(g) ${tst} has failing test cases`);
    return { tst, level, status } as const;
  });
  return { errors, testFiles, tagged, mvpCovered, mvpUncovered: mvp.filter((r) => !tagged.has(r)), gated };
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "../..");
  const reg = JSON.parse(readFileSync(join(root, "requirements/ids.json"), "utf8")) as Registry;
  const gate = process.argv.includes("--gate");
  const ji = process.argv.indexOf("--junit");
  const files = ji > 0 ? process.argv[ji + 1]!.split(",").filter((f) => existsSync(f)) : [];
  const junit = files.length ? junitStatus(files.map((f) => readFileSync(f, "utf8"))) : undefined;
  const r = trace(root, reg, junit);
  const mvpN = r.mvpCovered.length + r.mvpUncovered.length;
  console.log(
    `Trace: ${r.testFiles} test files; MVP requirements with a tagged test: ${r.mvpCovered.length}/${mvpN} (${Math.round((100 * r.mvpCovered.length) / mvpN)}%)`,
  );
  console.log(`  covered: ${r.mvpCovered.join(", ")}`);
  const gatedLine = r.gated.map((x) => `${x.tst}[${x.level}]=${x.status}`).join("  ");
  console.log(`Gated tests${junit ? " (with JUnit results)" : ""}: ${gatedLine}`);
  if (r.errors.length) {
    console.log(`\nTrace gate errors (${r.errors.length}):\n  ${r.errors.join("\n  ")}`);
    if (gate) process.exit(1);
  } else console.log("Trace gate: OK");
}
