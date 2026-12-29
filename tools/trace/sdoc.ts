// A small reader and writer for the StrictDoc (.sdoc) files in docs/requirements. The trace tools read the
// requirement, test, story and decision records from there, so CI needs no Python and no StrictDoc install.
// Only the subset of the format that these files use is supported: [[SECTION]] blocks, nodes such as
// [REQUIREMENT], composite nodes such as [[STORY]] ... [[/STORY]] that hold other nodes, single-line fields,
// multi-line fields between >>> and <<<, and Parent / Child relations with an optional ROLE.

export interface SdocRelation {
  type: string;
  value: string;
  role?: string;
}

export interface SdocNode {
  tag: string;
  fields: Record<string, string>;
  /** values of the Parent relations without a role */
  parents: string[];
  /** every relation in file order */
  relations: SdocRelation[];
  /** titles of the enclosing sections, outermost first */
  sections: string[];
  /** UID of the innermost composite node ([[STORY]] ... [[/STORY]]) that holds this node; absent outside one */
  within?: string;
}

export function parseSdoc(text: string): SdocNode[] {
  const lines = text.split("\n");
  const nodes: SdocNode[] = [];
  const sections: string[] = [];
  let cur: SdocNode | null = null;
  let inGrammar = false;
  let pendingSection = false;
  const composites: SdocNode[] = [];
  const holder = new Map<SdocNode, SdocNode>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = /^\[\[([A-Z_]+)\]\]$/.exec(line);
    if (open && open[1] !== "SECTION") {
      pendingSection = false;
      inGrammar = false;
      cur = { tag: open[1]!, fields: {}, parents: [], relations: [], sections: [...sections] };
      if (composites.length) holder.set(cur, composites.at(-1)!);
      composites.push(cur);
      nodes.push(cur);
      continue;
    }
    const close = /^\[\[\/([A-Z_]+)\]\]$/.exec(line);
    if (close && close[1] !== "SECTION") {
      if (composites.at(-1)?.tag !== close[1]) throw new Error(`line ${i + 1}: ${line} closes no open [[${close[1]}]]`);
      composites.pop();
      cur = null;
      continue;
    }
    if (line === "[[SECTION]]") {
      cur = null;
      inGrammar = false;
      pendingSection = true;
      continue;
    }
    if (line === "[[/SECTION]]") {
      sections.pop();
      cur = null;
      continue;
    }
    const tag = /^\[([A-Z_]+)\]$/.exec(line);
    if (tag) {
      pendingSection = false;
      inGrammar = tag[1] === "GRAMMAR" || tag[1] === "DOCUMENT";
      cur = inGrammar ? null : { tag: tag[1]!, fields: {}, parents: [], relations: [], sections: [...sections] };
      if (cur && composites.length) holder.set(cur, composites.at(-1)!);
      if (cur) nodes.push(cur);
      continue;
    }
    if (pendingSection) {
      const t = /^TITLE: (.*)$/.exec(line);
      if (t) {
        sections.push(t[1]!);
        pendingSection = false;
      }
      continue;
    }
    if (!cur || inGrammar) continue;
    if (line === "RELATIONS:") {
      for (; i + 1 < lines.length && /^[- ] /.test(lines[i + 1]!); i++) {
        const l = lines[i + 1]!;
        const t = /^- TYPE: (.*)$/.exec(l);
        if (t) cur.relations.push({ type: t[1]!.trim(), value: "" });
        const kv = /^\s+(VALUE|ROLE): (.*)$/.exec(l);
        const r = cur.relations.at(-1);
        if (kv && r) {
          if (kv[1] === "VALUE") r.value = kv[2]!.trim();
          else r.role = kv[2]!.trim();
        }
      }
      for (const r of cur.relations) if (r.type === "Parent" && !r.role) cur.parents.push(r.value);
      continue;
    }
    const f = /^([A-Z_]+): (.*)$/.exec(line);
    if (!f) continue;
    if (f[2] === ">>>") {
      const body: string[] = [];
      for (i++; i < lines.length && lines[i] !== "<<<"; i++) body.push(lines[i]!);
      cur.fields[f[1]!] = body.join("\n");
    } else cur.fields[f[1]!] = f[2]!;
  }
  if (composites.length) throw new Error(`[[${composites.at(-1)!.tag}]] is not closed`);
  for (const [n, h] of holder) n.within = h.fields.UID ?? "";
  return nodes;
}

/** One field line: multi-line text (or text that would break a single line) goes between >>> and <<<. */
export function sdocField(key: string, value: string, multi = false): string {
  const v = value.trim();
  if (multi || v.includes("\n") || v.length > 100) return `${key}: >>>\n${v}\n<<<`;
  return `${key}: ${v}`;
}
