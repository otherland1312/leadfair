// @relation(US-334, scope=file)
// The CRM history of a lead in plain sentences ("created contact, linked company Kessler
// Antriebe, filled 4 empty fields"). Built from the lead.synced audit entries. AC2: no internal
// identifier ever reaches the text (no CRM ids, no leadfair ids, no error codes); company names come
// from the lead itself.

import { crmDisplayName } from "./connectors.ts";

export interface SyncedEntry {
  at: string;
  diff: {
    crm?: string;
    object?: string;
    action?: "created" | "updated";
    organization?: { action?: "created" | "updated" } | null;
    patchedFields?: string[];
    replayed?: boolean;
    activity?: "created" | "updated" | "kept" | null;
    notes?: { created: number; updated: number; deleted: number } | null;
    deal?: "created" | "linked" | null;
    conflicts?: number;
  };
}

const OBJECT_WORD: Record<string, string> = {
  contacts: "contact",
  contact: "contact",
  Contact: "contact",
  Lead: "lead",
  lead: "lead",
  companies: "company",
  company: "company",
  Account: "account",
};
const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;

/** one sentence per push, newest last */
export function historySentences(
  entries: readonly SyncedEntry[],
  o: { company?: string | null; organizationWord?: string } = {},
): string[] {
  const out: string[] = [];
  for (const e of entries) {
    const d = e.diff ?? {};
    const what = OBJECT_WORD[d.object ?? ""] ?? "record";
    if (d.replayed) {
      out.push(`already in ${crmDisplayName(d.crm ?? "")}, nothing written twice`);
      continue;
    }
    const parts: string[] = [];
    parts.push(d.action === "created" ? `created ${what}` : `linked existing ${what}`);
    if (d.organization?.action) {
      const org = o.organizationWord ?? (d.crm === "salesforce" ? "account" : "company");
      const name = o.company?.trim() ? ` ${o.company.trim().slice(0, 120)}` : "";
      parts.push(d.organization.action === "created" ? `created ${org}${name}` : `linked ${org}${name}`);
    }
    const filled = d.action === "updated" ? (d.patchedFields ?? []).length : 0;
    if (filled) parts.push(`filled ${n(filled, "empty field")}`);
    if (d.action === "updated" && !filled) parts.push("changed no CRM value");
    if (d.activity === "created") parts.push("added the conversation");
    if (d.activity === "updated") parts.push("added a conversation update");
    if (d.notes?.created) parts.push(`added ${n(d.notes.created, "note")}`);
    if (d.notes?.updated) parts.push(`updated ${n(d.notes.updated, "note")}`);
    if (d.notes?.deleted) parts.push(`removed ${n(d.notes.deleted, "note")}`);
    if (d.deal === "created") parts.push("opened a deal");
    if (d.deal === "linked") parts.push("linked the open deal");
    if (d.conflicts) parts.push(`kept ${n(d.conflicts, "CRM value")} changed in the CRM (your admin decides)`);
    out.push(parts.join(", "));
  }
  return out;
}
