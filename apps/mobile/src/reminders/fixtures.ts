// Shared fixtures of the booth-day tests (not a test file).
import { buildList, type LeadRow } from "@leadfair/capture-core";
import type { Questionnaire } from "@leadfair/domain";

export const NOW = new Date(2026, 10, 28, 18, 0, 0).getTime(); // 18:00 local, before leaving the hall
export const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
export const Q: Questionnaire = {
  id: "q",
  title: "q",
  scoreRules: [],
  questions: [
    { id: "interest", label: "Interest", type: "multi", options: ["Drives", "Software"], required: true },
    { id: "followup", label: "Follow-up", type: "single", options: ["Call", "Offer"], required: true },
  ],
} as unknown as Questionnaire;

let n = 0;
export function row(p: Partial<LeadRow> = {}): LeadRow {
  n++;
  return {
    id: `0193a6c0-0000-7000-8000-${String(n).padStart(12, "0")}`,
    tenant_id: "t1",
    event_id: "e1",
    source: "manual",
    status: "captured",
    captured_by: "jonas",
    captured_at: iso(10 * 60_000),
    completed_at: iso(5 * 60_000),
    deleted_at: null,
    consent: null,
    notes: null,
    card_image: null,
    raw_qr: null,
    first_name: "Anna",
    last_name: "Becker",
    email: null,
    company: "Becker GmbH",
    job_title: null,
    phone: null,
    mobile: null,
    website: null,
    street: null,
    city: null,
    zip: null,
    country: null,
    answers: JSON.stringify({ interest: ["Drives"], followup: "Call" }),
    score: 50,
    score_version: null,
    crm_status: "synced",
    crm_reason: null,
    conflicts: 0,
    field_hlc: null,
    updated_at: iso(5 * 60_000),
    edit_meta: null,
    ...p,
  };
}
export const list = (rows: LeadRow[], pending: string[] = [], issues: string[] = []) =>
  buildList(rows, Q, { pending: new Set(pending), uploading: new Set(), issues: new Set(issues) });
