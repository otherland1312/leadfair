// The records of docs/requirements/architecture.sdoc as data, for the architecture gate (arch.ts) and the diagram
// generator (arch-diagrams.ts). The levels follow the C4 model (c4model.com).
//   ELEMENT     a part of the system: system, container, component or unit
//   INTERFACE   what one component offers to others: the contract, its technology across processes, its provider, its
//               consumers and their tests
//   PERSON      a role of people who use leadfair, and the containers they use
//   SCENARIO    a flow or a state machine as a diagram, with the code that shows each step or state
import { parseSdoc, type SdocNode } from "./sdoc.ts";

export const ARCH_ID = /^ARCH-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/;
// Assembled, so that the trace gate does not read them as ARCH ids. Examples: ARCH-IF-API-IAM, ARCH-SCN-CAPTURE.
export const IF_PREFIX = ["ARCH", "IF", ""].join("-");
export const SCN_PREFIX = ["ARCH", "SCN", ""].join("-");
export const PER_PREFIX = ["ARCH", "PER", ""].join("-");
export const LEVELS = ["system", "container", "component", "unit"] as const;
/** The product system and the separate system of the development and verification tooling. */
export const SYSTEMS = ["ARCH-SYS", "ARCH-DEV"] as const;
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

/** "ARCH-APP: what for" */
export interface Use {
  id: string;
  note: string;
}

export interface ArchElement {
  id: string;
  level: string;
  title: string;
  parent?: string;
  source: string[];
  external: External[];
  /** other containers that run the code of this container or component */
  sharedWith: Use[];
  /** how a container is started or shipped: a file and a text in it */
  deployedAs?: CodeRef;
  unitTests: string[];
  decisions: string[];
  reqs: string[];
  tsts: string[];
  /** the generated CONTEXT field, as it is in the file */
  context?: string;
  /** the generated CONTAINER_VIEW field of a system, as it is in the file */
  containerView?: string;
}

export interface ArchPerson {
  id: string;
  title: string;
  uses: Use[];
}

export interface ArchInterface {
  id: string;
  title: string;
  provider?: string;
  /** how another container reaches it, for example "HTTPS, JSON" */
  technology?: string;
  consumers: Use[];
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
  persons: ArchPerson[];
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

const uses = (v?: string): Use[] =>
  lines(v).map((l) => {
    const [id, note] = keyed(l);
    return { id, note };
  });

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
    sharedWith: uses(f.SHARED_WITH),
    ...(f.DEPLOYED_AS !== undefined ? { deployedAs: codeRef(f.DEPLOYED_AS) } : {}),
    unitTests: lines(f.UNIT_TESTS),
    decisions: (f.DECISIONS ?? "")
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean),
    reqs: n.relations.filter((r) => r.type === "Parent" && r.role === "Allocated").map((r) => r.value),
    tsts: n.relations.filter((r) => r.type === "Child" && r.role === "Verified by").map((r) => r.value),
    ...(f.CONTEXT !== undefined ? { context: f.CONTEXT } : {}),
    ...(f.CONTAINER_VIEW !== undefined ? { containerView: f.CONTAINER_VIEW } : {}),
  };
}

export function toPerson(n: SdocNode): ArchPerson {
  return { id: n.fields.UID ?? "", title: n.fields.TITLE ?? "", uses: uses(n.fields.USES) };
}

export function toInterface(n: SdocNode): ArchInterface {
  const f = n.fields;
  const provider = n.relations.find((r) => r.type === "Parent" && r.role === PROVIDER_ROLE)?.value;
  return {
    id: f.UID ?? "",
    title: f.TITLE ?? "",
    ...(provider ? { provider } : {}),
    ...(f.TECHNOLOGY ? { technology: f.TECHNOLOGY } : {}),
    consumers: uses(f.CONSUMERS),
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
    persons: nodes.filter((n) => n.tag === "PERSON").map(toPerson),
  };
}

/** The structure of a model: parents, containers and where code runs. */
export function structure(m: ArchModel) {
  const byId = new Map(m.elements.map((e) => [e.id, e]));
  /** the nearest ancestor (or the element itself) on a level */
  const up = (id: string, level: string): ArchElement | undefined => {
    let e = byId.get(id);
    const seen = new Set<string>();
    while (e && e.level !== level && e.parent && !seen.has(e.id)) {
      seen.add(e.id);
      e = byId.get(e.parent);
    }
    return e?.level === level ? e : undefined;
  };
  const containerOf = (id: string) => up(id, "container");
  const systemOf = (id: string) => up(id, "system");
  /** The containers that run the code of an element: its container, the containers named under SHARED_WITH by the
   * element and its container, and, in turn, the containers that those containers share their code with. */
  const runsIn = (id: string): Set<string> => {
    const home = containerOf(id);
    const out = new Set<string>();
    const todo = [...(home ? [home.id] : []), ...(byId.get(id)?.sharedWith.map((s) => s.id) ?? [])];
    while (todo.length) {
      const c = todo.pop()!;
      if (out.has(c)) continue;
      out.add(c);
      for (const s of byId.get(c)?.sharedWith ?? []) todo.push(s.id);
    }
    return out;
  };
  /** every use of an interface: consumer -> provider, with what is used, the interface and whether the consumer runs
   * the provider's code in its own process */
  const used = m.interfaces.flatMap((i) =>
    i.provider
      ? i.consumers.map((c) => ({
          from: c.id,
          to: i.provider!,
          note: c.note,
          iface: i.id,
          technology: i.technology,
          inProcess: runsIn(i.provider!).has(containerOf(c.id)?.id ?? ""),
        }))
      : [],
  );
  return { byId, containerOf, systemOf, runsIn, used };
}

/** The states of the Mermaid state diagrams in a text: every name on either side of a "-->" ([*] excluded). */
export function diagramStates(text: string): string[] {
  const states = new Set<string>();
  for (const block of text.matchAll(/stateDiagram-v2\n([\s\S]*?)<\/pre>/g))
    for (const m of block[1]!.matchAll(/^\s*(\w+|\[\*\])\s*-->\s*(\w+|\[\*\])/gm))
      for (const s of [m[1]!, m[2]!]) if (s !== "[*]") states.add(s);
  return [...states];
}
