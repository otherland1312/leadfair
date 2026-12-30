// Trace report and CI gate. The links between requirements and code are the StrictDoc markers in the sources
// (tools/trace/markers.ts); the id registry is requirements/ids.json (built from docs/requirements, docs/adr and
// docs/spec by tools/trace/sync-ids.ts) and the UIDs of docs/requirements/*.sdoc.
//   pnpm trace                      coverage report
//   pnpm trace:gate [--junit a.xml,b.xml]
// Gate rules:
//   (d) a marker names a UID that no document of docs/requirements has, or code cites an unknown SPEC / ADR / XG id
//       (these are no StrictDoc nodes and stay words)                                                         -> fail
//   (e) a marker in a test file names a TST, and none of that TST's requirements covers the marker's lines   -> fail
//   (g) with --junit: a gated TST (GATE: yes in docs/requirements/tests.sdoc) has a failing case             -> fail
//   (r) a marker in a test file names a TST and a criterion, and tests.sdoc does not relate the two      -> fail
//   (m) a marker is malformed: a range without its end, an end that does not match its start, a UID twice  -> fail
//   (s) a REQ, TST, ARCH or US id stands outside a marker (the old style: an id in a comment or a test name)  -> fail
// A JUnit case proves the UIDs of the markers around its test (markers.ts caseUids), never the ids in its name.
// Reported only: MVP requirements with no test that links them, gated TSTs without automation.
// Not scanned for (s): tools/trace (the gates and their fixtures) and packages/db/migrations (applied migrations
// are checksummed and never change).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { allUids, caseUids, isTestFile, linkedFiles, strayIds, uidsAt, type LinkedFile } from "./markers.ts";
import { junitCases } from "./stories-gate.ts";

export { linkedFiles } from "./markers.ts";

export interface Registry {
  reqs: Record<string, { title: string; mvp: boolean; verify: string }>;
  tests: Record<string, { reqs: string[]; criteria?: string[]; level: string; case: string }>;
  specs: string[];
  adrs: string[];
  /** experience goals (docs/spec/experience-goals.md); absent in old registries */
  xgs?: string[];
  /** architecture elements (docs/requirements/architecture.sdoc); absent in old registries */
  archs?: string[];
  /** TST ids whose failing JUnit cases fail the gate */
  gated: string[];
}

/** Ids that are no StrictDoc nodes: they stay words in comments, and they must exist. */
const WORD_ID = /\b(SPEC-\d{2}|ADR-\d{3}|XG-[A-Z]{2}-\d+)\b/g;
const MANUAL_LEVELS = new Set(["inspection", "analysis", "usability"]);
/** Folders whose files are not scanned for stray ids. */
export const NO_STRAY = ["tools/trace/", "packages/db/migrations/"];

/** Every UID of docs/requirements/*.sdoc. */
export function sdocUids(root: string): Set<string> {
  const dir = join(root, "docs/requirements");
  const out = new Set<string>();
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sdoc")))
    for (const m of readFileSync(join(dir, f), "utf8").matchAll(/^UID: (\S+)$/gm)) out.add(m[1]!);
  return out;
}

/** Every UID that a marker in the code or test files names. */
export function markedUids(files: LinkedFile[]): Set<string> {
  return new Set(files.flatMap((f) => [...allUids(f.links)]));
}

export interface TraceResult {
  errors: string[];
  testFiles: number;
  /** id -> test files whose markers name it */
  tagged: Map<string, Set<string>>;
  mvpCovered: string[];
  mvpUncovered: string[];
  gated: { tst: string; level: string; status: "pass" | "fail" | "tagged" | "manual" | "missing" }[];
}

/** JUnit (node --test-reporter=junit, Playwright, Maestro): TST id -> did every case that proves it pass? */
export function junitStatus(xmls: string[], files: LinkedFile[]): Map<string, boolean> {
  const st = new Map<string, boolean>();
  for (const xml of xmls)
    for (const c of junitCases(xml))
      for (const u of caseUids(c, files)) {
        if (!u.startsWith("TST-")) continue;
        if (c.status === "fail") st.set(u, false);
        else if (!st.has(u)) st.set(u, true);
      }
  return st;
}

export function trace(
  root: string,
  reg: Registry,
  junit?: Map<string, boolean>,
  opts: { uids?: Set<string>; files?: LinkedFile[] } = {},
): TraceResult {
  const errors: string[] = [];
  const words = new Set([...reg.specs, ...reg.adrs, ...(reg.xgs ?? [])]);
  const uids = opts.uids ?? new Set([...Object.keys(reg.reqs), ...Object.keys(reg.tests), ...(reg.archs ?? [])]);
  const files = opts.files ?? linkedFiles(root);
  const tagged = new Map<string, Set<string>>();
  let testFiles = 0;
  for (const f of files) {
    const text = readFileSync(join(root, f.file), "utf8");
    const isTest = isTestFile(f.file) && !f.file.endsWith(".yaml") && !f.file.endsWith(".yml");
    if (isTest) testFiles++;
    for (const e of f.links.errors) errors.push(`(m) ${f.file}: ${e}`);
    for (const m of text.matchAll(WORD_ID)) if (!words.has(m[1]!)) errors.push(`(d) ${f.file}: unknown id ${m[1]}`);
    const named = allUids(f.links);
    for (const u of named) if (!uids.has(u)) errors.push(`(d) ${f.file}: marker names ${u}, which no document has`);
    if (!NO_STRAY.some((d) => f.file.startsWith(d)))
      for (const s of strayIds(text, f.links))
        errors.push(`(s) ${f.file}:${s.line}: ${s.id} outside a marker (use @relation, see docs/development.md)`);
    if (isTestFile(f.file)) {
      for (const u of named) {
        if (!tagged.has(u)) tagged.set(u, new Set());
        tagged.get(u)!.add(f.file);
      }
      // (e): a TST in a marker needs one of its requirements on the same lines
      const markers = [
        ...(f.links.file.length ? [{ uids: f.links.file, line: 0 }] : []),
        ...f.links.ranges.map((r) => ({ uids: r.uids, line: r.begin + 1 })),
        ...f.links.lines.map((m) => ({ uids: m.uids, line: m.line })),
      ];
      for (const m of markers) {
        const cover = m.line ? new Set([...uidsAt(f.links, m.line), ...m.uids]) : new Set(m.uids);
        for (const u of m.uids) {
          const t = reg.tests[u];
          if (t && !t.reqs.some((r) => cover.has(r)))
            errors.push(`(e) ${f.file}: ${u} linked without its requirement ${t.reqs.join("/")}`);
          // (r): one marker that names a TST and a criterion says the test case verifies the criterion
          for (const c of t ? m.uids.filter((x) => /^US-\d{3}[a-z]?-AC\d+$/.test(x)) : [])
            if (!(t!.criteria ?? []).includes(c))
              errors.push(`(r) ${f.file}: one marker names ${u} and ${c}, but tests.sdoc has no relation ${u} -> ${c}`);
        }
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
  return {
    errors: [...new Set(errors)],
    testFiles,
    tagged,
    mvpCovered,
    mvpUncovered: mvp.filter((r) => !tagged.has(r)),
    gated,
  };
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "../..");
  const reg = JSON.parse(readFileSync(join(root, "requirements/ids.json"), "utf8")) as Registry;
  const gate = process.argv.includes("--gate");
  const ji = process.argv.indexOf("--junit");
  const xmlFiles = ji > 0 ? process.argv[ji + 1]!.split(",").filter((f) => existsSync(f)) : [];
  const files = linkedFiles(root);
  const junit = xmlFiles.length
    ? junitStatus(
        xmlFiles.map((f) => readFileSync(f, "utf8")),
        files,
      )
    : undefined;
  const r = trace(root, reg, junit, { uids: sdocUids(root), files });
  const mvpN = r.mvpCovered.length + r.mvpUncovered.length;
  console.log(
    `Trace: ${r.testFiles} test files; MVP requirements with a linked test: ${r.mvpCovered.length}/${mvpN} (${Math.round((100 * r.mvpCovered.length) / mvpN)}%)`,
  );
  console.log(`  covered: ${r.mvpCovered.join(", ")}`);
  const gatedLine = r.gated.map((x) => `${x.tst}[${x.level}]=${x.status}`).join("  ");
  console.log(`Gated tests${junit ? " (with JUnit results)" : ""}: ${gatedLine}`);
  if (r.errors.length) {
    console.log(`\nTrace gate errors (${r.errors.length}):\n  ${r.errors.join("\n  ")}`);
    if (gate) process.exit(1);
  } else console.log("Trace gate: OK");
}
