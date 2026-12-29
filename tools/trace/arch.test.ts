// The architecture gate must be live: every rule fails on a seeded fault (ARCH-OPS-CI-TRACE). The levels are the C4
// levels: system, container, component, unit. The fixtures reuse real
// ARCH ids so that the trace gate, which checks every ARCH id this file names, stays green.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contexts, label, MAX_SIDE, writeContexts } from "./arch-diagrams.ts";
import { diagramStates, IF_PREFIX, readModel } from "./arch-model.ts";
import { archCheck, archIds, isBuilt, type ArchInput, type Requirement } from "./arch.ts";

const repo = (files: Record<string, string>) => {
  const d = mkdtempSync(join(tmpdir(), "lc-arch-"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(d, p, ".."), { recursive: true });
    writeFileSync(join(d, p), c);
  }
  return d;
};

// Requirement and test case ids are assembled, so that this file does not count as a test of real requirements.
const [R1, R2] = ["001", "002"].map((n) => ["REQ", "F", n].join("-"));
const [T1, T2] = ["001", "002"].map((n) => ["TST", n].join("-"));
const el = (lines: string[]) => ["[ELEMENT]", ...lines].join("\n");
const rel = (...r: string[][]) => ["RELATIONS:", ...r.flat()];
const parent = (v: string) => ["- TYPE: Parent", `  VALUE: ${v}`];
const alloc = (v: string) => ["- TYPE: Parent", `  VALUE: ${v}`, "  ROLE: Allocated"];
const verified = (v: string) => ["- TYPE: Child", `  VALUE: ${v}`, "  ROLE: Verified by"];

const system = el(["UID: ARCH-SYS", "LEVEL: system", "TITLE: S", "STATEMENT: s", "SOURCE: src"]);
const tooling = el(["UID: ARCH-DEV", "LEVEL: system", "TITLE: T", "STATEMENT: t", "SOURCE: src"]);
const container = (extra: string[] = [], id = "ARCH-API", sys = "ARCH-SYS") =>
  el([
    `UID: ${id}`,
    "LEVEL: container",
    "TITLE: A",
    "STATEMENT: a",
    "SOURCE: src",
    ...extra,
    "DEPLOYED_AS: src/c/flow.ts :: queued",
    ...rel(parent(sys)),
  ]);
const component = (extra: string[] = []) =>
  el([
    "UID: ARCH-API-HTTP",
    "LEVEL: component",
    "TITLE: C",
    "STATEMENT: c",
    "SOURCE: src/c",
    ...extra,
    "DECISIONS: ADR-001",
    ...rel(parent("ARCH-API")),
  ]);
const other = el([
  "UID: ARCH-API-IAM",
  "LEVEL: component",
  "TITLE: D",
  "STATEMENT: d",
  "SOURCE: src/d",
  ...rel(parent("ARCH-API")),
]);
/** ARCH-API-IAM offers an interface, ARCH-API-HTTP uses it */
const iface = (
  extra: string[] = ["TESTS: >>>", "- ARCH-API-HTTP: tests/c.int.test.ts :: C talks to D", "<<<"],
  provider = "ARCH-API-IAM",
) =>
  [
    "[INTERFACE]",
    "UID: ARCH-IF-API-IAM",
    "TITLE: D interface",
    "STATEMENT: the d contract",
    "CONSUMERS: >>>",
    "- ARCH-API-HTTP: the d interface",
    "<<<",
    ...extra,
    ...(provider ? rel(["- TYPE: Parent", `  VALUE: ${provider}`, "  ROLE: Provided by"]) : []),
  ].join("\n");
const scenario = (diagram: string[], evidence: string[]) =>
  [
    "[SCENARIO]",
    "UID: ARCH-SCN-OUTBOX",
    "TITLE: S",
    "STATEMENT: >>>",
    "A flow.",
    "",
    ".. raw:: html",
    "",
    '   <pre class="mermaid">',
    ...diagram.map((l) => `   ${l}`),
    "   </pre>",
    "<<<",
    "PARTICIPANTS: >>>",
    "- ARCH-API-HTTP: the caller",
    "<<<",
    "EVIDENCE: >>>",
    ...evidence.map((e) => `- ${e}`),
    "<<<",
  ].join("\n");
const unit = (r: string[][] = [alloc(R1), verified(T1)], source = "src/c/u.ts") =>
  el([
    "UID: ARCH-API-HTTP-APP",
    "LEVEL: unit",
    "TITLE: U",
    "STATEMENT: u",
    `SOURCE: ${source}`,
    ...rel(parent("ARCH-API-HTTP"), ...r),
  ]);
const unallocated = (lines: string[]) =>
  [
    "[[SECTION]]",
    "TITLE: Requirements without a unit",
    "",
    "[TEXT]",
    "STATEMENT: >>>",
    ...lines,
    "<<<",
    "",
    "[[/SECTION]]",
  ].join("\n");

const reqs: Requirement[] = [
  { id: R1, mvp: "yes", verify: "test", statement: "Built" },
  { id: R2, mvp: "later", verify: "test", statement: "**Deferred: pilot.** Not yet" },
];
const files = {
  "src/c/u.ts": "",
  "src/d/x.ts": "",
  "tests/c.int.test.ts": 'test("C talks to D", () => {})',
  "src/c/flow.ts": "status = 'queued' then status = 'sent' via `tick`",
};
/** The document with its CONTEXT diagrams written, as the generator leaves it. */
const input = (doc: string[], root = repo(files), extra: Partial<ArchInput> = {}): ArchInput => ({
  root,
  archText: writeContexts(doc.join("\n\n")),
  requirements: reqs,
  tests: { [T1]: { reqs: [R1] }, [T2]: { reqs: [R2] } },
  decisions: new Set(["ADR-001"]),
  cited: new Set(),
  ...extra,
});
const otherUnit = el([
  "UID: ARCH-API-IAM-KEYS",
  "LEVEL: unit",
  "TITLE: K",
  "STATEMENT: k",
  "SOURCE: src/d/x.ts",
  ...rel(parent("ARCH-API-IAM")),
]);
/** index: 0 system, 1 container, 2 component, 3 unit, 4 other component, 5 unallocated, 6 interface, 7 tooling, 8 unit of the other component */
const clean = () => [
  system,
  container(),
  component(),
  unit(),
  other,
  unallocated([`- ${R2}: Deferred: pilot.`]),
  iface(),
  tooling,
  otherUnit,
];

test("ARCH-OPS-CI-TRACE arch gate: a consistent document passes and reports counts, allocation and interfaces", () => {
  const r = archCheck(input(clean()));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.counts, { system: 2, container: 1, component: 2, unit: 2 });
  assert.deepEqual(r.built, [R1]);
  assert.deepEqual(r.allocated, [R1]);
  assert.deepEqual(r.unallocated, [{ id: R2, reason: "Deferred: pilot." }]);
  assert.deepEqual(r.interfaces, [
    { interface: "ARCH-IF-API-IAM", consumer: "ARCH-API-HTTP", provider: "ARCH-API-IAM", tests: 1, gap: false },
  ]);
  assert.deepEqual(archIds(clean().join("\n\n")), [
    "ARCH-API",
    "ARCH-API-HTTP",
    "ARCH-API-HTTP-APP",
    "ARCH-API-IAM",
    "ARCH-API-IAM-KEYS",
    "ARCH-DEV",
    "ARCH-IF-API-IAM",
    "ARCH-SYS",
  ]);
});

test("ARCH-OPS-CI-TRACE arch gate: an unknown ARCH id fails (parent, provider and consumer)", () => {
  const doc = clean();
  doc[3] = doc[3]!.replace("VALUE: ARCH-API-HTTP\n", "VALUE: ARCH-OPS\n");
  doc[6] = iface(undefined, "ARCH-WORKER").replace("- ARCH-API-HTTP: the d", "- ARCH-OPS: the d");
  const e = archCheck(input(doc)).errors;
  assert.ok(e.includes("(a3) ARCH-API-HTTP-APP: unknown parent ARCH-OPS"), e.join("\n"));
  assert.ok(e.includes("(a3) ARCH-IF-API-IAM: unknown provider ARCH-WORKER"), e.join("\n"));
  assert.ok(e.includes("(a3) ARCH-IF-API-IAM: unknown consumer ARCH-OPS"), e.join("\n"));
});

test("ARCH-OPS-CI-TRACE arch gate: a parent on the wrong level fails", () => {
  const doc = clean();
  doc[3] = doc[3]!.replace("VALUE: ARCH-API-HTTP\n", "VALUE: ARCH-API\n");
  assert.ok(archCheck(input(doc)).errors.includes("(a2) ARCH-API-HTTP-APP (unit): parent ARCH-API is a container"));
});

test("ARCH-OPS-CI-TRACE arch gate: a SOURCE path that does not exist fails", () => {
  const doc = clean();
  doc[3] = unit(undefined, "src/c/gone.ts");
  assert.deepEqual(archCheck(input(doc)).errors, ["(a4) ARCH-API-HTTP-APP: SOURCE src/c/gone.ts does not exist"]);
});

test("ARCH-OPS-CI-TRACE arch gate: a built requirement without a unit fails", () => {
  const doc = clean();
  doc[3] = unit([]);
  const e = archCheck(input(doc)).errors;
  assert.ok(e.includes(`(a8) built requirement ${R1} is allocated to no unit`), e.join("\n"));
  assert.ok(e.includes(`(a9) ${R1} has no unit and is not listed under "Requirements without a unit"`));
});

test("ARCH-OPS-CI-TRACE arch gate: a built requirement may be listed only as 'Not built:' or as an inspection requirement", () => {
  const doc = clean();
  doc[3] = unit([]);
  doc[5] = unallocated([`- ${R1}: Not built: no code yet.`, `- ${R2}: Deferred: pilot.`]);
  assert.deepEqual(archCheck(input(doc)).errors, []);
  doc[5] = unallocated([`- ${R1}: No code unit.`, `- ${R2}: Deferred: pilot.`]);
  assert.deepEqual(archCheck(input(doc)).errors, [`(a8) built requirement ${R1} is allocated to no unit`]);
  const inspected = reqs.map((r) => (r.id === R1 ? { ...r, verify: "inspection" } : r));
  assert.deepEqual(archCheck(input(doc, undefined, { requirements: inspected })).errors, []);
});

test("ARCH-OPS-CI-TRACE arch gate: built means MVP yes, an As built note or a citation, never Deferred or MVP no", () => {
  const id = ["REQ", "F", "998"].join("-"); // assembled: a cited id would make it built in the real repository
  const r = (mvp: string, statement: string): Requirement => ({ id, mvp, verify: "test", statement });
  const none = new Set<string>();
  assert.equal(isBuilt(r("yes", "x"), none), true);
  assert.equal(isBuilt(r("later", "x **As built:** y"), none), true);
  assert.equal(isBuilt(r("later", "x"), new Set([id])), true);
  assert.equal(isBuilt(r("later", "x"), none), false);
  assert.equal(isBuilt(r("yes", "**Deferred: pilot.** x"), new Set([id])), false);
  assert.equal(isBuilt(r("no", "x"), new Set([id])), false);
});

test("ARCH-OPS-CI-TRACE arch gate: a listed integration test that does not exist, or a name not in the file, fails", () => {
  const doc = clean();
  doc[6] = iface(["TESTS: >>>", "- ARCH-API-HTTP: tests/gone.int.test.ts", "<<<"]);
  assert.deepEqual(archCheck(input(doc)).errors, ["(a5) ARCH-IF-API-IAM: test tests/gone.int.test.ts does not exist"]);
  doc[6] = iface(["TESTS: >>>", "- ARCH-API-HTTP: tests/c.int.test.ts :: C ignores D", "<<<"]);
  assert.deepEqual(archCheck(input(doc)).errors, [
    '(a5) ARCH-IF-API-IAM: "C ignores D" not found in tests/c.int.test.ts',
  ]);
});

test("ARCH-OPS-CI-TRACE arch gate: each consumer of an interface needs an integration test or a listed gap", () => {
  const doc = clean();
  doc[6] = iface([]);
  assert.deepEqual(archCheck(input(doc)).errors, [
    "(a6) ARCH-IF-API-IAM: ARCH-API-HTTP has no integration test and no TEST_GAPS line",
  ]);
  doc[6] = iface(["TEST_GAPS: >>>", "- ARCH-API-HTTP: needs a live CRM", "<<<"]);
  const r = archCheck(input(doc));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.interfaces, [
    { interface: "ARCH-IF-API-IAM", consumer: "ARCH-API-HTTP", provider: "ARCH-API-IAM", tests: 0, gap: true },
  ]);
});

test("ARCH-OPS-CI-TRACE arch gate: an interface needs a provider, and tests and gaps name only its consumers", () => {
  const doc = clean();
  doc[6] = iface(
    ["TESTS: >>>", "- ARCH-API-IAM: tests/c.int.test.ts", "<<<", "TEST_GAPS: >>>", "- ARCH-API: none", "<<<"],
    "",
  );
  const e = archCheck(input(doc)).errors;
  assert.ok(e.includes("(a6) ARCH-IF-API-IAM: no provider (Parent with ROLE: Provided by)"), e.join("\n"));
  assert.ok(e.includes("(a6) ARCH-IF-API-IAM: test for ARCH-API-IAM, which is no consumer"), e.join("\n"));
  assert.ok(e.includes("(a6) ARCH-IF-API-IAM: gap for ARCH-API, which is no consumer"), e.join("\n"));
  const bad = ["ARCH", "API", "IAM", "X"].join("-"); // assembled: not a real id
  doc[6] = iface().replace("UID: ARCH-IF-API-IAM", `UID: ${bad}`);
  assert.ok(archCheck(input(doc)).errors.includes(`(a1) ${bad}: interface ids start with ${IF_PREFIX}`));
});

test("ARCH-OPS-CI-TRACE arch gate: an EXTERNAL or EVIDENCE text must occur in its file and have no backquote", () => {
  const doc = clean();
  doc[2] = component(["EXTERNAL: >>>", "- A CRM: src/c/flow.ts :: status = 'gone'", "<<<"]);
  doc.push(scenario(["sequenceDiagram", "  A->>B: tick"], ["src/c/missing.ts :: tick", "src/c/flow.ts :: via `tick`"]));
  const e = archCheck(input(doc)).errors;
  assert.ok(e.includes(`(a10) ARCH-API-HTTP: "status = 'gone'" not found in src/c/flow.ts`), e.join("\n"));
  assert.ok(e.includes("(a10) ARCH-SCN-OUTBOX: EVIDENCE src/c/missing.ts does not exist"), e.join("\n"));
  assert.ok(e.includes('(a10) ARCH-SCN-OUTBOX: "via `tick`" has a backquote, which breaks the page'), e.join("\n"));
});

test("ARCH-OPS-CI-TRACE arch gate: every state of a state diagram must occur in the evidence", () => {
  const states = ["stateDiagram-v2", "  [*] --> queued : write", "  queued --> sent : answered", "  sent --> [*]"];
  assert.deepEqual(diagramStates(scenario(states, [])), ["queued", "sent"]);
  const doc = [...clean(), scenario(states, ["src/c/flow.ts :: status = 'queued'"])];
  assert.deepEqual(archCheck(input(doc)).errors, ["(a11) ARCH-SCN-OUTBOX: state sent occurs in no EVIDENCE text"]);
  doc[9] = scenario(states, ["src/c/flow.ts :: status = 'queued'", "src/c/flow.ts :: status = 'sent'"]);
  const r = archCheck(input(doc));
  assert.deepEqual(r.errors, []);
  assert.equal(r.scenarios, 1);
});

test("ARCH-OPS-CI-TRACE arch gate: a stale or hand-edited CONTEXT diagram fails", () => {
  const text = input(clean()).archText;
  const stale = text.replace('-->|"the d interface"|', '-->|"something else"|');
  assert.notEqual(stale, text);
  const e = archCheck({ ...input(clean()), archText: stale }).errors;
  assert.deepEqual(e, [
    "(a12) ARCH-API-HTTP: the CONTEXT diagram is not current, run node tools/trace/arch-diagrams.ts",
  ]);
  assert.equal(writeContexts(stale), text);
});

test("ARCH-OPS-CI-TRACE arch diagrams: a component shows its users, what it uses and its outside systems", () => {
  const doc = clean();
  doc[2] = component(["EXTERNAL: >>>", "- A CRM: src/c/flow.ts :: queued", "<<<"]);
  const m = readModel(writeContexts(doc.join("\n\n")));
  const c = contexts(m);
  assert.deepEqual([...c.keys()], ["ARCH-SYS", "ARCH-API", "ARCH-API-HTTP", "ARCH-API-IAM", "ARCH-DEV"]);
  const http = c.get("ARCH-API-HTTP")!;
  assert.match(http.context!, /API_HTTP\["C<br>ARCH-API-HTTP"\]:::focus/);
  assert.match(http.context!, /API_HTTP -->\|"the d interface"\| API_IAM/);
  assert.match(http.context!, /x0\["A CRM"\]:::ext/);
  assert.match(http.context!, /\*\*Uses:\*\* \[LINK: ARCH-IF-API-IAM\]/);
  assert.match(c.get("ARCH-API-IAM")!.context!, /API_HTTP -->\|"the d interface"\| API_IAM/);
  assert.match(c.get("ARCH-API")!.context!, /subgraph g_self\["A"\]/);
  assert.match(c.get("ARCH-SYS")!.context!, /SYS --> x0/);
  assert.match(c.get("ARCH-SYS")!.containerView!, /API --> x0/);
});

test("ARCH-OPS-CI-TRACE arch diagrams: many users become one 'N more' box, labels wrap and stay short", () => {
  const users = [
    "ARCH-APP-SHELL",
    "ARCH-APP-CORE",
    "ARCH-APP-CONV",
    "ARCH-CON-SHELL",
    "ARCH-CON-ADMIN",
    "ARCH-JOB-RUN",
    "ARCH-JOB-MAIL",
    "ARCH-OPS-RUN",
    "ARCH-OPS-CI",
  ];
  const doc = [
    system,
    container(),
    other,
    ...users.map((u) =>
      el([`UID: ${u}`, "LEVEL: component", "TITLE: U", "STATEMENT: u", "SOURCE: src", ...rel(parent("ARCH-API"))]),
    ),
    iface(["TEST_GAPS: >>>", ...users.map((u) => `- ${u}: none`), "<<<"]).replace(
      "- ARCH-API-HTTP: the d interface",
      users.map((u) => `- ${u}: x`).join("\n"),
    ),
  ];
  const d = contexts(readModel(doc.join("\n\n"))).get("ARCH-API-IAM")!.context!;
  assert.match(d, new RegExp(`more_in\\["${users.length - MAX_SIDE + 1} more users"\\]`));
  assert.equal((d.match(/-->\|"x"\|/g) ?? []).length, MAX_SIDE - 1);
  assert.equal(label("one two three four five six seven", 10), "one two<br>three four<br>five six<br>seven");
  assert.equal(label('a "quoted" <b> text that is far too long to keep', 60, 30), "a quoted b text that is ...");
});

test("ARCH-OPS-CI-TRACE arch gate: allocation on a component and a test case of another requirement fail", () => {
  const doc = clean();
  doc[3] = unit([alloc(R1), verified(T2)]);
  doc[4] = el([
    "UID: ARCH-API-IAM",
    "LEVEL: component",
    "TITLE: D",
    "STATEMENT: d",
    "SOURCE: src/d",
    ...rel(parent("ARCH-API"), alloc(R2)),
  ]);
  doc[5] = unallocated([]);
  const e = archCheck(input(doc)).errors;
  assert.ok(e.includes(`(a7) ARCH-API-HTTP-APP: ${T2} proves ${R2}, none of them allocated here`), e.join("\n"));
  assert.ok(e.includes("(a7) ARCH-API-IAM: requirements are allocated to units only"), e.join("\n"));
});

test("ARCH-OPS-CI-TRACE arch gate: the list of requirements without a unit must be current", () => {
  const doc = clean();
  doc[5] = unallocated([`- ${R1}: Deferred.`, `- ${R2}: Deferred: pilot.`]);
  assert.deepEqual(archCheck(input(doc)).errors, [`(a9) ${R1} is listed as without a unit but is allocated`]);
});

test("ARCH-OPS-CI-TRACE arch gate: the systems are exactly ARCH-SYS and ARCH-DEV", () => {
  const doc = clean();
  doc[7] = "";
  assert.ok(archCheck(input(doc)).errors.includes("(a1) the systems are ARCH-SYS, expected ARCH-SYS and ARCH-DEV"));
});

test("ARCH-OPS-CI-TRACE arch gate: a SOURCE path outside the container's SOURCE fails", () => {
  const doc = clean();
  doc[1] = container().replace("SOURCE: src", "SOURCE: src/c");
  const e = archCheck(input(doc)).errors;
  assert.ok(
    e.includes("(a13) ARCH-API-IAM: SOURCE src/d lies outside the SOURCE of its container ARCH-API"),
    e.join("\n"),
  );
  assert.ok(e.includes("(a13) ARCH-API-IAM-KEYS: SOURCE src/d/x.ts lies outside the SOURCE of its container ARCH-API"));
});

test("ARCH-OPS-CI-TRACE arch gate: a container needs DEPLOYED_AS whose text occurs, no other element has one", () => {
  const doc = clean();
  doc[1] = container().replace("DEPLOYED_AS: src/c/flow.ts :: queued", "DEPLOYED_AS: src/c/flow.ts :: started");
  doc[2] = component(["DEPLOYED_AS: src/c/flow.ts :: queued"]);
  const e = archCheck(input(doc)).errors;
  assert.ok(e.includes('(a14) ARCH-API: "started" not found in src/c/flow.ts'), e.join("\n"));
  assert.ok(e.includes("(a14) ARCH-API-HTTP: only a container has DEPLOYED_AS"), e.join("\n"));
});

test("ARCH-OPS-CI-TRACE arch gate: SHARED_WITH names other containers, on containers and components only", () => {
  const doc = clean();
  doc[2] = component(["SHARED_WITH: >>>", "- ARCH-API: same", "- ARCH-API-IAM: no container", "<<<"]);
  doc[3] = unit().replace("SOURCE: src/c/u.ts", "SOURCE: src/c/u.ts\nSHARED_WITH: ARCH-API: x");
  const e = archCheck(input(doc)).errors;
  assert.ok(e.includes("(a15) ARCH-API-HTTP: SHARED_WITH names its own container ARCH-API"), e.join("\n"));
  assert.ok(e.includes("(a15) ARCH-API-HTTP: SHARED_WITH ARCH-API-IAM is a component, not a container"), e.join("\n"));
  assert.ok(e.includes("(a15) ARCH-API-HTTP-APP: SHARED_WITH is for containers and components only"), e.join("\n"));
});

test("ARCH-OPS-CI-TRACE arch gate: a call from another container needs a TECHNOLOGY, a call in-process does not", () => {
  const worker = [
    container([], "ARCH-WORKER"),
    el([
      "UID: ARCH-JOB-RUN",
      "LEVEL: component",
      "TITLE: J",
      "STATEMENT: j",
      "SOURCE: src/j",
      ...rel(parent("ARCH-WORKER")),
    ]),
    el([
      "UID: ARCH-JOB-RUN-SEAM",
      "LEVEL: unit",
      "TITLE: S",
      "STATEMENT: s",
      "SOURCE: src/j/s.ts",
      ...rel(parent("ARCH-JOB-RUN")),
    ]),
  ];
  const call = iface(["TEST_GAPS: >>>", "- ARCH-JOB-RUN: none", "<<<"]).replace(
    "- ARCH-API-HTTP: the d interface",
    "- ARCH-JOB-RUN: d",
  );
  const root = repo({ ...files, "src/j/s.ts": "" });
  const doc = [...clean().slice(0, 6), call, ...clean().slice(7), ...worker];
  assert.deepEqual(archCheck(input(doc, root)).errors, [
    "(a16) ARCH-IF-API-IAM: ARCH-JOB-RUN call it from another container, so it needs a TECHNOLOGY",
  ]);
  doc[6] = call.replace("STATEMENT: the d contract", "STATEMENT: the d contract\nTECHNOLOGY: HTTPS");
  assert.deepEqual(archCheck(input(doc, root)).errors, []);
  // the job worker runs the code of the API server: the same use is an in-process call
  doc[1] = container(["SHARED_WITH: ARCH-WORKER: runs this program"]);
  doc[6] = call;
  assert.deepEqual(archCheck(input(doc, root)).errors, []);
  const views = contexts(readModel(writeContexts(doc.join("\n\n"))));
  assert.doesNotMatch(views.get("ARCH-SYS")!.containerView!, /WORKER -->/);
});

test("ARCH-OPS-CI-TRACE arch gate: a person uses containers of leadfair and says what for", () => {
  const person = (uses: string[]) =>
    [
      "[PERSON]",
      "UID: ARCH-PER-BOOTH",
      "TITLE: Booth staff",
      "STATEMENT: p",
      "USES: >>>",
      ...uses.map((u) => `- ${u}`),
      "<<<",
    ].join("\n");
  const doc = [...clean(), person(["ARCH-API: capture", "ARCH-API-HTTP: x", "ARCH-API"])];
  const e = archCheck(input(doc)).errors;
  assert.ok(e.includes("(a17) ARCH-PER-BOOTH: ARCH-API-HTTP is no container of ARCH-SYS"), e.join("\n"));
  assert.ok(e.includes("(a17) ARCH-PER-BOOTH: the use of ARCH-API says not what for"), e.join("\n"));
  doc[9] = person(["ARCH-API: capture"]);
  const r = archCheck(input(doc));
  assert.deepEqual(r.errors, []);
  assert.equal(r.persons, 1);
  const views = contexts(readModel(writeContexts(doc.join("\n\n"))));
  assert.match(views.get("ARCH-SYS")!.context!, /PER_BOOTH\(\["Booth staff"\]\):::ext/);
  assert.match(views.get("ARCH-SYS")!.containerView!, /PER_BOOTH -->\|"capture"\| API/);
});

test("ARCH-OPS-CI-TRACE arch gate: a container without a component and a component without a unit fail", () => {
  const doc = clean();
  doc[8] = "";
  doc.push(container([], "ARCH-WORKER"));
  const e = archCheck(input(doc)).errors;
  assert.ok(e.includes("(a18) ARCH-API-IAM: a component without a unit"), e.join("\n"));
  assert.ok(e.includes("(a18) ARCH-WORKER: a container without a component"), e.join("\n"));
});
