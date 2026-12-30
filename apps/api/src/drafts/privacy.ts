// @relation(US-346, REQ-F-102, scope=file)
// personal-data inventory and Art. 15 export for follow-up drafts (SPEC-24). Merged into
// apps/api/src/privacy/pii.ts (inventory) and exportSubject() (privacy/erasure.ts) by one line each. Erasure runs in
// the database: migration 0830 deletes a conversation's drafts when eraseLead() sets lead.erased_at (and the FK
// cascades on a hard delete).
import type { Queryable } from "@leadfair/db";

type Entry = { class: "subject" | "pseudonymous" | "staff" | "none"; how: string };

export const DRAFT_PII_PLAN: Record<string, Entry> = {
  followup_draft: {
    class: "subject",
    how: "AI follow-up drafts of a conversation (subject, body, flagged claims, model, prompt version, who asked, when marked sent, the subject and text marked as sent); deleted when the conversation is erased, exported with it",
  },
  followup_draft_quota: {
    class: "none",
    how: "drafts per conversation and day (counts only, cost guard); deleted with the conversation",
  },
};

export const DRAFT_EXPORT: Record<string, string> = { followup_draft: "followUpDrafts" };

/** The draft section of the Art. 15 export for these conversations. */
export async function exportDraftData(q: Queryable, tenantId: string, leadIds: string[]) {
  const followUpDrafts = (
    await q.query(
      "select lead_id, id, model, route, region, prompt_version, language, marketing, subject, body, segments, created_at, sent_at, sent_subject, sent_body from followup_draft where tenant_id = $1 and lead_id = any($2::uuid[]) order by lead_id, created_at",
      [tenantId, leadIds],
    )
  ).rows;
  return { followUpDrafts };
}
