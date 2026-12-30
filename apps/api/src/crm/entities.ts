// Local entity resolution (SPEC-11, ADR-011): each lead (visit report) is linked to one contact and
// optionally one organization of the tenant, across events. Same scorer as the CRM side.
//   auto   -> link to the existing contact, complement its fields
//   review -> new contact + an open review item (dedupe_local); a reviewer can merge the two
//   new    -> new contact
// Non-blocking: the CRM push does not wait for local review. Known remote links of the resolved
// contact/organization are passed to the push as hints (crm_entity_link).
import type { Db, Queryable, Tx } from "@leadfair/db";
import type { ContactFields, ErThresholds, Lead } from "@leadfair/domain";
import { CONTACT_FIELD_KEYS } from "@leadfair/domain";
import { band, blockingKeys, er, explain, scorePerson, type Band, type RemoteRef } from "@leadfair/connector-sdk";

export interface LocalResolution {
  contactId: string;
  organizationId: string | null;
  band: Band | "known";
  score: number | null;
  reviewItemId: string | null;
  hints: { person?: RemoteRef; organization?: RemoteRef };
}

const SYSTEM = (tenantId: string) => ({ tenantId, actor: { type: "system" as const, id: "entity-resolution" } });

// @relation(REQ-F-063, scope=range_start)
/** fill empty fields only (applies locally too) */
export function complementFields(
  cur: ContactFields,
  inc: ContactFields,
  overwrite: readonly string[] = [],
): ContactFields {
  const out: ContactFields = { ...cur };
  for (const k of CONTACT_FIELD_KEYS) {
    const v = inc[k]?.trim();
    if (!v) continue;
    if (overwrite.includes(k) || !out[k]?.trim()) out[k] = v;
  }
  return out;
}
// @relation(REQ-F-063, scope=range_end)

function orgKeys(c: ContactFields): string[] {
  const keys: string[] = [];
  const name = er.normCompany(c.company);
  if (name) keys.push(`org:name:${name}`);
  const d = er.orgDomain(c);
  if (d) keys.push(`org:domain:${d}`);
  return keys;
}

async function lockKeys(tx: Tx, keys: string[]) {
  // serialise resolution of the same person across concurrent pushes (sorted: no deadlocks)
  for (const k of [...keys].sort())
    await tx.q("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${tx.ctx.tenantId}|${k}`]);
}

async function writeKeys(tx: Tx, entity: "contact" | "organization", id: string, keys: string[]) {
  await tx.q("delete from match_key where tenant_id = $1 and entity = $2 and entity_id = $3", [
    tx.ctx.tenantId,
    entity,
    id,
  ]);
  for (const k of keys)
    await tx.q(
      "insert into match_key (tenant_id, key, entity, entity_id) values ($1, $2, $3, $4) on conflict do nothing",
      [tx.ctx.tenantId, k, entity, id],
    );
}

async function resolveOrg(tx: Tx, c: ContactFields): Promise<string | null> {
  const keys = orgKeys(c);
  if (!keys.length || !c.company?.trim()) return null;
  await lockKeys(tx, keys);
  const hit = (
    await tx.q(
      "select o.id from match_key k join organization o on o.tenant_id = k.tenant_id and o.id = k.entity_id where k.tenant_id = $1 and k.entity = 'organization' and k.key = any($2) and o.merged_into is null and o.deleted_at is null limit 1",
      [tx.ctx.tenantId, keys],
    )
  ).rows[0];
  if (hit) return hit.id as string;
  const id = (
    await tx.q("insert into organization (tenant_id, name, domain, fields) values ($1, $2, $3, $4) returning id", [
      tx.ctx.tenantId,
      c.company.trim(),
      er.orgDomain(c) || null,
      { company: c.company, website: c.website, city: c.city, country: c.country },
    ])
  ).rows[0].id as string;
  await writeKeys(tx, "organization", id, keys);
  return id;
}

/** Follow merged_into to the surviving contact. */
async function surviving(tx: Tx, id: string): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const r = (await tx.q("select merged_into from contact where tenant_id = $1 and id = $2", [tx.ctx.tenantId, id]))
      .rows[0];
    if (!r?.merged_into) return id;
    id = r.merged_into;
  }
  return id;
}

/** `overwrite`: contact fields an admin corrected (error queue): their new value replaces the local one */
export async function resolveLocal(
  db: Db,
  tenantId: string,
  lead: Lead,
  integrationKey: string,
  t: ErThresholds,
  overwrite: readonly string[] = [],
): Promise<LocalResolution> {
  return db.command(SYSTEM(tenantId), async (tx) => {
    const c = lead.contact;
    let existing = (
      await tx.q(
        "select le.contact_id, le.organization_id, le.decided_by, le.score, le.person_id, l.person_id as current_person from lead_entity le join lead l on l.tenant_id = le.tenant_id and l.id = le.lead_id where le.tenant_id = $1 and le.lead_id = $2",
        [tenantId, lead.id],
      )
    ).rows[0];
    // the person of this conversation changed (a split of a wrong merge, or changed
    // keys): the conversation leaves the other person's local contact and is resolved again. Its earlier
    // activity / notes stay on the old CRM record (recorded in the audit log); new writes go to its own.
    // A person id may also change for the same visitor (re-resolution after a key change): only a
    // contact SHARED with a conversation of another person is a split
    const shared =
      existing && existing.current_person && existing.person_id !== existing.current_person
        ? (
            await tx.q(
              "select 1 from lead_entity le join lead o on o.tenant_id = le.tenant_id and o.id = le.lead_id where le.tenant_id = $1 and le.contact_id = $2 and le.lead_id <> $3 and o.deleted_at is null and o.person_id is distinct from $4 limit 1",
              [tenantId, existing.contact_id, lead.id, existing.current_person],
            )
          ).rowCount
        : 0;
    if (
      existing &&
      existing.person_id &&
      existing.current_person &&
      existing.person_id !== existing.current_person &&
      !shared
    ) {
      await tx.q("update lead_entity set person_id = $3 where tenant_id = $1 and lead_id = $2", [
        tenantId,
        lead.id,
        existing.current_person,
      ]);
    } else if (
      existing &&
      existing.person_id &&
      existing.current_person &&
      existing.person_id !== existing.current_person
    ) {
      await tx.q("delete from lead_entity where tenant_id = $1 and lead_id = $2", [tenantId, lead.id]);
      await tx.q("delete from crm_link where tenant_id = $1 and idem_key = any($2)", [
        tenantId,
        [`${lead.id}:person`, `${lead.id}:organization`, `${lead.id}:activity`],
      ]);
      await tx.audit("contact.split", "lead", lead.id, {
        fromContact: existing.contact_id,
        fromPerson: existing.person_id,
        toPerson: existing.current_person,
      });
      existing = undefined;
    } else if (existing && !existing.person_id && existing.current_person) {
      await tx.q("update lead_entity set person_id = $3 where tenant_id = $1 and lead_id = $2", [
        tenantId,
        lead.id,
        existing.current_person,
      ]);
    }
    let contactId: string;
    let organizationId: string | null;
    let b: LocalResolution["band"] = "known";
    let score: number | null = null;
    let reviewItemId: string | null = null;
    let sibling: string | null;
    if (existing) {
      // re-push (retry, edit): keep the resolution, complement the contact with edited values
      contactId = await surviving(tx, existing.contact_id);
      organizationId = existing.organization_id ?? (await resolveOrg(tx, c));
      const cur = (await tx.q("select fields from contact where tenant_id = $1 and id = $2", [tenantId, contactId]))
        .rows[0];
      const next = complementFields(cur?.fields ?? {}, c, overwrite);
      await tx.q(
        "update contact set fields = $3, organization_id = coalesce(organization_id, $4), updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
        [tenantId, contactId, next, organizationId],
      );
      await writeKeys(tx, "contact", contactId, blockingKeys(next));
    } else if ((sibling = await personSibling(tx, lead.id))) {
      // one CRM contact per person. Another conversation of the same person (person key,
      // exact keys: e-mail, badge id) already has its contact: this conversation joins it, complement only
      contactId = await surviving(tx, sibling);
      const cur = (
        await tx.q("select fields, organization_id from contact where tenant_id = $1 and id = $2", [
          tenantId,
          contactId,
        ])
      ).rows[0];
      organizationId = cur?.organization_id ?? (await resolveOrg(tx, c));
      const next = complementFields(cur?.fields ?? {}, c);
      await tx.q(
        "update contact set fields = $3, organization_id = coalesce(organization_id, $4), updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
        [tenantId, contactId, next, organizationId],
      );
      await writeKeys(tx, "contact", contactId, blockingKeys(next));
      await tx.q(
        "insert into match_decision (tenant_id, lead_id, source, role, candidate, decided_by, decision, reason, actor) values ($1, $2, 'local', 'person', $3, 'auto', 'link', 'same person (person key)', 'system:entity-resolution')",
        [tenantId, lead.id, { contactId }],
      );
      await tx.q(
        "insert into lead_entity (tenant_id, lead_id, contact_id, organization_id, decided_by, score, person_id) values ($1, $2, $3, $4, 'auto', null, (select person_id from lead where tenant_id = $1 and id = $2))",
        [tenantId, lead.id, contactId, organizationId],
      );
      await tx.audit("contact.resolved", "contact", contactId, {
        leadId: lead.id,
        organizationId,
        band: "person",
        score: null,
        reviewItemId: null,
      });
    } else {
      organizationId = await resolveOrg(tx, c);
      const keys = blockingKeys(c);
      await lockKeys(tx, keys);
      const rejected = new Set(
        (
          await tx.q(
            "select candidate->>'contactId' as id from match_decision where tenant_id = $1 and lead_id = $2 and source = 'local' and decision = 'reject'",
            [tenantId, lead.id],
          )
        ).rows.map((r) => r.id as string),
      );
      const cands = keys.length
        ? (
            await tx.q(
              "select distinct c.id, c.fields from match_key k join contact c on c.tenant_id = k.tenant_id and c.id = k.entity_id where k.tenant_id = $1 and k.entity = 'contact' and k.key = any($2) and c.merged_into is null and c.deleted_at is null limit 50",
              [tenantId, keys],
            )
          ).rows
        : [];
      const scored = cands
        .filter((x) => !rejected.has(x.id))
        .map((x) => ({ id: x.id as string, fields: x.fields as ContactFields, s: scorePerson(c, x.fields) }))
        .sort((a, z) => z.s.score - a.s.score);
      const best = scored[0];
      b = best ? band(best.s, t) : "new";
      score = best?.s.score ?? null;
      if (best && b === "auto") {
        contactId = best.id;
        const next = complementFields(best.fields, c);
        await tx.q(
          "update contact set fields = $3, organization_id = coalesce(organization_id, $4), updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
          [tenantId, contactId, next, organizationId],
        );
        await writeKeys(tx, "contact", contactId, blockingKeys(next));
      } else {
        contactId = (
          await tx.q("insert into contact (tenant_id, fields, organization_id) values ($1, $2, $3) returning id", [
            tenantId,
            c,
            organizationId,
          ])
        ).rows[0].id;
        await writeKeys(tx, "contact", contactId, keys);
        if (best && b === "review") {
          const candidates = scored
            .filter((x) => band(x.s, t) !== "new")
            .slice(0, 3)
            .map((x) => ({
              contactId: x.id,
              score: x.s.score,
              contributions: x.s.contributions,
              explanation: explain(x.s),
              fields: pickShown(x.fields),
            }));
          reviewItemId = (
            await tx.q(
              `insert into review_item (tenant_id, type, status, subject_id, event_id, proposal, confidence, created_by)
             values ($1, 'dedupe_local', 'open', $2, $3, $4, $5, $6)
             on conflict (tenant_id, type, subject_id) where status = 'open' do update set proposal = excluded.proposal, confidence = excluded.confidence, updated_at = now()
             returning id`,
              [
                tenantId,
                lead.id,
                lead.eventId,
                { contactId, incoming: pickShown(c), candidates },
                best.s.score,
                tx.ctx.actor,
              ],
            )
          ).rows[0].id;
          await tx.audit("review.opened", "review_item", reviewItemId!, {
            type: "dedupe_local",
            leadId: lead.id,
            candidates: candidates.map((x) => ({ contactId: x.contactId, score: x.score })),
          });
        }
      }
      await tx.q(
        "insert into match_decision (tenant_id, lead_id, source, role, candidate, score, band, contributions, decided_by, decision, actor) values ($1, $2, 'local', 'person', $3, $4, $5, $6, 'auto', $7, 'system:entity-resolution')",
        [
          tenantId,
          lead.id,
          best ? { contactId: best.id } : null,
          score,
          best ? b : "new",
          best ? JSON.stringify(best.s.contributions) : null, // jsonb: pg would send a JS array as a PG array
          b === "auto" ? "link" : "create",
        ],
      );
      await tx.q(
        "insert into lead_entity (tenant_id, lead_id, contact_id, organization_id, decided_by, score, person_id) values ($1, $2, $3, $4, $5, $6, (select person_id from lead where tenant_id = $1 and id = $2))",
        [tenantId, lead.id, contactId, organizationId, b === "auto" ? "auto" : "new", score],
      );
      await tx.audit("contact.resolved", "contact", contactId, {
        leadId: lead.id,
        organizationId,
        band: b,
        score,
        reviewItemId,
      });
    }
    return {
      contactId,
      organizationId,
      band: b,
      score,
      reviewItemId,
      hints: await hintsOf(tx.client, tenantId, integrationKey, contactId, organizationId),
    };
  });
}

/** the local contact of another live conversation of this conversation's person (person_id), oldest first */
async function personSibling(tx: Tx, leadId: string): Promise<string | null> {
  const person = (await tx.q("select person_id from lead where tenant_id = $1 and id = $2", [tx.ctx.tenantId, leadId]))
    .rows[0]?.person_id as string | undefined;
  if (!person) return null;
  // two conversations of one person resolved at the same time: the second sees the first's contact
  await lockKeys(tx, [`person:${person}`]);
  const r = await tx.q(
    `select le.contact_id from lead me
       join lead other on other.tenant_id = me.tenant_id and other.person_id = me.person_id and other.id <> me.id and other.deleted_at is null
       join lead_entity le on le.tenant_id = other.tenant_id and le.lead_id = other.id and (le.person_id is null or le.person_id = me.person_id)
     where me.tenant_id = $1 and me.id = $2 and me.person_id is not null
     order by other.captured_at, other.id limit 1`,
    [tx.ctx.tenantId, leadId],
  );
  return (r.rows[0]?.contact_id as string | undefined) ?? null;
}

/** Known remote records of a local contact / organization in one CRM (crm_entity_link). */
export async function hintsOf(
  q: Queryable,
  tenantId: string,
  integrationKey: string,
  contactId: string,
  organizationId: string | null,
): Promise<LocalResolution["hints"]> {
  const links = (
    await q.query(
      "select entity, remote_object, remote_id from crm_entity_link where tenant_id = $1 and integration_key = $2 and ((entity = 'contact' and entity_id = $3) or (entity = 'organization' and entity_id = $4))",
      [tenantId, integrationKey, contactId, organizationId],
    )
  ).rows;
  const hints: LocalResolution["hints"] = {};
  for (const l of links)
    hints[l.entity === "contact" ? "person" : "organization"] = { object: l.remote_object, id: l.remote_id };
  return hints;
}

const SHOWN: (keyof ContactFields)[] = [
  "firstName",
  "lastName",
  "email",
  "company",
  "jobTitle",
  "phone",
  "mobile",
  "city",
];
function pickShown(c: ContactFields) {
  return Object.fromEntries(SHOWN.filter((k) => c[k]).map((k) => [k, c[k]]));
}

/** SPEC-11 merge(a, b, field_choices): fold contact `from` into `into` (local only, audited). */
export async function mergeContacts(tx: Tx, from: string, into: string, fieldChoices: readonly string[]) {
  const t = tx.ctx.tenantId;
  if (from === into) return;
  const rows = (
    await tx.q(
      "select id, fields, organization_id, merged_into from contact where tenant_id = $1 and id = any($2) for update",
      [t, [from, into]],
    )
  ).rows;
  const a = rows.find((r) => r.id === from);
  const b = rows.find((r) => r.id === into);
  if (!a || !b || a.merged_into || b.merged_into) throw new Error("contact already merged or missing");
  const fields = complementFields(b.fields, a.fields, fieldChoices);
  await tx.q(
    "update contact set fields = $3, organization_id = coalesce(organization_id, $4), updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
    [t, into, fields, a.organization_id],
  );
  await tx.q(
    "update contact set merged_into = $3, deleted_at = now(), updated_at = now() where tenant_id = $1 and id = $2",
    [t, from, into],
  );
  await tx.q(
    "update lead_entity set contact_id = $3, decided_by = 'human', updated_at = now() where tenant_id = $1 and contact_id = $2",
    [t, from, into],
  );
  await tx.q("delete from match_key where tenant_id = $1 and entity = 'contact' and entity_id = $2", [t, from]);
  await writeKeys(tx, "contact", into, blockingKeys(fields));
  // keep the surviving contact's remote links; adopt the merged one's where the survivor has none
  await tx.q(
    `insert into crm_entity_link (tenant_id, integration_key, entity, entity_id, remote_object, remote_id, last_synced_at)
     select tenant_id, integration_key, entity, $3, remote_object, remote_id, last_synced_at from crm_entity_link where tenant_id = $1 and entity = 'contact' and entity_id = $2
     on conflict do nothing`,
    [t, from, into],
  );
  await tx.q("delete from crm_entity_link where tenant_id = $1 and entity = 'contact' and entity_id = $2", [t, from]);
  await tx.audit("contact.merged", "contact", into, { from, into, fieldChoices });
}

export async function linkEntities(
  tx: Tx,
  integrationKey: string,
  contactId: string,
  organizationId: string | null,
  person: RemoteRef,
  organization?: RemoteRef,
) {
  const up = (entity: string, id: string, r: RemoteRef) =>
    tx.q(
      `insert into crm_entity_link (tenant_id, integration_key, entity, entity_id, remote_object, remote_id, last_synced_at) values ($1, $2, $3, $4, $5, $6, now())
       on conflict (tenant_id, integration_key, entity, entity_id) do update set remote_object = excluded.remote_object, remote_id = excluded.remote_id, last_synced_at = now()`,
      [tx.ctx.tenantId, integrationKey, entity, id, r.object, r.id],
    );
  await up("contact", contactId, person);
  if (organizationId && organization) await up("organization", organizationId, organization);
}

/**
 * One CRM push per local organization and person at a time: colleagues of a company that is new to the
 * CRM, scanned seconds apart, would otherwise both create it (the CRM search index lags). The loser
 * reschedules and then finds the link written by the winner (crm_entity_link hint).
 */
export async function claimEntities(
  db: Db,
  tenantId: string,
  r: Pick<LocalResolution, "contactId" | "organizationId">,
  owner: string,
  ms = 60_000,
): Promise<boolean> {
  const sentinel = new Error("lease taken");
  try {
    await db.command(SYSTEM(tenantId), async (tx) => {
      const claim = (table: "organization" | "contact", id: string) =>
        tx.q(
          `update ${table} set lease_until = now() + ($4 || ' milliseconds')::interval, lease_owner = $3 where tenant_id = $1 and id = $2 and (lease_until is null or lease_until < now() or lease_owner = $3)`,
          [tenantId, id, owner, String(ms)],
        );
      if (r.organizationId && !(await claim("organization", r.organizationId)).rowCount) throw sentinel;
      if (!(await claim("contact", r.contactId)).rowCount) throw sentinel;
    });
    return true;
  } catch (e) {
    if (e === sentinel) return false;
    throw e;
  }
}

export async function releaseEntities(
  db: Db,
  tenantId: string,
  r: Pick<LocalResolution, "contactId" | "organizationId">,
  owner: string,
) {
  await db.command(SYSTEM(tenantId), async (tx) => {
    if (r.organizationId)
      await tx.q(
        "update organization set lease_until = null, lease_owner = null where tenant_id = $1 and id = $2 and lease_owner = $3",
        [tenantId, r.organizationId, owner],
      );
    await tx.q(
      "update contact set lease_until = null, lease_owner = null where tenant_id = $1 and id = $2 and lease_owner = $3",
      [tenantId, r.contactId, owner],
    );
  });
}
