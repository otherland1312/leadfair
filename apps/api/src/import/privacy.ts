// @relation(REQ-F-102, scope=range_start)
// Organiser import personal-data inventory (SPEC-24), merged into apps/api/src/privacy/pii.ts by one
// spread. Erasure runs in the database (migration 0771, trigger lead_wp7a_import_erase): erasing a
// conversation deletes the import rows that point to it or hold its e-mail / full name, and the parts
// of uploads of its event still in progress. Everything else is purged with its job after 30 days.
type Entry = { class: "subject" | "pseudonymous" | "staff" | "none"; how: string };
// @relation(REQ-F-102, scope=range_end)

export const IMPORT_PII_PLAN: Record<string, Entry> = {
  import_row: {
    class: "subject",
    how: "cells of one row of an organiser export (visitor data) + the contact before the import (undo); deleted with the conversation's erasure, else with the job after 30 days",
  },
  import_part: {
    class: "subject",
    how: "raw parts of an upload in progress; deleted when the file is parsed, by an erasure at the event, or after 1 day",
  },
  import_job: { class: "none", how: "file name, column headers, mapping, counts" },
  import_mapping: { class: "none", how: "column mapping remembered per organiser (header names only)" },
  badge_source: {
    class: "staff",
    how: "badge source per event; the decoded values of the event manager's own test badge",
  },
  setup_notice: {
    class: "none",
    how: "which notice e-mail went out for an event (missing languages, recipient count)",
  },
};

/** Art. 15 export section per import subject table (parts in progress cannot be attributed: never exported). */
export const IMPORT_EXPORT: Record<string, string> = {
  import_row: "organiserImports",
  import_part: "organiserImports",
};

/** The organiser-export rows that belong to these conversations (cells keyed by the file's headers). */
export async function exportImportData(
  q: { query: (s: string, p: unknown[]) => Promise<{ rows: any[] }> },
  tenantId: string,
  leadIds: string[],
) {
  // the rows linked to these conversations, and the unlinked rows of their events that name them (the same
  // e-mail, badge code or full name: duplicates, skipped and error rows)
  const rows = (
    await q.query(
      `with s as (select l.id, l.event_id, lower(nullif(btrim(l.contact ->> 'email'), '')) as e,
                       case when l.source = 'badge' then lower(nullif(regexp_replace(coalesce(l.raw_qr, ''), '\\s', '', 'g'), '')) end as b,
                       lower(nullif(btrim(l.contact ->> 'firstName'), '')) as f, lower(nullif(btrim(l.contact ->> 'lastName'), '')) as ln
                from lead l where l.tenant_id = $1 and l.id = any($2::uuid[]))
     select distinct j.id as job_id, j.organiser, j.file_name, j.imported_at, j.headers, j.created_at, r.n, r.cells, r.outcome, r.lead_id
     from import_row r join import_job j on j.tenant_id = r.tenant_id and j.id = r.job_id
     join s on (r.lead_id = s.id) or (j.event_id = s.event_id and exists (select 1 from unnest(r.cells) c0, lateral (select lower(btrim(c0)) as c) x where
          (s.e is not null and x.c = s.e) or (s.b is not null and regexp_replace(x.c, '\\s', '', 'g') = s.b)
          or (s.f is not null and s.ln is not null and (x.c = s.f || ' ' || s.ln or x.c = s.ln || ', ' || s.f)))
          or (s.f is not null and s.ln is not null and exists (select 1 from unnest(r.cells) c where lower(btrim(c)) = s.f) and exists (select 1 from unnest(r.cells) c where lower(btrim(c)) = s.ln)))
     where r.tenant_id = $1 order by j.created_at, r.n`,
      [tenantId, leadIds],
    )
  ).rows;
  return {
    organiserImports: rows.map((r) => ({
      importId: r.job_id,
      organiser: r.organiser,
      file: r.file_name,
      importedAt: r.imported_at,
      row: r.n,
      outcome: r.outcome,
      leadId: r.lead_id,
      values: Object.fromEntries((r.headers ?? []).map((h: string, i: number) => [h, r.cells[i] ?? ""])),
    })),
  };
}
