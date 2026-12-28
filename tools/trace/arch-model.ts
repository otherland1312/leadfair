// The records of docs/requirements/architecture.sdoc as data, for the architecture gate (arch.ts) and the diagram
// generator (arch-diagrams.ts).
//   ELEMENT     a part of the system: system, subsystem, component or unit
//   INTERFACE   what one element offers to others: the contract, its provider, its consumers and their tests
//   SCENARIO    a flow or a state machine as a diagram, with the code that shows each step or state
import { parseSdoc, type SdocNode } from "./sdoc.ts";

export const ARCH_ID = /^ARCH-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/;
// Assembled, so that the trace gate does not read them as ARCH ids. Examples: ARCH-IF-API-IAM, ARCH-SCN-CAPTURE.
export const IF_PREFIX = ["ARCH", "IF", ""].join("-");
export const SCN_PREFIX = ["ARCH", "SCN", ""].join("-");
export const LEVELS = ["system", "subsystem", "component", "unit"] as const;
/** The relation role from an interface to the element that provides it. */
export const PROVIDER_ROLE = "Provided by";

/** A place in the code: a file, and optionally a text that must occur in it. */
export interface CodeRef {
  file: string;
  fragment?: string;
}

export interface ArchTest extends CodeRef {
  /** the consumer whose use of the interface the test exercises */
  consumer: string;
}

export interface External extends CodeRef {
  name: string;
}

export interface ArchElement {
  id: string;
  level: string;
  title: string;
  parent?: string;
  source: string[];
  external: External[];
  unitTests: string[];
  decisions: string[];
  reqs: string[];
  tsts: string[];
  /** the generated CONTEXT field, as it is in the file */
  context?: string;
}

export interface ArchInterface {
  id: string;
  title: string;
  provider?: string;
  consumers: { id: string; note: string }[];
  tests: ArchTest[];
  gaps: { consumer: string; reason: string }[];
}

export interface ArchScenario {
  id: string;
  title: string;
  statement: string;
  participants: string[];
  evidence: CodeRef[];
}

export interface ArchModel {
  nodes: SdocNode[];
  elements: ArchElement[];
  interfaces: ArchInterface[];
  scenarios: ArchScenario[];
}

/** The entries of a list field: one per line, an optional "- " bullet is dropped. */
export const lines = (v?: string) =>
  (v ?? "")
    .split("\n")
    .map((l) => l.trim().replace(/^- /, ""))
    .filter(Boolean);

/** "ARCH-API: rest" -> [ARCH-API, rest] */
const keyed = (l: string): [string, string] => {
  const i = l.indexOf(":");
  return i < 0 ? [l, ""] : [l.slice(0, i).trim(), l.slice(i + 1).trim()];
};

/** "path :: text" -> { file, fragment } */
export const codeRef = (s: string): CodeRef => {
  const i = s.indexOf(" :: ");
  return i < 0 ? { file: s.trim() } : { file: s.slice(0, i).trim(), fragment: s.slice(i + 4).trim() };
};

export function toElement(n: SdocNode): ArchElement {
  const f = n.fields;
  return {
    id: f.UID ?? "",
    level: f.LEVEL ?? "",
    title: f.TITLE ?? "",
    parent: n.parents[0],
    source: lines(f.SOURCE),
    external: lines(f.EXTERNAL).map((l) => {
      const [name, rest] = keyed(l);
      return { name, ...codeRef(rest) };
    }),
    unitTests: lines(f.UNIT_TESTS),
    decisions: (f.DECISIONS ?? "")
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean),
    reqs: n.relations.filter((r) => r.type === "Parent" && r.role === "Allocated").map((r) => r.value),
    tsts: n.relations.filter((r) => r.type === "Child" && r.role === "Verified by").map((r) => r.value),
    ...(f.CONTEXT !== undefined ? { context: f.CONTEXT } : {}),
  };
}

export function toInterface(n: SdocNode): ArchInterface {
  const f = n.fields;
  const provider = n.relations.find((r) => r.type === "Parent" && r.role === PROVIDER_ROLE)?.value;
  return {
    id: f.UID ?? "",
    title: f.TITLE ?? "",
    ...(provider ? { provider } : {}),
    consumers: lines(f.CONSUMERS).map((l) => {
      const [id, note] = keyed(l);
      return { id, note };
    }),
    tests: lines(f.TESTS).map((l) => {
      const [consumer, rest] = keyed(l);
      return { consumer, ...codeRef(rest) };
    }),
    gaps: lines(f.TEST_GAPS).map((l) => {
      const [consumer, reason] = keyed(l);
      return { consumer, reason };
    }),
  };
}

export function toScenario(n: SdocNode): ArchScenario {
  const f = n.fields;
  return {
    id: f.UID ?? "",
    title: f.TITLE ?? "",
    statement: f.STATEMENT ?? "",
    participants: lines(f.PARTICIPANTS).map((l) => keyed(l)[0]),
    evidence: lines(f.EVIDENCE).map(codeRef),
  };
}

export function readModel(text: string): ArchModel {
  const nodes = parseSdoc(text);
  return {
    nodes,
    elements: nodes.filter((n) => n.tag === "ELEMENT").map(toElement),
    interfaces: nodes.filter((n) => n.tag === "INTERFACE").map(toInterface),
    scenarios: nodes.filter((n) => n.tag === "SCENARIO").map(toScenario),
  };
}

/** The states of the Mermaid state diagrams in a text: every name on either side of a "-->" ([*] excluded). */
export function diagramStates(text: string): string[] {
  const states = new Set<string>();
  for (const block of text.matchAll(/stateDiagram-v2\n([\s\S]*?)<\/pre>/g))
    for (const m of block[1]!.matchAll(/^\s*(\w+|\[\*\])\s*-->\s*(\w+|\[\*\])/gm))
      for (const s of [m[1]!, m[2]!]) if (s !== "[*]") states.add(s);
  return [...states];
}
