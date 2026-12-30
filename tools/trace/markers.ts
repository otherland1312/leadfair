// The StrictDoc markers in the code and test sources, and the tests they cover. The trace, story and architecture
// gates and the rendered requirement pages read the links between requirements and code from here, and from nowhere
// else: an id in a comment or a test name is no link.
//
// A marker is a comment with "@relation", the UIDs and a scope, in the form StrictDoc 0.33 reads in any source file
// (formats/sdoc_source_code/grammar.py):
//   scope=file          the whole file (by convention on its first line)
//   scope=range_start   with the matching range_end (same UIDs, same order) after the block: the lines in between
//   scope=line          its own line (not used here: StrictDoc wants a File relation in the grammar for it)
// The UIDs are those of docs/requirements/*.sdoc: REQ-F-nnn, REQ-NF-nnn, TST-nnn, ARCH-..., US-nnn and the criteria
// US-nnn-ACn. SPEC-, ADR- and XG- ids are no StrictDoc nodes and stay plain words. The UID "skip" opens and closes a
// range that StrictDoc and the gates ignore (fixtures that contain marker text).
// docs/development.md ("Links from code to requirements") describes the convention.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

export type Scope = "file" | "line" | "range_start" | "range_end";
export interface Marker {
  /** 1-based */
  line: number;
  uids: string[];
  scope: Scope;
}
export interface Range {
  uids: string[];
  /** the lines of the range_start and range_end markers, 1-based */
  begin: number;
  end: number;
}
export interface FileLinks {
  /** UIDs of the scope=file markers */
  file: string[];
  ranges: Range[];
  /** scope=line markers */
  lines: Marker[];
  /** every marker line, the skip markers included */
  markerLines: Set<number>;
  /** skip ranges, begin and end line */
  skipped: [number, number][];
  /** unmatched or mismatched ranges, duplicate UIDs */
  errors: string[];
}

const REQ = "[A-Za-z][A-Za-z0-9_/.\\-]+";
// as StrictDoc: the first "@relation" of a line, then "(" UIDs separated by ", " ", scope=" scope [", role=" role] ")"
const MARKER = new RegExp(`^\\((${REQ}(?:, ${REQ})*), scope=(file|line|range_start|range_end)(?:, role=[^)]+)?\\)`);
/** The marker of one line, or null. */
export function markerIn(line: string): { uids: string[]; scope: Scope } | null {
  const at = line.indexOf("@relation");
  if (at < 0) return null;
  const m = MARKER.exec(line.slice(at + "@relation".length));
  return m ? { uids: m[1]!.split(", "), scope: m[2] as Scope } : null;
}

export function parseMarkers(text: string): Marker[] {
  const out: Marker[] = [];
  text.split("\n").forEach((l, i) => {
    const m = markerIn(l);
    if (m) out.push({ line: i + 1, ...m });
  });
  return out;
}

export function fileLinks(text: string): FileLinks {
  const r: FileLinks = { file: [], ranges: [], lines: [], markerLines: new Set(), skipped: [], errors: [] };
  const stack: Marker[] = [];
  const skipStack: Marker[] = [];
  for (const m of parseMarkers(text)) {
    r.markerLines.add(m.line);
    const dup = m.uids.filter((u, i) => m.uids.indexOf(u) !== i);
    if (dup.length) r.errors.push(`line ${m.line}: duplicate UID ${dup.join(", ")} in one marker`);
    if (m.uids.includes("skip")) {
      if (m.scope === "range_start") skipStack.push(m);
      else if (m.scope === "range_end") {
        const s = skipStack.pop();
        if (s) r.skipped.push([s.line, m.line]);
        else r.errors.push(`line ${m.line}: skip range_end without range_start`);
      }
      continue;
    }
    if (skipStack.length) continue;
    if (m.scope === "file") r.file.push(...m.uids.filter((u) => !r.file.includes(u)));
    else if (m.scope === "line") r.lines.push(m);
    else if (m.scope === "range_start") stack.push(m);
    else {
      const s = stack.pop();
      if (!s) r.errors.push(`line ${m.line}: range_end without range_start`);
      else if (s.uids.join(", ") !== m.uids.join(", "))
        r.errors.push(
          `line ${m.line}: range_end (${m.uids.join(", ")}) does not match line ${s.line} (${s.uids.join(", ")})`,
        );
      else r.ranges.push({ uids: s.uids, begin: s.line, end: m.line });
    }
  }
  for (const s of stack) r.errors.push(`line ${s.line}: range_start without range_end`);
  for (const s of skipStack) r.errors.push(`line ${s.line}: skip range_start without range_end`);
  r.ranges.sort((a, b) => a.begin - b.begin);
  return r;
}

/** Every UID that covers a line: the file markers, the enclosing ranges and a line marker on it. */
export function uidsAt(links: FileLinks, line: number): Set<string> {
  const s = new Set(links.file);
  for (const r of links.ranges) if (r.begin < line && line < r.end) for (const u of r.uids) s.add(u);
  for (const m of links.lines) if (m.line === line) for (const u of m.uids) s.add(u);
  return s;
}

/** Every UID of every marker of a file. */
export const allUids = (links: FileLinks) =>
  new Set([...links.file, ...links.ranges.flatMap((r) => r.uids), ...links.lines.flatMap((m) => m.uids)]);

/** Ids of StrictDoc nodes, also in the old tag form US-208/AC2. Outside a marker they are no link. A name such as
 *  US-249-settings.yaml (a flow file) is no id. */
export const LINK_ID =
  /\b(REQ-(?:F|NF)-\d{3}|TST-\d{3}|ARCH-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*|US-\d{3}[a-z]?(?:[-/]AC\d+)?)(?![\w-])/g;

/** Ids of StrictDoc nodes outside the markers (and outside skip ranges): the old free-text style. */
export function strayIds(text: string, links: FileLinks): { line: number; id: string }[] {
  const out: { line: number; id: string }[] = [];
  const skipped = (n: number) => links.skipped.some(([a, b]) => a <= n && n <= b);
  text.split("\n").forEach((l, i) => {
    const n = i + 1;
    if (links.markerLines.has(n) || skipped(n)) return;
    for (const m of l.matchAll(LINK_ID)) out.push({ line: n, id: m[1]! });
  });
  return out;
}

/** The ids that old comments and test names wrote, with their short forms: REQ-F-050/052, US-208/AC2, US-248 AC4,
 *  US-248 AC4/AC5, US-249/AC6-7. */
const ID_TOKEN =
  /\b(?:REQ-(F|NF)-(\d{3})((?:\/\d{3})+)?|TST-(\d{3})|(ARCH-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*)|US-(\d{3}[a-z]?)(?:[/ -]AC(\d+)((?:\/AC\d+|\/\d+)*)(?:[-–](?:AC)?(\d+))?)?)\b/g;

/** Every id in a text as StrictDoc UIDs, in order, without duplicates: "US-208/AC2" -> US-208-AC2. */
export function idsIn(s: string): string[] {
  const out: string[] = [];
  const add = (u: string) => !out.includes(u) && out.push(u);
  for (const m of s.matchAll(ID_TOKEN)) {
    if (m[1]) {
      add(`REQ-${m[1]}-${m[2]}`);
      for (const n of (m[3] ?? "").split("/").filter(Boolean)) add(`REQ-${m[1]}-${n}`);
    } else if (m[4]) add(`TST-${m[4]}`);
    else if (m[5]) add(m[5]);
    else if (m[7]) {
      const acs = [Number(m[7])];
      for (const x of (m[8] ?? "").split("/").filter(Boolean)) acs.push(Number(x.replace("AC", "")));
      if (m[9]) for (let k = acs.at(-1)! + 1; k <= Number(m[9]); k++) acs.push(k);
      for (const a of acs) add(`US-${m[6]}-AC${a}`);
    } else add(`US-${m[6]}`);
  }
  return out;
}

const S = "\u0001";
/** A text without the ids that old names and comments carried; the words stay. A text without ids comes back
 *  unchanged, so that a test name compares equal before and after the move to markers. */
export function withoutIds(text: string): string {
  if (!new RegExp(ID_TOKEN.source).test(text)) return text;
  const tail = /\s*$/.exec(text)![0];
  let t = text.slice(0, text.length - tail.length).replace(ID_TOKEN, S);
  const g = (re: string) => new RegExp(re, "gm");
  const W = "[ \\t]";
  t = t
    // groups of ids: "REQ-F-001, REQ-F-002 and TST-003" -> one
    .replace(g(`${S}(?:\\s*(?:[,/;+&]|and|or|und)?\\s*${S})+`), S)
    // labels and connectors that only point at the ids
    .replace(
      g(`\\b(?:[Rr]equirements?|[Tt]ests?|[Ss]tor(?:y|ies)|[Cc]riteri(?:on|a)|[Aa]nforderung(?:en)?):?${W}*${S}`),
      S,
    )
    .replace(g(`\\b(?:per|see|cf\\.|via|siehe)${W}+${S}`), S)
    .replace(g(`\\b(?:for|under|in|of|by|from|and|or|with|und|für)${W}+${S}(?=${W}*(?:[.,;:)]|$))`), S)
    // brackets that held only ids
    .replace(g(`${W}*\\(${W}*${S}${W}*\\)`), "")
    // "REQ-F-001 (what it says)" -> "what it says"
    .replace(g(`${S}${W}*\\(([^()+][^()]*)\\)`), `${S} $1`)
    // brackets with ids first
    .replace(g(`\\(${W}*${S}${W}*[,;:/]?${W}*`), "(")
    .replace(g(`${W}*[,;/]?${W}*${S}${W}*\\)`), ")")
    // an id after a separator: "SPEC-23 / REQ-F-050" -> "SPEC-23"
    .replace(g(`${W}*[/,;&+]${W}*${S}(?=${W}*(?:[.,;:)]|$))`), "")
    // at the start of a line: the id and its separator
    .replace(g(`^(${W}*)${S}${W}*[:,;.–—-]?${W}*`), "$1")
    // before punctuation, at the end of a line
    .replace(g(`([.,;:])${W}*${S}${W}*[.,;:]`), "$1")
    .replace(g(`${W}*${S}(?=[.,;:!?])`), "")
    .replace(g(`${W}*[,;:/–—-]?${W}*${S}${W}*$`), "")
    // in the middle
    .replace(g(`(\\S)${W}*${S}${W}*(?=\\S)`), "$1 ")
    .replace(g(`${W}*${S}${W}*`), " ");
  return t.replace(/^\s+$/, "") + tail;
}

/** @deprecated name: the old tag text of a test name without its ids. */
export const stripIds = (name: string) => withoutIds(name).trim();

// ---------------------------------------------------------------------------------------------------------------
// Test declarations: which test names a file declares, on which line, inside which suites.

/** A test name: the literal text, or a pattern for a template with ${...} or a computed name. */
export type NamePat = { text: string } | { re: RegExp };
export interface Decl {
  /** line of the call (or of the Maestro name:), 1-based */
  line: number;
  endLine: number;
  /** names of the enclosing describe/test calls, outermost first, then the own name */
  chain: NamePat[];
  describe: boolean;
  /** the own name as written (a template keeps its ${...}) */
  title: string;
}

const TEST_FNS = new Set(["test", "it", "describe", "suite"]);
const TEST_MODS = new Set(["skip", "only", "todo", "describe", "serial", "parallel", "fixme", "fail", "slow"]);

/** test(...), it.skip(...), describe(...), test.describe.serial(...): a call that declares a test or a suite. */
export function testCallKind(call: ts.CallExpression): "test" | "describe" | null {
  const names: string[] = [];
  let e: ts.Expression = call.expression;
  while (ts.isPropertyAccessExpression(e)) {
    names.unshift(e.name.text);
    e = e.expression;
  }
  if (!ts.isIdentifier(e) || !TEST_FNS.has(e.text)) return null;
  if (!names.every((n) => TEST_MODS.has(n))) return null;
  if (!call.arguments.length) return null;
  return e.text === "describe" || e.text === "suite" || names.includes("describe") ? "describe" : "test";
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function namePattern(arg: ts.Expression): NamePat {
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return { text: arg.text };
  if (ts.isTemplateExpression(arg)) {
    const parts = [arg.head.text, ...arg.templateSpans.map((s) => s.literal.text)].map((p) => esc(stripIds(p)));
    return { re: new RegExp(`^${parts.join(".*")}$`, "s") };
  }
  return { re: /^.*$/s };
}

export const isYaml = (file: string) => /\.ya?ml$/.test(file);
const unquote = (s: string) => s.replace(/^(["'])([\s\S]*)\1$/, "$2");

export function sourceFileOf(file: string, text: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : /\.m?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}

/** The test declarations of a test file; a Maestro flow declares one test, its name:. */
export function declarations(file: string, text: string): Decl[] {
  if (isYaml(file)) {
    const lines = text.split("\n");
    const i = lines.findIndex((l) => /^name:\s*\S/.test(l));
    if (i < 0) return [];
    const name = unquote(/^name:\s*(.*?)\s*$/.exec(lines[i]!)![1]!);
    return [{ line: i + 1, endLine: lines.length, chain: [{ text: name }], describe: false, title: name }];
  }
  const sf = sourceFileOf(file, text);
  const out: Decl[] = [];
  const lineOf = (p: number) => sf.getLineAndCharacterOfPosition(p).line + 1;
  const visit = (n: ts.Node, chain: NamePat[]) => {
    if (ts.isCallExpression(n)) {
      const kind = testCallKind(n);
      if (kind) {
        const arg = n.arguments[0]!;
        const own = [...chain, namePattern(arg)];
        const title =
          ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)
            ? arg.text
            : arg.getText(sf).replace(/^`|`$/g, "");
        out.push({
          line: lineOf(n.getStart(sf)),
          endLine: lineOf(n.getEnd()),
          chain: own,
          describe: kind === "describe",
          title,
        });
        n.arguments.slice(1).forEach((a) => visit(a, own));
        return;
      }
    }
    ts.forEachChild(n, (c) => visit(c, chain));
  };
  visit(sf, []);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// JUnit cases -> UIDs

export interface LinkedFile {
  file: string;
  links: FileLinks;
  decls: Decl[];
  /** test names that a helper turns into tests: the string first arguments of calls inside a range, as in
   *  contractCase("a lost create response is not repeated", ...) of a contract test kit */
  helperNames: { text: string; line: number }[];
}

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".turbo", "requirements", "datasets", "replay", ".data"]);
/** The folders StrictDoc reads the sources from (docs/requirements/strictdoc_config.py). */
export const SOURCE_ROOTS = ["apps", "connectors", "eval", "packages", "tests", "tools"];
/** The code files in which markers may stand and stray ids are looked for. */
export const CODE_FILE = /\.(ts|tsx|mts|js|mjs|cjs|sql|sh|kt|swift|ya?ml)$/;
export const isTestFile = (rel: string) =>
  /\.(test|spec)\.tsx?$/.test(rel) || (isYaml(rel) && rel.split("/").includes("e2e"));

/** Code files below the source roots, relative to root, sorted. */
export function codeFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const n of readdirSync(dir).sort()) {
      if (SKIP_DIRS.has(n) || n.startsWith(".")) continue;
      const p = join(dir, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (CODE_FILE.test(n)) out.push(relative(root, p));
    }
  };
  for (const r of SOURCE_ROOTS) {
    try {
      if (statSync(join(root, r)).isDirectory()) walk(join(root, r));
    } catch {
      /* a source root that this checkout does not have */
    }
  }
  return out;
}

/** The code files of the source folders with their markers and test declarations. */
export function linkedFiles(root: string): LinkedFile[] {
  return codeFiles(root).map((f) => linkedFile(root, f));
}

export function linkedFile(root: string, file: string): LinkedFile {
  const text = readFileSync(join(root, file), "utf8");
  const links = fileLinks(text);
  const decls = isTestFile(file) ? declarations(file, text) : [];
  return { file, links, decls, helperNames: links.ranges.length ? helperNames(file, text, links) : [] };
}

/** Name-like string first arguments of calls (not test calls) inside a range. */
export function helperNames(file: string, text: string, links: FileLinks): { text: string; line: number }[] {
  if (!/\.(ts|tsx|mts|js|mjs|cjs)$/.test(file)) return [];
  const sf = sourceFileOf(file, text);
  const out: { text: string; line: number }[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && !testCallKind(n) && n.arguments.length > 1) {
      const a = n.arguments[0]!;
      if (
        (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) &&
        a.text.length >= 12 &&
        a.text.includes(" ")
      ) {
        const line = sf.getLineAndCharacterOfPosition(a.getStart(sf)).line + 1;
        if (links.ranges.some((r) => r.begin < line && line < r.end)) out.push({ text: stripIds(a.text), line });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const nameMatches = (p: NamePat, s: string) => ("text" in p ? stripIds(p.text) === s : p.re.test(s));

/** The UIDs that a JUnit case proves: the markers around its declaration in its test file. The case is found by
 *  its file (JUnit file attribute, or a Playwright classname) and its name with the names of its suites. A case
 *  whose declaration is not found counts for the file markers only. */
export function caseUids(
  c: { name: string; path?: string[] | undefined; file?: string | undefined; classname?: string | undefined },
  files: LinkedFile[],
): Set<string> {
  const segs = (c.path ?? [c.name]).map(stripIds).filter((s) => s !== "");
  const byPath = (p: string | undefined) => {
    if (!p) return [];
    const q = p.replace(/\\/g, "/");
    return files.filter((f) => q === f.file || q.endsWith(`/${f.file}`) || f.file.endsWith(`/${q}`));
  };
  let cand = byPath(c.file);
  if (!cand.length) cand = byPath(c.classname);
  if (!cand.length) cand = files;
  const out = new Set<string>();
  let best = 0; // 2: all names literal, 1: with patterns
  const hits: { f: LinkedFile; d: Decl }[] = [];
  for (const f of cand)
    for (const d of f.decls) {
      if (d.chain.length > segs.length) continue;
      const tail = segs.slice(segs.length - d.chain.length);
      if (!d.chain.every((p, i) => nameMatches(p, tail[i]!))) continue;
      const q = d.chain.every((p) => "text" in p) ? 2 : 1;
      if (q > best) {
        best = q;
        hits.length = 0;
      }
      if (q === best) hits.push({ f, d });
    }
  // the longest matching chain wins (a test inside a suite over a suite of the same name)
  const longest = Math.max(0, ...hits.map((h) => h.d.chain.length));
  for (const h of hits.filter((x) => x.d.chain.length === longest))
    for (const u of uidsAt(h.f.links, h.d.line)) out.add(u);
  if (best < 2) {
    // a test made by a helper: its name ends with a name that a range holds
    const leaf = segs.at(-1) ?? "";
    for (const f of files)
      for (const h of f.helperNames)
        if (leaf === h.text || leaf.endsWith(` ${h.text}`) || leaf.endsWith(`: ${h.text}`))
          for (const u of uidsAt(f.links, h.line)) out.add(u);
  }
  if (!hits.length && cand !== files) for (const f of cand) for (const u of f.links.file) out.add(u);
  return out;
}

if (import.meta.main) {
  // node tools/trace/markers.ts --list: the code files with at least one marker (render.sh gives them to StrictDoc)
  const root = join(import.meta.dirname, "../..");
  if (!process.argv.includes("--list")) throw new Error("usage: node tools/trace/markers.ts --list");
  for (const f of linkedFiles(root)) if (allUids(f.links).size) console.log(f.file);
}
