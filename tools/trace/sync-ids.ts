// Build requirements/ids.json, the id registry of the trace gate, from the sources in this repository:
// docs/requirements/requirements.sdoc (REQ), docs/requirements/tests.sdoc (TST), docs/adr (ADR), docs/spec (SPEC)
// the headings of docs/spec/experience-goals.md (XG) and docs/requirements/architecture.sdoc (ARCH).
//   pnpm trace:sync            write requirements/ids.json
//   pnpm trace:sync --check    fail when the committed file differs from the sources (CI)
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { archIds } from "./arch.ts";
import { parseSdoc } from "./sdoc.ts";

export interface Ids {
  source: string;
  reqs: Record<string, { title: string; mvp: boolean; verify: string }>;
  /** reqs: the requirements a test case proves; criteria: the acceptance criteria it verifies (US-208-AC2) */
  tests: Record<string, { reqs: string[]; criteria: string[]; level: string; case: string }>;
  specs: string[];
  adrs: string[];
  /** experience goals, XG-SM-1 */
  xgs: string[];
  /** TST ids whose failing JUnit cases fail the trace gate */
  gated: string[];
  /** architecture elements, ARCH-API-PUB */
  archs: string[];
}

export function buildIds(root: string): Ids {
  const sdoc = (f: string) => parseSdoc(readFileSync(join(root, "docs/requirements", f), "utf8"));
  const reqs: Ids["reqs"] = {};
  for (const n of sdoc("requirements.sdoc").filter((x) => x.tag === "REQUIREMENT")) {
    const id = n.fields.UID!;
    if (reqs[id]) throw new Error(`duplicate requirement ${id}`);
    reqs[id] = { title: n.fields.TITLE!, mvp: n.fields.MVP === "yes", verify: n.fields.VERIFY! };
  }
  const tests: Ids["tests"] = {};
  const gated: string[] = [];
  for (const n of sdoc("tests.sdoc").filter((x) => x.tag === "TEST_CASE")) {
    const id = n.fields.UID!;
    if (tests[id]) throw new Error(`duplicate test case ${id}`);
    const proves = n.parents.filter((p) => p.startsWith("REQ-"));
    const criteria = n.parents.filter((p) => /^US-\d{3}[a-z]?-AC\d+$/.test(p));
    const other = n.parents.filter((p) => !proves.includes(p) && !criteria.includes(p));
    if (other.length || !proves.length)
      throw new Error(
        `test case ${id}: parents must be requirements (at least one) and acceptance criteria, not ${other.join(", ")}`,
      );
    tests[id] = { reqs: proves, criteria, level: n.fields.LEVEL!, case: n.fields.TITLE! };
    if (n.fields.GATE === "yes") gated.push(id);
  }
  // ids from the file names: docs/adr/001-languages.md -> ADR-001, docs/spec/SPEC-05-sync.md -> SPEC-05
  const files = (d: string) => readdirSync(join(root, d)).sort();
  const adrs = files("docs/adr").flatMap((f) => (/^(\d{3})-.*\.md$/.exec(f) ? [`ADR-${f.slice(0, 3)}`] : []));
  const specs = files("docs/spec").flatMap((f) => (/^(SPEC-\d{2})-.*\.md$/.exec(f)?.[1] ? [f.slice(0, 7)] : []));
  const goals = readFileSync(join(root, "docs/spec/experience-goals.md"), "utf8");
  const xgs = [...goals.matchAll(/^### (XG-[A-Z]{2}-\d+) /gm)].map((m) => m[1]!);
  const archs = archIds(readFileSync(join(root, "docs/requirements/architecture.sdoc"), "utf8"));
  return {
    source: "docs/requirements, docs/adr, docs/spec",
    reqs,
    tests,
    specs,
    adrs,
    xgs,
    gated: gated.sort(),
    archs,
  };
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "../..");
  const path = join(root, "requirements/ids.json");
  const ids = buildIds(root);
  const text = JSON.stringify(ids, null, 1) + "\n";
  if (process.argv.includes("--check")) {
    if (readFileSync(path, "utf8") !== text) {
      console.log(
        "requirements/ids.json differs from docs/requirements, docs/adr and docs/spec: run pnpm trace:sync and commit",
      );
      process.exit(1);
    }
    console.log("requirements/ids.json OK");
  } else {
    writeFileSync(path, text);
    const mvp = Object.values(ids.reqs).filter((r) => r.mvp).length;
    console.log(
      `synced ${Object.keys(ids.reqs).length} REQ (${mvp} MVP), ${Object.keys(ids.tests).length} TST, ${ids.specs.length} SPEC, ${ids.adrs.length} ADR, ${ids.xgs.length} XG, ${ids.archs.length} ARCH`,
    );
  }
}
