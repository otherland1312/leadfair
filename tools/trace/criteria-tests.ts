// The tests of each acceptance criterion, for the rendered requirement pages (docs/requirements/render.sh).
// The source is the "US-208/AC2" tags in the test sources, the same files and tags the story gate reads. Nothing in
// the repository changes:
//   node tools/trace/criteria-tests.ts RENDER_DIR
// RENDER_DIR holds the copy of docs/requirements that StrictDoc renders. This script
//   - fills a TESTS field into each [CRITERION] of its docs/requirements/stories.sdoc: the citing tests, each linked
//     to its line on the StrictDoc source page;
//   - copies every cited test file to RENDER_DIR/<same path> and appends a StrictDoc marker
//     "@relation(US-208-AC2, scope=line)" to each cited line. The line numbers stay the same. StrictDoc turns the
//     markers into the File relations of the criteria and into the source pages.
// Per criterion and file, the test declarations count (test(...), it(...), describe(...), a test name on its own
// line, a Maestro flow name:). A file that cites the criterion only in comments or code is listed once, with its first
// such line.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseSdoc } from "./sdoc.ts";
import { levelFromFile, tagsIn, testSources } from "./stories-gate.ts";

export interface Citation {
  /** criterion UID, e.g. US-208-AC2 */
  uid: string;
  file: string;
  /** 1-based */
  line: number;
  /** the test name, or the text of the citing line when it is not a test declaration */
  name: string;
  decl: boolean;
}

const unquote = (s: string) => s.replace(/^(["'`])([\s\S]*)\1$/, "$2");

/** The test name a line declares, or null when the line is no test declaration. */
export function declaredName(line: string, yaml: boolean): string | null {
  if (yaml) {
    const m = /^name:\s*(.+?)\s*$/.exec(line);
    return m ? unquote(m[1]!) : null;
  }
  const call = /\b(?:test|it|describe)(?:\.\w+)*\(\s*(["'`])((?:\\.|(?!\1).)*)\1/.exec(line);
  if (call) return call[2]!;
  const own = /^\s*(["'`])((?:\\.|(?!\1).)*)\1,?\s*$/.exec(line);
  return own ? own[2]! : null;
}

const commentText = (line: string) =>
  line
    .trim()
    .replace(/^(\/\/+|#+|\*+|\/\*+|-)\s*/, "")
    .slice(0, 160);

/** Every citation of a known criterion in one test file. */
export function citationsIn(file: string, text: string, known: Set<string>): Citation[] {
  const yaml = /\.ya?ml$/.test(file);
  const all: Citation[] = [];
  text.split("\n").forEach((line, i) => {
    const uids = [
      ...new Set(
        tagsIn(line)
          .filter((t) => t.ac !== null)
          .map((t) => `${t.story}-AC${t.ac}`),
      ),
    ].filter((u) => known.has(u));
    if (!uids.length) return;
    const name = declaredName(line, yaml);
    for (const uid of uids) all.push({ uid, file, line: i + 1, name: name ?? commentText(line), decl: name !== null });
  });
  // per criterion: the declarations, or else the first citing line
  const out: Citation[] = [];
  for (const uid of new Set(all.map((c) => c.uid))) {
    const own = all.filter((c) => c.uid === uid);
    const decl = own.filter((c) => c.decl);
    out.push(...(decl.length ? decl : own.slice(0, 1)));
  }
  return out.sort((a, b) => a.line - b.line || a.uid.localeCompare(b.uid));
}

export interface Marker {
  kind: "line" | "range";
  /** first and last line as StrictDoc counts them: a line marker covers its line and the next one */
  begin: number;
  end: number;
  uids: string[];
}

/** StrictDoc markers for the cited lines of one file. Two line markers on neighbouring lines are an error in
 *  StrictDoc, so a run of neighbouring cited lines becomes one range (range_start on the first, range_end on the
 *  last line). */
export function markersFor(cites: Citation[]): Marker[] {
  const byLine = new Map<number, Set<string>>();
  for (const c of cites) {
    if (!byLine.has(c.line)) byLine.set(c.line, new Set());
    byLine.get(c.line)!.add(c.uid);
  }
  const runs: { first: number; last: number; uids: Set<string> }[] = [];
  for (const l of [...byLine.keys()].sort((x, y) => x - y)) {
    const run = runs.at(-1);
    if (run && l === run.last + 1) {
      run.last = l;
      for (const u of byLine.get(l)!) run.uids.add(u);
    } else runs.push({ first: l, last: l, uids: new Set(byLine.get(l)!) });
  }
  return runs.map((r) =>
    r.first === r.last
      ? { kind: "line", begin: r.first, end: r.first + 1, uids: [...r.uids] }
      : { kind: "range", begin: r.first, end: r.last, uids: [...r.uids] },
  );
}

/** The test file with the markers appended to the cited lines, and one empty line at the end (StrictDoc refuses a
 *  line marker on the last line). */
export function markedSource(file: string, text: string, markers: Marker[]): string {
  const c = /\.ya?ml$/.test(file) ? "#" : "//";
  const lines = text.split("\n");
  const add = (n: number, s: string) => (lines[n - 1] = `${lines[n - 1]} ${c} ${s}`);
  for (const m of markers) {
    const ids = m.uids.join(", ");
    if (m.kind === "line") add(m.begin, `@relation(${ids}, scope=line)`);
    else {
      add(m.begin, `@relation(${ids}, scope=range_start)`);
      add(m.end, `@relation(${ids}, scope=range_end)`);
    }
  }
  return lines.join("\n") + "\n";
}

/** StrictDoc's link to a marker on the source page of a file (version 0.33). */
export const sourceLink = (file: string, uid: string, m: Marker) =>
  `../../../_source_files/${file}.html#${uid}#${m.begin}#${m.end}`;

const rstLinkText = (s: string) => s.replace(/([\\`<])/g, "\\$1");

/** The TESTS field of one criterion (RST). */
export function testsField(cites: Citation[], markerOf: (c: Citation) => Marker): string {
  if (!cites.length) return "TESTS: No test cites this criterion yet.";
  const items = cites.map((c) => {
    const text = c.decl ? c.name : `cited in a comment or in code: ${c.name}`;
    const link = sourceLink(c.file, c.uid, markerOf(c));
    return `- \`${rstLinkText(text)} <${link}>\`__ (${levelFromFile(c.file)}, \`\`${c.file}\`\`, line ${c.line})`;
  });
  return `TESTS: >>>\n${items.join("\n")}\n<<<`;
}

/** stories.sdoc with a TESTS field in every [CRITERION], after its STATEMENT (the grammar order: before RELATIONS). */
export function withTests(sdoc: string, fieldOf: (uid: string) => string): string {
  const out: string[] = [];
  let uid: string | null = null;
  let inText = false;
  for (const line of sdoc.split("\n")) {
    if (!inText) {
      if (line === "[CRITERION]") uid = "";
      else if (uid === "" && line.startsWith("UID: ")) uid = line.slice(5).trim();
      else if (uid && (line === "RELATIONS:" || line === "")) {
        out.push(fieldOf(uid));
        uid = null;
      }
    }
    if (/^[A-Z_]+: >>>$/.test(line)) inText = true;
    else if (line === "<<<") inText = false;
    out.push(line);
  }
  return out.join("\n");
}

export function renderInputs(root: string, renderDir: string): { criteria: number; cited: number; files: number } {
  const sdocPath = join(renderDir, "docs/requirements/stories.sdoc");
  const sdoc = readFileSync(sdocPath, "utf8");
  const known = new Set(
    parseSdoc(sdoc)
      .filter((n) => n.tag === "CRITERION")
      .map((n) => n.fields.UID!),
  );
  const byUid = new Map<string, Citation[]>();
  const markers = new Map<string, Marker[]>();
  for (const file of testSources(root)) {
    const text = readFileSync(join(root, file), "utf8");
    const cites = citationsIn(file, text, known);
    if (!cites.length) continue;
    const ms = markersFor(cites);
    markers.set(file, ms);
    const dest = join(renderDir, file);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, markedSource(file, text, ms));
    for (const c of cites) {
      if (!byUid.has(c.uid)) byUid.set(c.uid, []);
      byUid.get(c.uid)!.push(c);
    }
  }
  const markerOf = (c: Citation) =>
    markers
      .get(c.file)!
      .find((m) => c.line === m.begin || (m.kind === "range" && c.line <= m.end && c.line >= m.begin))!;
  writeFileSync(
    sdocPath,
    withTests(sdoc, (uid) => testsField(byUid.get(uid) ?? [], markerOf)),
  );
  return { criteria: known.size, cited: byUid.size, files: markers.size };
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: node tools/trace/criteria-tests.ts RENDER_DIR");
  const r = renderInputs(join(import.meta.dirname, "../.."), dir);
  console.log(`criteria-tests: ${r.cited} of ${r.criteria} criteria cited by tests in ${r.files} files`);
}
