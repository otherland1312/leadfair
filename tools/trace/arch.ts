// Architecture gate: docs/requirements/architecture.sdoc must match the repository and the C4 levels.
//   node tools/trace/arch.ts           report (element count, allocation, interfaces, gaps)
//   node tools/trace/arch.ts --gate    the same, and exit 1 on any error
// Levels (C4 model): system > container > component > unit. The document intro defines them.
// Rules:
//   (a1) every ELEMENT, INTERFACE, SCENARIO and PERSON has a unique ARCH id and every element a known level. The
//        system elements are exactly ARCH-SYS (leadfair) and ARCH-DEV (its development and verification tooling).
//        Interface ids look like ARCH-IF-API-IAM, scenario ids like ARCH-SCN-CAPTURE and person ids like
//        ARCH-PER-BOOTH. Element ids use none of these forms.
//   (a2) every element but a system has one Parent that is an ARCH element one level up: a container's parent is a
//        system, a component's parent is a container, a unit's parent is a component
//   (a3) every cited id exists: ARCH ids (Parent, provider, consumers, tests, gaps, participants, SHARED_WITH, USES),
//        REQ ids (Allocated), TST ids (Verified by), ADR and SPEC ids (DECISIONS)
//   (a4) every SOURCE path exists
//   (a5) every listed test file exists, and a test name fragment ("file :: fragment") occurs in it
//   (a6) every INTERFACE has a provider and consumers, all of them components. Each consumer has an integration test
//        or a TEST_GAPS line, and tests and gaps name only consumers.
//   (a7) requirements are allocated to units only, and a unit's test case proves one of its requirements
//   (a8) every built requirement is allocated to a unit. Built: MVP is not "no", the statement does not start with
//        **Deferred, and MVP is "yes", or the statement has an **As built** note, or code or a test cites the id.
//        Instead, a built requirement with VERIFY inspection or analysis may be listed as having no code unit, and
//        one that the code does not meet yet may be listed with a reason that starts with "Not built:" (reported).
//   (a9) the list under "Requirements without a unit" names exactly the requirements that have no unit
//   (a10) every EXTERNAL line of an element and every EVIDENCE line of a scenario names a file that exists and a
//        text that occurs in it. The text has no backquote: StrictDoc reads the field as reStructuredText.
//   (a11) every state of a state diagram in a scenario occurs in one of its EVIDENCE texts
//   (a12) the generated diagrams (CONTEXT, CONTAINER_VIEW) are current (node tools/trace/arch-diagrams.ts writes them)
//   (a13) every SOURCE path of a component or unit lies inside a SOURCE path of its container
//   (a14) every container has DEPLOYED_AS ("file :: text", the text occurs in the file), no other element has one
//   (a15) SHARED_WITH is only on containers and components and names containers other than the element's own one
//   (a16) an interface with a consumer in a container that does not run the provider's code names its TECHNOLOGY
//   (a17) every PERSON uses at least one container of ARCH-SYS, and each use says what for
//   (a18) every container has a component and every component a unit
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { contexts } from "./arch-diagrams.ts";
import {
  ARCH_ID,
  IF_PREFIX,
  LEVELS,
  PER_PREFIX,
  SCN_PREFIX,
  SYSTEMS,
  diagramStates,
  readModel,
  structure,
  type ArchElement,
  type CodeRef,
} from "./arch-model.ts";
import { parseSdoc } from "./sdoc.ts";
import { linkedFiles, markedUids } from "./trace.ts";

export { ARCH_ID } from "./arch-model.ts";
export const UNALLOCATED_SECTION = "Requirements without a unit";

export interface Requirement {
  id: string;
  mvp: string;
  verify: string;
  statement: string;
}

export function readRequirements(text: string): Requirement[] {
  return parseSdoc(text)
    .filter((n) => n.tag === "REQUIREMENT")
    .map((n) => ({
      id: n.fields.UID!,
      mvp: n.fields.MVP ?? "",
      verify: n.fields.VERIFY ?? "",
      statement: n.fields.STATEMENT ?? "",
    }));
}

export function isBuilt(r: Requirement, cited: Set<string>): boolean {
  if (r.mvp === "no" || r.statement.trimStart().startsWith("**Deferred")) return false;
  return r.mvp === "yes" || r.statement.includes("**As built") || cited.has(r.id);
}

export interface ArchInput {
  root: string;
  archText: string;
  requirements: Requirement[];
  /** TST id -> the requirements it proves */
  tests: Record<string, { reqs: string[] }>;
  decisions: Set<string>;
  /** UIDs that the markers in code and test files name */
  cited: Set<string>;
}

export interface ArchResult {
  errors: string[];
  elements: ArchElement[];
  counts: Record<string, number>;
  built: string[];
  allocated: string[];
  /** requirements without a unit, with the reason */
  unallocated: { id: string; reason: string }[];
  /** one entry per consumer of an interface */
  interfaces: { interface: string; consumer: string; provider: string; tests: number; gap: boolean }[];
  scenarios: number;
  persons: number;
}

export function archCheck(inp: ArchInput): ArchResult {
  const errors: string[] = [];
  const model = readModel(inp.archText);
  const { nodes, elements } = model;
  const byId = new Map<string, ArchElement>();
  const counts: Record<string, number> = Object.fromEntries(LEVELS.map((l) => [l, 0]));
  const ids = new Set<string>();
  const own = (id: string, kind: "element" | "interface" | "scenario" | "person") => {
    if (!ARCH_ID.test(id)) errors.push(`(a1) bad ARCH id "${id}"`);
    if (ids.has(id)) errors.push(`(a1) duplicate ${id}`);
    ids.add(id);
    const prefix = { interface: IF_PREFIX, scenario: SCN_PREFIX, person: PER_PREFIX, element: "" }[kind];
    if (prefix && !id.startsWith(prefix)) errors.push(`(a1) ${id}: ${kind} ids start with ${prefix}`);
    if (!prefix && [IF_PREFIX, SCN_PREFIX, PER_PREFIX].some((p) => id.startsWith(p)))
      errors.push(`(a1) ${id}: an element id must not start with ${IF_PREFIX}, ${SCN_PREFIX} or ${PER_PREFIX}`);
  };
  for (const e of elements) {
    own(e.id, "element");
    byId.set(e.id, e);
    if (!(LEVELS as readonly string[]).includes(e.level)) errors.push(`(a1) ${e.id}: unknown level "${e.level}"`);
    else counts[e.level]!++;
  }
  for (const i of model.interfaces) own(i.id, "interface");
  for (const s of model.scenarios) own(s.id, "scenario");
  for (const p of model.persons) own(p.id, "person");
  const systems = elements.filter((e) => e.level === "system").map((e) => e.id);
  if ([...systems].sort().join() !== [...SYSTEMS].sort().join())
    errors.push(`(a1) the systems are ${systems.join(", ") || "none"}, expected ${SYSTEMS.join(" and ")}`);
  const { containerOf, used } = structure(model);
  const reqs = new Map(inp.requirements.map((r) => [r.id, r]));
  const fileText = new Map<string, string | null>();
  const read = (p: string) => {
    if (!fileText.has(p))
      fileText.set(p, existsSync(join(inp.root, p)) ? readFileSync(join(inp.root, p), "utf8") : null);
    return fileText.get(p);
  };
  /** (rule) owner: the file exists and the fragment occurs in it */
  const checkRef = (rule: string, owner: string, what: string, r: CodeRef) => {
    const text = read(r.file);
    if (r.fragment?.includes("`"))
      errors.push(`(${rule}) ${owner}: "${r.fragment}" has a backquote, which breaks the page`);
    if (text == null) errors.push(`(${rule}) ${owner}: ${what} ${r.file} does not exist`);
    else if (r.fragment && !text.includes(r.fragment))
      errors.push(`(${rule}) ${owner}: "${r.fragment}" not found in ${r.file}`);
  };
  const interfaces: ArchResult["interfaces"] = [];

  for (const e of elements) {
    const lvl = LEVELS.indexOf(e.level as (typeof LEVELS)[number]);
    if (e.level === "system") {
      if (e.parent) errors.push(`(a2) ${e.id}: the system has no parent`);
    } else if (!e.parent) errors.push(`(a2) ${e.id}: no Parent`);
    else {
      const p = byId.get(e.parent);
      if (!p) errors.push(`(a3) ${e.id}: unknown parent ${e.parent}`);
      else if (LEVELS.indexOf(p.level as (typeof LEVELS)[number]) !== lvl - 1)
        errors.push(`(a2) ${e.id} (${e.level}): parent ${p.id} is a ${p.level}`);
    }
    if (!e.source.length) errors.push(`(a4) ${e.id}: no SOURCE`);
    for (const s of e.source)
      if (!existsSync(join(inp.root, s))) errors.push(`(a4) ${e.id}: SOURCE ${s} does not exist`);
    const home = containerOf(e.id);
    if ((e.level === "component" || e.level === "unit") && home)
      for (const s of e.source)
        if (!home.source.some((r) => s === r || s.startsWith(`${r.replace(/\/$/, "")}/`)))
          errors.push(`(a13) ${e.id}: SOURCE ${s} lies outside the SOURCE of its container ${home.id}`);
    if (e.level === "container") {
      if (!e.deployedAs?.fragment) errors.push(`(a14) ${e.id}: a container needs DEPLOYED_AS "file :: text"`);
      else checkRef("a14", e.id, "DEPLOYED_AS", e.deployedAs);
    } else if (e.deployedAs) errors.push(`(a14) ${e.id}: only a container has DEPLOYED_AS`);
    if (e.sharedWith.length && e.level !== "container" && e.level !== "component")
      errors.push(`(a15) ${e.id}: SHARED_WITH is for containers and components only`);
    for (const sw of e.sharedWith) {
      const c = byId.get(sw.id);
      if (!c) errors.push(`(a3) ${e.id}: unknown SHARED_WITH ${sw.id}`);
      else if (c.level !== "container")
        errors.push(`(a15) ${e.id}: SHARED_WITH ${sw.id} is a ${c.level}, not a container`);
      else if (sw.id === home?.id) errors.push(`(a15) ${e.id}: SHARED_WITH names its own container ${sw.id}`);
    }
    if ((e.level === "container" || e.level === "component") && !elements.some((k) => k.parent === e.id))
      errors.push(`(a18) ${e.id}: a ${e.level} without ${e.level === "container" ? "a component" : "a unit"}`);
    for (const d of e.decisions) if (!inp.decisions.has(d)) errors.push(`(a3) ${e.id}: unknown decision ${d}`);
    for (const x of e.external) {
      if (!x.fragment) errors.push(`(a10) ${e.id}: EXTERNAL ${x.name} needs "file :: text"`);
      checkRef("a10", e.id, `EXTERNAL ${x.name}:`, x);
    }
    for (const f of e.unitTests) if (read(f) == null) errors.push(`(a5) ${e.id}: unit test ${f} does not exist`);
    if (e.reqs.length && e.level !== "unit") errors.push(`(a7) ${e.id}: requirements are allocated to units only`);
    for (const r of e.reqs) if (!reqs.has(r)) errors.push(`(a3) ${e.id}: unknown requirement ${r}`);
    for (const t of e.tsts) {
      const tc = inp.tests[t];
      if (!tc) errors.push(`(a3) ${e.id}: unknown test case ${t}`);
      else if (!tc.reqs.some((r) => e.reqs.includes(r)))
        errors.push(`(a7) ${e.id}: ${t} proves ${tc.reqs.join("/")}, none of them allocated here`);
    }
  }

  for (const i of model.interfaces) {
    if (!i.provider) errors.push(`(a6) ${i.id}: no provider (Parent with ROLE: Provided by)`);
    else if (!byId.has(i.provider)) errors.push(`(a3) ${i.id}: unknown provider ${i.provider}`);
    else if (byId.get(i.provider)!.level !== "component")
      errors.push(`(a6) ${i.id}: the provider ${i.provider} is a ${byId.get(i.provider)!.level}, not a component`);
    if (!i.consumers.length) errors.push(`(a6) ${i.id}: no CONSUMERS`);
    const consumers = i.consumers.map((c) => c.id);
    for (const [k, c] of consumers.entries()) {
      if (!byId.has(c)) errors.push(`(a3) ${i.id}: unknown consumer ${c}`);
      else if (byId.get(c)!.level !== "component")
        errors.push(`(a6) ${i.id}: the consumer ${c} is a ${byId.get(c)!.level}, not a component`);
      if (c === i.provider) errors.push(`(a6) ${i.id}: ${c} is its own consumer`);
      if (consumers.indexOf(c) !== k) errors.push(`(a6) ${i.id}: consumer ${c} is listed twice`);
    }
    for (const t of i.tests) {
      if (!consumers.includes(t.consumer)) errors.push(`(a6) ${i.id}: test for ${t.consumer}, which is no consumer`);
      checkRef("a5", i.id, "test", t);
    }
    for (const g of i.gaps)
      if (!consumers.includes(g.consumer)) errors.push(`(a6) ${i.id}: gap for ${g.consumer}, which is no consumer`);
    for (const c of new Set(consumers)) {
      const n = i.tests.filter((t) => t.consumer === c).length;
      const gap = i.gaps.some((g) => g.consumer === c);
      if (!n && !gap) errors.push(`(a6) ${i.id}: ${c} has no integration test and no TEST_GAPS line`);
      interfaces.push({ interface: i.id, consumer: c, provider: i.provider ?? "", tests: n, gap });
    }
  }

  for (const i of model.interfaces) {
    const across = used.filter((u) => u.iface === i.id && !u.inProcess && byId.has(u.from)).map((u) => u.from);
    if (across.length && !i.technology)
      errors.push(`(a16) ${i.id}: ${across.join(", ")} call it from another container, so it needs a TECHNOLOGY`);
  }

  for (const p of model.persons) {
    if (!p.uses.length) errors.push(`(a17) ${p.id}: USES names no container`);
    for (const u of p.uses) {
      const c = byId.get(u.id);
      if (!c) errors.push(`(a3) ${p.id}: unknown container ${u.id} under USES`);
      else if (c.level !== "container" || c.parent !== SYSTEMS[0])
        errors.push(`(a17) ${p.id}: ${u.id} is no container of ${SYSTEMS[0]}`);
      if (!u.note) errors.push(`(a17) ${p.id}: the use of ${u.id} says not what for`);
    }
  }

  for (const s of model.scenarios) {
    for (const p of s.participants) if (!byId.has(p)) errors.push(`(a3) ${s.id}: unknown participant ${p}`);
    if (!s.evidence.length) errors.push(`(a10) ${s.id}: no EVIDENCE`);
    for (const r of s.evidence) {
      if (!r.fragment) errors.push(`(a10) ${s.id}: EVIDENCE ${r.file} needs "file :: text"`);
      checkRef("a10", s.id, "EVIDENCE", r);
    }
    for (const st of diagramStates(s.statement))
      if (!s.evidence.some((r) => r.fragment?.includes(st)))
        errors.push(`(a11) ${s.id}: state ${st} occurs in no EVIDENCE text`);
  }

  const want = contexts(model);
  for (const e of elements) {
    const w = want.get(e.id);
    if ((w?.context ?? undefined) !== e.context)
      errors.push(`(a12) ${e.id}: the CONTEXT diagram is not current, run node tools/trace/arch-diagrams.ts`);
    if ((w?.containerView ?? undefined) !== e.containerView)
      errors.push(`(a12) ${e.id}: the CONTAINER_VIEW diagram is not current, run node tools/trace/arch-diagrams.ts`);
  }

  const allocated = new Set(elements.flatMap((e) => e.reqs));
  const built = inp.requirements.filter((r) => isBuilt(r, inp.cited)).map((r) => r.id);
  const listed = new Map<string, string>();
  for (const n of nodes)
    if (n.tag === "TEXT" && n.sections.includes(UNALLOCATED_SECTION))
      for (const m of (n.fields.STATEMENT ?? "").matchAll(/^- (REQ-(?:F|NF)-\d{3})\b:?\s*(.*)$/gm))
        listed.set(m[1]!, m[2]!);
  const unallocated: ArchResult["unallocated"] = [];
  for (const r of inp.requirements) {
    if (allocated.has(r.id)) {
      if (listed.has(r.id)) errors.push(`(a9) ${r.id} is listed as without a unit but is allocated`);
      continue;
    }
    const reason = listed.get(r.id);
    if (reason === undefined) errors.push(`(a9) ${r.id} has no unit and is not listed under "${UNALLOCATED_SECTION}"`);
    if (built.includes(r.id) && !["inspection", "analysis"].includes(r.verify) && !reason?.startsWith("Not built:"))
      errors.push(`(a8) built requirement ${r.id} is allocated to no unit`);
    unallocated.push({ id: r.id, reason: reason ?? "" });
  }
  for (const id of listed.keys())
    if (!reqs.has(id)) errors.push(`(a3) unknown requirement ${id} in "${UNALLOCATED_SECTION}"`);
  return {
    errors,
    elements,
    counts,
    built,
    allocated: built.filter((r) => allocated.has(r)),
    unallocated,
    interfaces,
    scenarios: model.scenarios.length,
    persons: model.persons.length,
  };
}

/** The ARCH ids of architecture.sdoc: elements, interfaces, scenarios and persons (for the id registry). */
export function archIds(text: string): string[] {
  return parseSdoc(text)
    .filter((n) => ["ELEMENT", "INTERFACE", "SCENARIO", "PERSON"].includes(n.tag))
    .map((n) => n.fields.UID!)
    .sort();
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "../..");
  const reg = JSON.parse(readFileSync(join(root, "requirements/ids.json"), "utf8")) as {
    tests: Record<string, { reqs: string[] }>;
    specs: string[];
    adrs: string[];
  };
  const r = archCheck({
    root,
    archText: readFileSync(join(root, "docs/requirements/architecture.sdoc"), "utf8"),
    requirements: readRequirements(readFileSync(join(root, "docs/requirements/requirements.sdoc"), "utf8")),
    tests: reg.tests,
    decisions: new Set([...reg.specs, ...reg.adrs]),
    cited: markedUids(linkedFiles(root)),
  });
  const c = r.counts;
  console.log(
    `Architecture: ${r.elements.length} elements (${c.system} systems, ${c.container} containers, ${c.component} components, ${c.unit} units), ${r.persons} persons`,
  );
  console.log(`  built requirements allocated to a unit: ${r.allocated.length}/${r.built.length}`);
  console.log(`  without a unit: ${r.unallocated.map((u) => u.id).join(", ")}`);
  const notBuilt = r.unallocated.filter((u) => r.built.includes(u.id));
  for (const u of notBuilt) console.log(`    ${u.id} (MVP or cited, no unit): ${u.reason}`);
  const tested = r.interfaces.filter((i) => i.tests > 0);
  const gaps = r.interfaces.filter((i) => i.gap);
  const n = new Set(r.interfaces.map((i) => i.interface)).size;
  console.log(
    `  interfaces: ${n}, consumers: ${r.interfaces.length}, with integration tests: ${tested.length}, gaps: ${gaps.length}`,
  );
  for (const g of gaps) console.log(`    gap: ${g.consumer} -> ${g.interface}`);
  console.log(`  scenarios: ${r.scenarios}`);
  if (r.errors.length) {
    console.log(`\nArchitecture gate errors (${r.errors.length}):\n  ${r.errors.join("\n  ")}`);
    if (process.argv.includes("--gate")) process.exit(1);
  } else console.log("Architecture gate: OK");
}
