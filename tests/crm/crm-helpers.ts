// CRM test helpers: conversations with rating / type / intention, note entries, waiting for the push.
import { randomUUID } from "node:crypto";
import type { Harness } from "../helpers/harness.ts";
import { demoEvent } from "../helpers/harness.ts";

type Ws = Awaited<ReturnType<Harness["workspace"]>>;

// @relation(US-112, scope=range_start)
/** an event whose "followup" question is the intention question */
export async function intentionEvent(h: Harness, ws: Ws, slug = `intent-${randomUUID().slice(0, 6)}`) {
  const questionnaire = {
    ...demoEvent.questionnaire,
    questions: demoEvent.questionnaire.questions.map((q) => (q.id === "followup" ? { ...q, intention: true } : q)),
  };
  const r = await h.call("POST", "/api/events", {
    token: ws.ownerToken,
    body: { slug, name: "Intention Messe", questionnaire },
  });
  if (r.status !== 201) throw new Error(`event ${r.status} ${r.text}`);
  return r.json.id as string;
}
// @relation(US-112, scope=range_end)

/**
 * A conversation: uploaded as a draft, rated (and typed) like the phone does, note entries added, then
 * completed (which starts the CRM push).
 */
export async function conversation(
  h: Harness,
  ws: Ws,
  o: {
    eventId?: string;
    contact?: Record<string, string>;
    followup?: string;
    rating?: string;
    contactType?: string;
    notes?: string[];
    legacyNotes?: string;
    complete?: boolean;
  },
) {
  const base = h.lead(o.eventId ?? ws.eventId, {
    ...(o.contact ? { contact: o.contact } : {}),
    ...(o.legacyNotes ? { notes: o.legacyNotes } : {}),
  });
  const lead = { ...base, answers: { ...base.answers, followup: o.followup ?? "Offer" } };
  const { completedAt, ...draft } = lead;
  const d = await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: draft });
  if (d.status !== 200) throw new Error(`draft ${d.status} ${d.text}`);
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
    if (o.rating || o.contactType)
      await tx.q(
        "update lead set rating = coalesce($3, rating), contact_type = coalesce($4, contact_type) where tenant_id = $1 and id = $2",
        [ws.tenantId, lead.id, o.rating ?? null, o.contactType ?? null],
      );
  });
  for (const body of o.notes ?? []) await addNote(h, ws, lead.id, body);
  if (o.complete !== false) {
    const c = await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: { ...lead, completedAt } });
    if (c.status !== 200) throw new Error(`complete ${c.status} ${c.text}`);
  }
  return lead;
}

let seq = 0;
export async function addNote(h: Harness, ws: Ws, leadId: string, body: string, author = "Lisa Expert") {
  const id = randomUUID();
  const hlc = `${String(Date.now()).padStart(15, "0")}.${String(++seq).padStart(6, "0")}.test`;
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q(
      "insert into note_entry (tenant_id, id, lead_id, author_principal, author_label, body, created_at, hlc) values ($1, $2, $3, $4, $5, $6, now(), $7)",
      [ws.tenantId, id, leadId, `apikey:${ws.deviceKeyId}`, author, body, hlc],
    ),
  );
  return id;
}

// @relation(US-210a-AC5, scope=range_start)
/** the CRM worker may write the same entry (remote ids) at that moment; a deadlock is retried like the sync route does
 * (seen as "deadlock detected") */
async function retryDeadlock<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if ((e as { code?: string }).code !== "40P01" || i >= 4) throw e;
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
}
// @relation(US-210a-AC5, scope=range_end)
export const editNote = (h: Harness, ws: Ws, id: string, body: string) =>
  retryDeadlock(() =>
    h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q(
        "update note_entry set body = $3, version = version + 1, edited_at = now(), updated_at = now() where tenant_id = $1 and id = $2",
        [ws.tenantId, id, body],
      ),
    ),
  );
export const deleteNote = (h: Harness, ws: Ws, id: string) =>
  retryDeadlock(() =>
    h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q(
        "update note_entry set body = '', deleted_at = now(), version = version + 1, updated_at = now() where tenant_id = $1 and id = $2",
        [ws.tenantId, id],
      ),
    ),
  );

export async function syncOf(h: Harness, ws: Ws, leadId: string) {
  return (
    await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select s.status, s.reason, s.crm_id, s.incident_id, l.crm_status, l.crm_reason from lead_sync s join lead l on l.tenant_id = s.tenant_id and l.id = s.lead_id where s.tenant_id = $1 and s.lead_id = $2",
        [ws.tenantId, leadId],
      ),
    )
  ).rows[0];
}

export const allSynced = async (h: Harness, ws: Ws, ids: string[], ms = 30_000) => {
  try {
    await h.until(async () => {
      const r = (
        await h.db.read(ws.tenantId, (q) =>
          q.query(
            "select count(*)::int as n from lead_sync where tenant_id = $1 and lead_id = any($2) and status = 'synced'",
            [ws.tenantId, ids],
          ),
        )
      ).rows[0].n;
      return r === ids.length;
    }, ms);
  } catch (e) {
    const log = (
      await h.db.read(ws.tenantId, (q) =>
        q.query(
          "select a.lead_id, a.outcome, a.message, s.status from sync_attempt a left join lead_sync s on s.tenant_id = a.tenant_id and s.lead_id = a.lead_id where a.tenant_id = $1 and a.lead_id = any($2) order by a.id desc limit 12",
          [ws.tenantId, ids],
        ),
      )
    ).rows;
    throw new Error(`${(e as Error).message.split("\n")[0]}; sync log: ${JSON.stringify(log)}`);
  }
};

/** no push queued or running for this harness */
export const quiet = async (h: Harness) => {
  const q = () =>
    h.jobsPool.query(
      "select t.identifier, j.attempts, j.last_error, j.run_at, j.key from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier like $1",
      [`${h.namespace}.crm.%`],
    );
  try {
    await h.until(async () => (await q()).rowCount === 0, 30_000);
  } catch (e) {
    throw new Error(`jobs still queued: ${JSON.stringify((await q()).rows)}`);
  }
};

export async function enableDeals(h: Harness, ws: Ws, intentions?: string[]) {
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q(
      "update tenant set settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('fakeCrm', $2::jsonb) where id = $1",
      [ws.tenantId, JSON.stringify({ deals: true, ...(intentions ? { dealIntentions: intentions } : {}) })],
    ),
  );
}

export async function member(h: Harness, ws: Ws, email: string, role = "booth_staff", eventScopes?: string[]) {
  const r = await h.call("POST", "/api/members", {
    token: ws.ownerToken,
    body: { email, role, ...(eventScopes ? { eventScopes } : {}) },
  });
  if (r.status !== 201) throw new Error(`member ${r.status} ${r.text}`);
  return r.json.userId as string;
}
