// @relation(US-241-AC4, US-246-AC3, US-247-AC3, US-249-AC5, US-210, scope=file)
// The emit hook of the sync write path: installed once by sync/apply.ts on the batch's stores,
// so every signal is written in the transaction (and savepoint) of the mutation that caused it:
//   hand-over  owner changed to B by someone else -> handover signal to B; source = conversation +
//                           hand-over time (`<leadId>.<ms>`), the key the phone's live-sync notification uses too
//   mention    a note entry newly mentions member M (event team only, _lc_team_mentions) -> one mention
//                           signal per (entry, M); an edit never notifies a mention twice (dedupe key)
//   help       a new help request -> help signal to the chosen colleagues or everyone on duty, expiring
//                           with the request (15 min); the push channel checks "answered" before sending
//   account (229)   a conversation captured or with a changed company / e-mail / website -> account.match job
// Flood guard: one open help request per requester and event is signalled (a second one while the first is
// open is stored but not signalled); per sync batch at most BATCH_SIGNAL_CAP signals; per person and kind at most
// ACTOR_SIGNAL_CAP signals a minute (hand-over ping-pong, mention storms). The push channel caps per recipient too.
// The colleague's name on a signal is their display name's first word, not the e-mail's local part.
import type { Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import type { Applied, BatchStore, Refusal } from "@leadfair/sync-core";
import type { Principal } from "../auth/principal.ts";
import { enqueueAccountMatch, firstName } from "../accounts/jobs.ts";
import { emitSignal } from "./dispatcher.ts";
import { emitTopLead } from "../teams/top-lead.ts";

/**
 * The top-lead emit (`emitTopLead(tx, jobs, leadId)` in
 * apps/api/src/teams/top-lead.ts) runs after every persisted lead mutation, in every process that applies sync batches
 * (API, tests). `registerTopLeadEmitter` swaps it (tests); `null` turns it off, `undefined` restores the default.
 */
export type TopLeadEmitter = (tx: Tx, jobs: JobRunner, leadId: string) => Promise<unknown>;
let topLead: TopLeadEmitter | null = emitTopLead;
export function registerTopLeadEmitter(fn: TopLeadEmitter | null | undefined) {
  topLead = fn === undefined ? emitTopLead : fn;
}

const isApplied = (r: Applied | Refusal): r is Applied => !("code" in r) || "mutation_id" in r;
export const BATCH_SIGNAL_CAP = 20;
export const ACTOR_SIGNAL_CAP = 10;
const ACCOUNT_FIELDS = new Set(["contact.company", "contact.email", "contact.website"]);

export function installSignalHooks(store: BatchStore, tx: Tx, jobs: JobRunner, p: Principal) {
  const t = tx.ctx.tenantId;
  const me = /^user:[0-9a-f-]{36}$/.test(p.ref) ? p.ref.slice(5) : null;
  let emitted = 0;
  /** may this batch / this person emit one more signal of this kind? */
  const allowed = async (kind: string, actor: string | null) => {
    if (emitted >= BATCH_SIGNAL_CAP) return false;
    if (actor) {
      const n = (
        await tx.q(
          "select count(*)::int as n from booth_signal where tenant_id = $1 and actor_user_id = $2 and kind = $3 and created_at > now() - interval '1 minute'",
          [t, actor, kind],
        )
      ).rows[0].n as number;
      if (n >= ACTOR_SIGNAL_CAP) return false;
    }
    emitted++;
    return true;
  };
  /** "Nadine Kraft" -> "Nadine" (display name), never "Booth" from booth@demo.test */
  const nameOf = async (userId: string | null, fallback: string | null) => {
    const dn = userId
      ? ((await tx.q("select display_name from app_user where id = $1", [userId])).rows[0]?.display_name as
          string | null | undefined)
      : null;
    return firstName(dn?.trim() || fallback);
  };

  // ---- conversations -> account match
  const persist = store.persist.bind(store);
  store.persist = async (m, out, existing) => {
    const r = await persist(m, out, existing);
    const lead = out.record.lead;
    const relevant = out.created
      ? Boolean(lead.contact?.company?.trim() || lead.contact?.email?.trim() || lead.contact?.website?.trim())
      : out.changed.some((x) => ACCOUNT_FIELDS.has(x));
    if (relevant && !lead.deletedAt && !r.attached_to) await enqueueAccountMatch(jobs, tx, m.id);
    if (topLead && !r.attached_to) await topLead(tx, jobs, m.id);
    return r;
  };

  // ---- hand-overs
  const ho = store.handovers;
  if (ho) {
    const apply = ho.apply.bind(ho);
    store.handovers = {
      async apply(m, h) {
        const before =
          (await tx.q("select owner_user_id from lead where tenant_id = $1 and id = $2", [t, m.id])).rows[0]
            ?.owner_user_id ?? null;
        const r = await apply(m, h);
        if (!isApplied(r) || before === h.toUserId) return r;
        const l = (
          await tx.q(
            "select event_id, owner_user_id, handed_at, handed_by_user_id, handed_by_label from lead where tenant_id = $1 and id = $2",
            [t, m.id],
          )
        ).rows[0];
        if (!l || l.owner_user_id !== h.toUserId || !l.handed_at || l.handed_by_user_id === h.toUserId) return r;
        if (!(await allowed("handover", l.handed_by_user_id ?? me))) return r;
        await emitSignal(tx, jobs, {
          kind: "handover",
          eventId: l.event_id,
          leadId: m.id,
          sourceId: `${m.id}.${new Date(l.handed_at).getTime()}`,
          recipients: [h.toUserId],
          actorUserId: l.handed_by_user_id ?? null,
          actorLabel: await nameOf(l.handed_by_user_id ?? null, l.handed_by_label),
        });
        return r;
      },
    };
  }

  // ---- mentions in note entries
  const notes = store.notes;
  if (notes) {
    const np = notes.persist.bind(notes);
    notes.persist = async (m, out, existing) => {
      const r = await np(m, out, existing);
      const row = (
        await tx.q(
          `select n.lead_id, n.mentions, n.author_user_id, n.author_label, n.deleted_at, l.event_id from note_entry n join lead l on l.tenant_id = n.tenant_id and l.id = n.lead_id
           where n.tenant_id = $1 and n.id = $2`,
          [t, m.id],
        )
      ).rows[0];
      if (!row || row.deleted_at) return r;
      const had = new Set(existing?.note.mentions ?? []);
      const fresh = ((row.mentions as string[] | null) ?? []).filter((u) => !had.has(u) && u !== row.author_user_id);
      for (const u of fresh) {
        if (!(await allowed("mention", row.author_user_id ?? me))) break;
        await emitSignal(tx, jobs, {
          kind: "mention",
          eventId: row.event_id,
          leadId: row.lead_id,
          sourceId: m.id,
          dedupeKey: `mention:${m.id}:${u}`,
          recipients: [u],
          actorUserId: row.author_user_id ?? null,
          actorLabel: await nameOf(row.author_user_id ?? null, row.author_label),
        });
      }
      return r;
    };
  }

  // ---- help requests
  const help = store.simple?.help_request;
  if (help && store.simple) {
    const ha = help.apply.bind(help);
    store.simple.help_request = {
      async apply(m) {
        const r = await ha(m);
        if (!isApplied(r)) return r;
        const h = (
          await tx.q(
            "select event_id, lead_id, targets, requester_user_id, requester_label, expires_at, answered_at from help_request where tenant_id = $1 and id = $2",
            [t, m.id],
          )
        ).rows[0];
        if (!h || h.answered_at) return r;
        const to: string[] = h.targets?.length
          ? h.targets
          : (
              await tx.q(
                `select m.user_id from membership m where m.tenant_id = $1 and m.role in ('booth_staff', 'expert', 'event_manager')
                   and (m.event_scopes is null or $2::uuid = any(m.event_scopes)) and m.pending_since is null and (m.access_until is null or m.access_until > now())
                 order by m.user_id limit 200`,
                [t, h.event_id],
              )
            ).rows.map((x) => x.user_id as string);
        const recipients = to.filter((u) => u !== (h.requester_user_id ?? me));
        if (!recipients.length) return r;
        // one open request per requester and event rings the team; further ones wait in the app
        const requester = h.requester_user_id ?? me;
        if (requester) {
          const open = await tx.q(
            `select 1 from help_request x join booth_signal b on b.tenant_id = x.tenant_id and b.kind = 'help' and b.source_id = x.id::text
             where x.tenant_id = $1 and x.event_id = $2 and x.requester_user_id = $3 and x.id <> $4 and x.answered_at is null and x.expires_at > now() limit 1`,
            [t, h.event_id, requester, m.id],
          );
          if (open.rowCount) return r;
        }
        if (!(await allowed("help", requester))) return r;
        await emitSignal(tx, jobs, {
          kind: "help",
          eventId: h.event_id,
          leadId: h.lead_id ?? null,
          sourceId: m.id,
          recipients,
          actorUserId: h.requester_user_id ?? null,
          actorLabel: await nameOf(h.requester_user_id ?? null, h.requester_label),
          expiresAt: new Date(h.expires_at).toISOString(),
        });
        return r;
      },
    };
  }
}
