// Leads the server refused for good stay visible and retryable on the phone. A refused
// create leaves no row in `leads` (the next download removes the local copy), so the list is
// rebuilt from the payloads kept in `sync_issues`. "Retry" writes the lead back as a new local
// write (new mutation ids), so it uploads again once the cause (e.g. event scope) is fixed.
import type { Mutation } from "@leadfair/sync-core";
import type { LeadRepo } from "./repo.ts";
import { CONTACT_COLUMNS, SCALAR_COLUMNS, type LeadRow } from "./schema.ts";

export interface ParkedLead {
  leadId: string;
  code: string;
  reason: string;
  at: string;
  row: LeadRow;
}

interface IssueRow {
  id: string;
  lead_id: string;
  code: string;
  reason: string;
  payload: string | null;
  at: string;
}

const COLUMN_OF: Record<string, string> = {
  ...Object.fromEntries(Object.entries(SCALAR_COLUMNS).map(([c, p]) => [p, c])),
  ...Object.fromEntries(Object.entries(CONTACT_COLUMNS).map(([c, k]) => [`contact.${k}`, c])),
};

/** path -> value of all kept mutations of one lead, later writes win. */
function valuesOf(issues: IssueRow[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const i of [...issues].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1))) {
    const m = i.payload ? (JSON.parse(i.payload) as Mutation | null) : null;
    for (const p of m?.patches ?? []) out[p.path] = p.value;
  }
  return out;
}

export function rowFromValues(id: string, v: Record<string, unknown>): LeadRow {
  const row: Record<string, unknown> = { id, answers: "{}" };
  const answers: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(v)) {
    if (path.startsWith("answers.")) {
      if (value !== null) answers[path.slice(8)] = value;
    } else if (COLUMN_OF[path])
      row[COLUMN_OF[path]] = path === "consent" ? (value === null ? null : JSON.stringify(value)) : value;
  }
  row.answers = JSON.stringify(answers);
  return row as unknown as LeadRow;
}

export async function parkedLeads(repo: LeadRepo, eventId?: string): Promise<ParkedLead[]> {
  const db = repo.device.db;
  const issues = await db.getAll<IssueRow>(
    "SELECT * FROM sync_issues WHERE code NOT LIKE 'dropped:%' AND lead_id NOT IN (SELECT id FROM leads) ORDER BY at",
  );
  const byLead = new Map<string, IssueRow[]>();
  for (const i of issues) byLead.set(i.lead_id, [...(byLead.get(i.lead_id) ?? []), i]);
  const out: ParkedLead[] = [];
  for (const [leadId, list] of byLead) {
    const row = rowFromValues(leadId, valuesOf(list));
    if (!row.event_id || (eventId && row.event_id !== eventId)) continue;
    const last = list[list.length - 1]!;
    out.push({ leadId, code: last.code, reason: last.reason, at: last.at, row });
  }
  return out;
}

/** Write a parked lead back as a fresh local write and clear its issues; it uploads on the next sync. */
export async function retryParked(repo: LeadRepo, leadId: string): Promise<boolean> {
  const db = repo.device.db;
  const issues = await db.getAll<IssueRow>(
    "SELECT * FROM sync_issues WHERE lead_id = ? AND code NOT LIKE 'dropped:%'",
    [leadId],
  );
  if (!issues.length) return false;
  const v = valuesOf(issues);
  await repo.restore(leadId, v);
  await db.execute("DELETE FROM sync_issues WHERE lead_id = ?", [leadId]);
  return true;
}

/** The user saw the problem ("Fix") and accepts the server's version. */
export async function dismissIssues(repo: LeadRepo, leadId: string): Promise<void> {
  await repo.device.db.execute("DELETE FROM sync_issues WHERE lead_id = ?", [leadId]);
}
