# Sync contract

Current version: **1.6**, declared as `SYNC_CONTRACT_VERSION` in `packages/sync-core/src/contract.ts`.

This page fixes what a phone receives from PowerSync and what it may send back. Other parts of the code base
**consume** the contract: they read these tables and columns and send these mutations. They do not edit
`infra/powersync/sync-rules.yaml`, the `sync.*` projections in the database or `apps/mobile/src/powersync/schema.ts`
on their own. Phones in the field run older app versions for weeks, so every change is a contract change: a new
migration, a new version on this page and updated contract tests (section 10), all in the same commit (ADR-023).

Decisions: ADR-021 and D13 (projections in a separate sync database `<db>_sync`), ADR-022 (per-field HLC merge),
ADR-027 and D20 (person vs conversation), ADR-028 and D21 (note log), D22 (team view).

## Changes

- **1.6** (D30, hand-over and team communication)
  - `team_conversations` gains the last hand-over of a conversation (`handed_by_user_id`, `handed_by_label`,
    `handed_at`, `handover_note_id`), so the new owner's phone is notified over live sync.
  - New upload entity `handover` (section 4).
  - `note_entries.mentions` (US-246).
  - New table `help_requests` in the new bucket `team_help` and upload entities `help_request` / `help_answer`
    (US-247).
- **1.5** (US-124, customer branding)
  - `events` gains the column `branding`: the event's effective customer branding as JSON text
    `{name, light, dark, accent}`. `light` and `dark` are the sha256 of the logo PNGs, served at
    `/brand/c/<tenant_id>/<sha>.png`. The event's own logo wins over the workspace logo. Null means the LeadFair logo.
  - No table, bucket or rule changed.
- **1.4** (D29, configurable rating)
  - `events` gains the column `rating`: the event's rating setting as JSON `{ enabled, scale: "hot_warm_cold" | "abc"
    | "custom", levels: [{ key, label_de, label_en, crm_value, tone }] }` with 2 to 5 levels, best first. The server
    always stores the levels of a preset too. Null (a server before 1.4) means the default: on, Hot / Warm / Cold.
  - `leads.rating` carries the key of a level (`hot`, `A`, a custom key, pattern `[A-Za-z0-9_-]{1,32}`). Before 1.4
    it was A / B / C.
  - Values stored before 1.4 are not rewritten. A / B / C map onto the event's scale by position (A = first level,
    B = second, C = third, clamped to the last). The phone does this with `ratingIndex` in
    `@leadfair/design-tokens/vocab`, the server with the SQL function `lc_rating_index`.
  - The server accepts any key of that pattern, because the scale may change while a phone is offline. A key the
    scale does not know reads as "not rated".
  - With rating switched off the phone shows no rating control and no list badge. Stored values stay.
  - No bucket or rule changed other than the added column.
- **1.3** (US-206/AC2, conversations outside the CRM)
  - `leads.crm_status` gains the value `csv_only` (section 2). No table, column, bucket or rule changed.
  - A "no scan" field was requested but is **not** added. The server derives "a conversation without a person" from
    the data (typed-in source, no name, e-mail or phone), so the phone's "No scan" marker stays local.
  - `POST /api/sync/person-lookup` takes an optional `name {first, last}` of the fresh capture and answers
    `nameChecked` per conversation (section 5).
- **1.2** (consent per purpose)
  - The consent payload gains `purposes`: evidence per purpose, including the spoken question (section 4).
  - A "No" and a "shown, no answer" are recorded (`consent_history` `refused` / `shown_no_answer`).
  - Consent texts gain the purpose `marketing_question` (no new table or bucket).
  - `consent_texts` gains the column `privacy_url`, `events` the column `camera_default`.
- **1.1** (consent method)
  - The consent payload (`leads.consent`, upload path `consent`) gains `method` and `textVersionId` (section 4).
  - No table, column, bucket or rule changed.
- **1.0**: first frozen version.

## 1. Model

| Concept | Table | Notes |
|---|---|---|
| Person (deduplicated visitor) | `person`, `person_key`, `person_key_block`, `person_merge`, `person_suggestion` | Server only; devices see `person_id`. Keys: `sha256("email:" + lower(trim(email)))` (workspace-wide; never for role / shared addresses: `ROLE_LOCAL_PARTS` + `tenant.settings.personKeyRoleLocalParts`, never for an address seen with two incompatible names), `sha256("badge:" + event_id + ":" + trim(code))` (per event). Same function on the phone: `personKey()` in `@leadfair/sync-core`. A key links only with compatible names; otherwise own person + a review suggestion. Several compatible persons merge into the oldest (recorded); the merge is split again when the bridging conversation changes its keys or leaves. A conversation without keys keeps its person. |
| Conversation (visit report) | `lead` (not renamed) | Columns: `person_id`, `rating` (a level key of the event's rating scale, 1.4; A / B / C before), `contact_type` (customer, prospect, competitor, applicant, press, other; null = prospect), `intention` (derived: answer to the single-choice question flagged `intention`, else null = "no topic yet"), `owner_user_id` + `owner_label` (default: the capturing user; routing may reassign), `visitor_language`, `captured_device`, `attached_to`. |
| Note entry | `note_entry` | One row per entry: author (from the login), device time, creation HLC (the log order), body, `edited_at`, `deleted_at` (final, body scrubbed), `crm_remote_ids` (set by the CRM push). |
| Follow-up | no new column | The questionnaire answers + `email_message`; reminders are local to the phone. |
| Consent texts | `consent_notice` | Every published version reaches the phone; the phone shows `currentConsentText()`. |

The server never merges two conversations. One exception is the **same capture** (US-208). At the first upload of a
conversation only, when the same phone and login captured another source at most 2 minutes earlier AND it is clearly
the same visitor (same badge / QR payload, or the same non-role e-mail with compatible names), it is attached to the
first. Empty fields are complemented with their clocks, never consent. The first conversation is re-scored and goes
to the CRM again. The second is tombstoned with `attached_to` (its data stays). The answer carries `attached_to`. An
unclear case gives two conversations and `possible_same_capture` as a hint.

`lead.notes` stays as a legacy LWW field for older app versions, web capture and `/v1`. Its value is mirrored into
one entry per conversation (`origin = 'legacy'`, id derived from the lead id, `visibility = 'owner'`: the capturer
and the managers see it, not the team, until the author shares it). An edit of that entry in the log writes
`lead.notes`. A delete in the log clears `lead.notes` for good (later writes are ignored). The log is the only
source for new code, and the CRM push sends entries, not `lead.notes`.

## 2. Device tables (download)

`id` is PowerSync's row id in every table. Types: `text` unless marked `int`.

| Device table | Source projection | Columns | Buckets |
|---|---|---|---|
| `leads` | `sync.lead_v` | tenant_id, event_id, status, source, captured_by, captured_at, completed_at, consent, notes, raw_qr, answers, first_name, last_name, email, company, job_title, phone, mobile, website, street, city, zip, country, score (int), score_version, crm_status, crm_reason, conflicts (int), field_hlc, updated_at, **person_id, rating, contact_type, intention, owner_user_id, owner_label, visitor_language** | `own_leads` (own conversations), `event_leads` (managers) |
| `events` | `sync.event_v` | tenant_id, slug, name, starts_on, ends_on, questionnaire, questionnaire_version_id, **camera_default** (1.2: the badge-source camera default `badge` / `card`, null = not decided), **rating** (1.4: the rating setting as JSON, null = default), **branding** (1.5: JSON text `{name, light, dark, accent}`, kept current when the logo, accent or company name changes) | `event_config` |
| `team_conversations` | `sync.team_conversation_v` | tenant_id, event_id, person_id, person_name, company, owner_user_id, owner_label, intention, captured_at, updated_at, **handed_by_user_id, handed_by_label, handed_at, handover_note_id** (1.6: the last hand-over to the current owner; null = never handed over) | `team_view` |
| `note_entries` | `sync.note_entry_v` | tenant_id, lead_id, event_id, author_user_id, author_label, body, created_at, hlc, edited_at, updated_at, **mentions** (1.6: JSON array of mentioned user ids, event team only) | `team_notes` (shared entries of team-visible conversations), `own_notes`, `event_notes` (managers) |
| `help_requests` | `sync.help_request_v` | tenant_id, event_id, lead_id, requester_user_id, requester_label, topic, targets (JSON array or null = everyone on duty), created_at, expires_at, answered_by_user_id, answered_by_label, answered_at (1.6, US-247) | `team_help` |
| `consent_texts` | `sync.consent_text_v` | tenant_id, purpose (`marketing_email`, `capture_notice`, `partner_sharing`, **`marketing_question`** 1.2), language, version, body, valid_from, **privacy_url** (1.2: `mail_policy.privacy_url` on `capture_notice` rows, else null; kept current when the policy changes) | `consent_texts` |

Hidden bucket keys (in the projection, never sent): `sync.lead_v.captured_by_principal`,
`sync.note_entry_v.conversation_principal`, `sync.note_entry_v.audience` (`team` | `owner`).

**Team view (D22)** never carries: score, score_version, rating, contact_type, consent, signature,
card_image, email, phone, mobile, answers, notes, raw_qr, street, city, zip, ocr_text
(`TEAM_VIEW_FORBIDDEN`). It holds live conversations only: not tombstoned, not erased, not discarded.

`crm_status` values: `pending`, `review`, `error`, `synced`, `paused` (CRM outage state), `csv_only`, or null.
`csv_only` (1.3, US-206/AC2) marks a conversation without a person whose company matches no CRM account. It stays
out of the CRM and is in the CSV export, final until an edit. The phone shows it as sent, never "In CRM", with "No
matching CRM account. In the CSV export." A conversation without a person that matched an account is `synced`
(its activity lies on the account).

## 3. Token claims and buckets

The API issues the token (`GET /api/sync/token`, 5 min). Claims: `tid`, `sub` (principal ref),
`evs` (events in scope), `mevs` (managers' events), **`tevs`** (events whose team view the caller
receives: roles with `team.read`, users only), `did`.

| Bucket | Parameter | Rows |
|---|---|---|
| `event_config` | `evs` | events |
| `own_leads` | `evs` + `sub` | the caller's conversations in full |
| `event_leads` | `mevs` | every conversation of the event in full (owner, admin, event manager) |
| `team_view` | `tevs` | team view of every live conversation of the event |
| `team_notes` | `tevs` | shared entries (`visibility = team`) of team-visible conversations |
| `own_notes` | `evs` + `sub` | every entry of the caller's conversations, incl. discarded ones (also booth device keys) |
| `event_notes` | `mevs` | every entry of the managers' events |
| `consent_texts` | `tid` | the workspace's published texts |
| `team_help` | `tevs` | the event team's help requests (1.6) |

## 4. Uploads (`POST /api/sync/mutations`)

`entity: "lead"`: the per-field LWW paths of a lead (ADR-022), plus `rating`, `contactType` and `visitorLanguage`
(null = unset). `person_id`, `intention` and `owner_*` are server-owned (not writable).

**When the answer comes.** The server answers `POST /api/sync/mutations` only once the sync database `<db>_sync` has
the batch's rows. After the commit it reads the WAL insert position (`pg_current_wal_insert_lsn()`, which is past the
commit record also under asynchronous commit). It then waits until the feed slot (`<db>_sync_feed`) has confirmed
that position (`apps/api/src/sync/feed-wait.ts`), at most `SYNC_FEED_WAIT_MS` (default 3000 ms).

Why: when the upload returns, the PowerSync client asks for a write checkpoint. PowerSync takes it at the sync
database's current WAL position. A checkpoint taken before the feed applied the upload lacks the new rows, and the
phone would delete its own just-uploaded lead until the next checkpoint.

Without a feed slot (single-database setups, tests without a feed) there is no wait. After the cap the server answers
anyway and logs `sync feed did not confirm the upload in time`. The rows then reach the phone with a later checkpoint,
so a client must not treat a lead that is briefly missing after an upload as deleted (capture-core keeps a fresh
capture's text and files for `LEAD_GRACE_MS`). Typical cost is 0.1 to 0.3 s per upload. This is not a contract
change (no table, column, bucket, rule or payload changed).

**Consent payload** (`consent`, one LWW value; schema `Consent` in `@leadfair/domain`; the same JSON comes
back in `leads.consent`): `marketingEmail`, `capturedAt`, `noticeVersion`, optional `language`,
`partnerShare`, `signature`, and since 1.1:

| Field | Values | Server |
|---|---|---|
| `method` | `spoken` (staff recorded a spoken yes, D18/D22 (3)), `visitor_screen` (the visitor ticked on the visitor screen), `checkbox` (older apps; with a signature it is stored as `signature`) | `consent_record.method` and `consent_history.method`; absent = `checkbox` / `signature` |
| `textVersionId` | the `id` of the `consent_texts` row the phone showed (= `consent_notice.id`) | `consent_record.notice_id` / `text_version_id`; that row's version and language win over `noticeVersion` / `language`; unknown id = fallback to the (`noticeVersion`, `language`) lookup |

Since **1.2**:

| Field | Values | Server |
|---|---|---|
| `purposes.marketing_email`, `purposes.partner_sharing` (each optional) | `{ given: true \| false \| null, method: "spoken" \| "visitor_screen", version (≤ 64), language: "de" \| "en", textVersionId?, at (ISO), question? }`; `given: null` = the visitor screen was given back without an answer | When `purposes` is present, each purpose is recorded from **its own** entry (`textVersionId` → `consent_record.notice_id` for every purpose, its version, language, method, `given_at = at`), and **only when that entry changed** (`given` or `at` differ from the stored payload): a later signature, partner tick or language switch never re-asserts a withdrawn or declined marketing yes. A purpose without an entry is left as it is. `given: false` = withdrawal of a standing record, else a `consent_history` row `refused` (method, version, language, device time, recorder); `given: null` = `consent_history` `shown_no_answer` (no record, no withdrawal). Without `purposes` (older apps) the 1.1 rules apply unchanged |
| `purposes.<p>.question` | `{ version, language, textVersionId?, builtin }`: the spoken question staff read (published `marketing_question` text, or the app's built-in one with `builtin: true`) | `consent_record.question_version`, `question_id`, `question_builtin` |

The top-level fields stay the legacy view of the marketing answer (older readers, the CRM mapping). The console's
"E-mail consent" answer of a conversation is `lead_email_consent(tenant, lead)`: yes / no (refused, withdrawn,
declined, or an older app's plain no) / no_answer / not_asked.

`recorded_by` is never part of the payload: the server stores the authenticated uploader. A marketing
consent starts the double opt-in. The permission to send marketing mail is the database function
`lead_marketing_permission(tenant, lead)`, never the payload alone.

`entity: "note_entry"` (D21, ADR-028): `id` = client UUIDv7. Paths: `leadId`, `createdAt` (create only),
`body` (1..5000 chars, LWW), `deletedAt` (tombstone, final), `visibility` (`team` | `owner`, LWW).
Builders: `noteCreate`, `noteEdit`, `noteDelete`, `noteVisibility` in `@leadfair/sync-core`.

- The server clamps an entry's order key and time to at most 14 days back.
- A discarded conversation takes entries only from its capturer and the managers.
- The database refuses changes to author, time, order and origin, and any change to a deleted entry.
- Deadlocks and merge races come back as retryable `deferred`.
- Team members with `note.append` for the event, or the conversation's capturer, append. Only the author edits or
  deletes (`canEditNote`).
- A deleted entry drops later patches (`dropped: deleted`).
- An unknown conversation is refused for good (`unknown_lead`, kept on the phone).
- Entries of a conversation deferred or refused earlier in the same batch share that fate.
- Order on every replica: `noteOrder()` (creation HLC, then id).

`entity: "handover"` (1.6, D30, US-241): `id` = the conversation (lead) id, `mutation_id` = the hand-over's
client UUIDv7. Paths: `toUserId` (required), `note` (optional text, ≤ 5000), `noteId` (client UUIDv7 of the note
entry, required with a note). Builder: `handoverMutation` in `@leadfair/sync-core`. Device queue: the upload-only
table `handovers` (capture-core `handOver`).

- The hander must hold `lead.capture` in the event and be the capturer, the current owner or a manager
  (`canHandOver`).
- The receiver must be able to own the conversation (`ownerCandidate`: US-344 owner roles, event access, approved,
  access not ended). Otherwise the answer is `owner_not_allowed` with the reason (kept on the phone as an issue).
- Effect: owner (`owner_source = manual`), `handed_by_*`, `handed_at`, `handover_note_id`, the note as a team entry,
  audit `lead.handed_over`, CRM owner through the guarded owner push.
- Same queue rules as a lead edit: a conversation whose create was deferred or refused in the batch takes its
  hand-over with it. A replay answers the stored result.
- Console bulk hand-over (US-417): `POST /api/members/:id/handover`, same columns, one hand-over time.

`entity: "help_request"` / `"help_answer"` (1.6, US-247):

- A request has `id` = client UUIDv7 and the paths `eventId`, optional `leadId`, `topic` (≤ 200) and `targets`
  (≤ 50 user ids, event team only, absent = everyone on duty). It needs `team.read` in the event and expires 15 min
  after the server took it.
- "On my way" has `id` = the request and the path `onMyWay: true`. The first answer wins. Later answers and expired
  requests are refused as `closed`.
- Builders `helpRequestMutation`, `helpAnswerMutation`. Device: `askForHelp`, `answerHelp` (capture-core).
- Note entries take the path `mentions` (user ids, LWW). The server keeps event team members only.

## 5. Online routes (`apps/api/src/sync/routes.ts`)

| Route | Use |
|---|---|
| `POST /api/sync/person-lookup` `{event, keys: [<sha256>, …]}` (1..4 keys; no keys in URLs) | duplicate hint (US-208/209). Team members: every live conversation of the person at this event; capture-only logins: their own. Answer: `personId`, conversations (id, owner, time, intention, mine; since 1.3 `nameChecked` when the request carried `name`: the person behind the key has a name compatible with it, `_lc_names_compatible`), `tookMs`. The device gives up after 1.5 s (`LOOKUP_BUDGET_MS`). No e-mail in URLs: keys only. |
| `GET /api/sync/team?event=` | the team view + notes as RLS + policy allow (the contract tests' oracle; console use) |
| `GET /api/sync/consent-texts` | published texts |
| `GET /api/sync/capabilities` | the caller's role, actions and team events (the console refuses logins without `console.access`) |

## 6. Roles (US-416, `@leadfair/policy`)

Role `expert`; actions `team.read`, `note.append`, `console.access`, `consent_text.read`.
Booth staff and experts append notes and read the team view, they have no console. Reviewer and
viewer read the team view and the console, they do not append. Experts have no `lead.read` (their own
conversations come by sync), so the API's own-leads-only read paths test `role === "booth_staff"`.

## 7. Backfill

The person model and the note log were added to a schema that already held leads. Two backfill functions in the
baseline migration (`packages/db/migrations`) bring such data into the new model:

- `_lc_backfill_0700()` visits every live lead without a person, per tenant, in `(captured_at, id)` order, and links
  it through the same resolver as the trigger. A new person's id is derived from the first lead that needs it
  (`_lc_uuid_of('lc-person:' || tenant || ':' || lead)`, an RFC 9562 v8 UUID), so a re-run after a revert yields the
  same ids. Persons are marked `origin = 'backfill_0700'`. Owner defaults are filled by `_lc_backfill_0700_owner()`.
- `_lc_backfill_0701()` writes one legacy entry per lead with notes (deterministic id).
- **Idempotent**: only leads without a person and entries that do not exist are written.
- **Reversible**: `select _lc_backfill_0701_revert(); select _lc_backfill_0700_revert();` (as the
  owner) unlink the backfilled persons (the refresh trigger deletes them with their keys) and delete
  the legacy entries. `lead.notes` is never changed. The columns themselves stay.
- RLS stays forced: the functions take the tenant list from `tenant` and set `app.tenant_id` per tenant.
- Locks: the backfill takes one table lock on the person tables and no advisory lock per key (proved with 20,000
  distinct visitors). The live trigger path takes at most 64 advisory buckets per tenant and transaction.
- Revert caveat: the revert also unlinks live conversations that joined a backfilled person. Run the backfill again
  to re-link them.
- Proof: `tests/sync/backfill.int.test.ts`.

## 8. Erasure

`eraseLead()` sets `erased_at`. In the same transaction the triggers unlink the conversation from its person (the
person is recomputed from its remaining live conversations, or deleted with its keys), delete its note entries (and
their `conflict_log` rows) and remove it from every projection. The feed replicates the deletes to `<db>_sync`. PII
inventory and Art. 15 export sections: `apps/api/src/sync/privacy.ts` (merged into `privacy/pii.ts` and
`exportSubject`). Proof: `tests/sync/erasure-persons.int.test.ts`, `tests/privacy/erasure.int.test.ts`.

## 9. Running system

After migrating: `pnpm sync:setup` (or `setupSyncDb`) mirrors the feed's tables into `<db>_sync`,
adds new columns and tables to the `powersync` publication and refreshes the subscription. Until then
the subscription waits on the unknown columns. Nothing is lost.

## 10. Contract tests

| Test | Checks |
|---|---|
| `tests/sync/sync-role.int.test.ts` | publications, projections = rules = `DEVICE_TABLES` columns (+ hidden keys), sync database holds exactly the projections |
| `tests/sync/team-view.int.test.ts` | TST-073 extended: role x event x own/team matrix, team columns, forbidden columns, consent texts |
| `tests/sync/sync-rules.int.test.ts` | own and manager buckets ⊆ RLS + policy |
| `tests/sync/sync-contract.int.test.ts` | projections equal their mapping through every write path; rebuild repairs |
| `packages/sync-core/src/notes.test.ts` | note-log chaos, person keys, intention, device schema merge |
| `tests/sync/contract-v12.int.test.ts` | 1.2: per-purpose records, unchanged entries write nothing, the spoken question, refusal / shown-no-answer history, `marketing_question`, `privacy_url` kept current |
| `tests/powersync/conversation-contract.ps.test.ts` | a fresh PowerSync instance delivers the new tables (team view, notes, texts) |
