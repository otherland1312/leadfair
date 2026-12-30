// @relation(REQ-F-102, scope=file)
// Personal-data inventory and Art. 15 export for persons, conversations and note entries
// (SPEC-24). Merged into apps/api/src/privacy/pii.ts (inventory) and exportSubject()
// (privacy/erasure.ts) by one hook each. Erasure itself runs in the database, in the erasing
// transaction (migrations 0700, 0701, 0703): eraseLead() sets lead.erased_at, which
//   - unlinks the conversation from its person; the person is recomputed from its remaining live
//     conversations (values and keys), or deleted with its keys when none remains;
//   - deletes every note entry of the conversation (and their conflict_log rows);
//   - removes the conversation from sync.lead_v, sync.team_conversation_v and its entries from
//     sync.note_entry_v; the feed replicates the deletes into <db>_sync.
// tests/sync/erasure-persons.int.test.ts proves it in both databases.
import type { Queryable } from "@leadfair/db";

type Entry = { class: "subject" | "pseudonymous" | "staff" | "none"; how: string };

export const CONVERSATION_PII_PLAN: Record<string, Entry> = {
  person: {
    class: "subject",
    how: "the deduplicated visitor (names, e-mails, phones, badge ids, company), recomputed from its live conversations; deleted with the last one",
  },
  person_key_block: {
    class: "pseudonymous",
    how: "sha256 of addresses seen with two incompatible names (never a person key); no link to a person",
  },
  person_merge: { class: "pseudonymous", how: "merge provenance (person ids, bridging conversation id) for the split" },
  person_suggestion: {
    class: "pseudonymous",
    how: "duplicate-review suggestions (conversation id, person id); deleted with the conversation",
  },
  person_key: {
    class: "subject",
    how: "sha256 dedupe keys of e-mail / badge id; follow the person (dropped when no live conversation holds the value)",
  },
  note_entry: {
    class: "subject",
    how: "the note log of a conversation (author, time, text); deleted when the conversation is erased",
  },
  "sync.team_conversation_v": {
    class: "subject",
    how: "team view of a conversation (name, company, owner, intention); leaves with the tombstone, in <db> and <db>_sync",
  },
  "sync.note_entry_v": {
    class: "subject",
    how: "device projection of note entries; leaves with the entry or its conversation, in <db> and <db>_sync",
  },
  "sync.consent_text_v": { class: "none", how: "device projection of the published consent / notice texts" },
  // colleague communication tied to leads
  help_request: {
    class: "staff",
    how: "a booth colleague's 'Need help' request (requester, optional topic, who answered); its conversation link is cleared when the conversation is erased",
  },
  "sync.help_request_v": { class: "staff", how: "device projection of help requests, in <db> and <db>_sync" },
  lead_task: {
    class: "subject",
    how: "a task the owner confirmed from a call note (text about the visitor); deleted when the conversation is erased, exported with it",
  },
};

/** Art. 15 export section per subject table. */
export const CONVERSATION_EXPORT: Record<string, string> = {
  person: "persons",
  person_key: "persons",
  note_entry: "noteEntries",
  "sync.team_conversation_v": "leads",
  "sync.note_entry_v": "noteEntries",
  lead_task: "leadTasks",
};

/** The person, conversation and note sections of the Art. 15 export for these conversations. */
export async function exportConversationData(q: Queryable, tenantId: string, leadIds: string[]) {
  // only the person id and which of THESE conversations belong to it. The person's aggregated
  // values can hold other people's data after a wrong merge; the subject's own values are in `leads`.
  const persons = (
    await q.query(
      `select l.person_id as id, array_agg(l.id order by l.captured_at) as conversations
     from lead l where l.tenant_id = $1 and l.id = any($2::uuid[]) and l.person_id is not null group by l.person_id order by 1`,
      [tenantId, leadIds],
    )
  ).rows;
  const noteEntries = (
    await q.query(
      `select lead_id, id, author_label, body, created_at, edited_at, deleted_at from note_entry
     where tenant_id = $1 and lead_id = any($2::uuid[]) order by lead_id, hlc`,
      [tenantId, leadIds],
    )
  ).rows;
  const leadTasks = (
    await q.query(
      "select lead_id, id, text, due_on, created_at, done_at from lead_task where tenant_id = $1 and lead_id = any($2::uuid[]) order by lead_id, created_at",
      [tenantId, leadIds],
    )
  ).rows;
  return { persons, noteEntries, leadTasks };
}
