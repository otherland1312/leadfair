// The tests of each acceptance criterion, for the rendered requirement pages (docs/requirements/render.sh).
// The source is the StrictDoc markers in the test sources (tools/trace/markers.ts), the same markers that StrictDoc
// turns into the File relations and that the story gate reads. Nothing in the repository changes:
//   node tools/trace/criteria-tests.ts RENDER_DIR
// RENDER_DIR holds the copy of docs/requirements that StrictDoc renders. This script fills a TESTS field into each
// [CRITERION] of its docs/requirements/stories.sdoc: the linked tests, each linked to its range on the StrictDoc
// source page. Per criterion and range, the outermost test declarations inside the range count (test(...), it(...),
// describe(...), a Maestro flow name:). A range without a test declaration is listed once, with its first line; a file
// marker is listed as the whole file.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { declarations, fileLinks, type Decl } from "./markers.ts";
import { parseSdoc } from "./sdoc.ts";
import { levelFromFile, testSources } from "./stories-gate.ts";

export interface Citation {
  /** criterion UID, e.g. US-208-AC2 */
  uid: string;
  file: string;
  /** 1-based: the test declaration, or the first line of the range or file */
  line: number;
  /** the test name, or a short text for a range without a test or a whole file */
  name: string;
  decl: boolean;
  /** the marker: the lines of range_start and range_end, or 1 and the last line for a file marker */
  begin: number;
  end: number;
  scope: "file" | "range";
}

const codeText = (line: string) =>
  line
    .trim()
    .replace(/^(\/\/+|#+|\*+|\/\*+|-)\s*/, "")
    .slice(0, 160);

/** Every link of a known criterion in one test file. */
export function citationsIn(file: string, text: string, known: Set<string>): Citation[] {
  const links = fileLinks(text);
  const lines = text.split("\n");
  const decls = declarations(file, text);
  const out: Citation[] = [];
  for (const uid of links.file.filter((u) => known.has(u)))
    out.push({ uid, file, line: 1, name: "the whole file", decl: false, begin: 1, end: lines.length, scope: "file" });
  for (const r of links.ranges) {
    const inner = decls.filter((d) => r.begin < d.line && d.line < r.end);
    const outer = inner.filter(
      (d) =>
        !inner.some(
          (o: Decl) =>
            o !== d && o.line <= d.line && d.endLine <= o.endLine && (o.line < d.line || o.endLine > d.endLine),
        ),
    );
    for (const uid of r.uids.filter((u) => known.has(u))) {
      if (outer.length)
        for (const d of outer)
          out.push({ uid, file, line: d.line, name: d.title, decl: true, begin: r.begin, end: r.end, scope: "range" });
      else {
        const first = lines.slice(r.begin, r.end - 1).find((l) => l.trim() !== "") ?? "";
        out.push({
          uid,
          file,
          line: r.begin + 1,
          name: codeText(first),
          decl: false,
          begin: r.begin,
          end: r.end,
          scope: "range",
        });
      }
    }
  }
  return out.sort((a, b) => a.line - b.line || a.uid.localeCompare(b.uid));
}

/** StrictDoc's link to a marker on the source page of a file (version 0.33). */
export const sourceLink = (c: Citation) => `../../../_source_files/${c.file}.html#${c.uid}#${c.begin}#${c.end}`;

const rstLinkText = (s: string) => s.replace(/([\\`<])/g, "\\$1");

/** The TESTS field of one criterion (RST). */
export function testsField(cites: Citation[]): string {
  if (!cites.length) return "TESTS: No test is linked to this criterion yet.";
  const items = cites.map((c) => {
    const text = c.decl ? c.name : c.scope === "file" ? "all tests of the file" : `code without a test name: ${c.name}`;
    return `- \`${rstLinkText(text)} <${sourceLink(c)}>\`__ (${levelFromFile(c.file)}, \`\`${c.file}\`\`, line ${c.line})`;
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
  let files = 0;
  for (const file of testSources(root)) {
    const cites = citationsIn(file, readFileSync(join(root, file), "utf8"), known);
    if (cites.length) files++;
    for (const c of cites) {
      if (!byUid.has(c.uid)) byUid.set(c.uid, []);
      byUid.get(c.uid)!.push(c);
    }
  }
  writeFileSync(
    sdocPath,
    withTests(sdoc, (uid) => testsField(byUid.get(uid) ?? [])),
  );
  return { criteria: known.size, cited: byUid.size, files };
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: node tools/trace/criteria-tests.ts RENDER_DIR");
  const r = renderInputs(join(import.meta.dirname, "../.."), dir);
  console.log(`criteria-tests: ${r.cited} of ${r.criteria} criteria linked to tests in ${r.files} files`);
}
