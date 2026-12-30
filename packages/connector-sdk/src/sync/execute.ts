// Execution: organization -> person (linked to it) -> activity, then note entries and deals.
// Every write is a journal step; a begun-but-uncommitted step is re-found, never repeated blindly.
import { createHash } from "node:crypto";
import { ObjectMapping } from "@leadfair/domain";
import { ConnectorError, type DuplicateHint } from "../errors.ts";
import { DEFAULT_THRESHOLDS, explain } from "../er.ts";
import { activityMarker, complementPatch, matchFieldsOf, renderSubject, type MappedObject } from "../mapping.ts";
import type {
  ActivityInput,
  ActivityTarget,
  GraphNode,
  RemotePayload,
  RemoteRef,
  RemoteValue,
  WriteOptions,
} from "../types.ts";
import { definitelyNotWritten } from "./journal.ts";
import {
  type Role,
  type Candidate,
  type SyncRequest,
  type NoteOutcome,
  type CrmConflict,
  writtenHash,
  sameValue,
  blank,
  type SyncContext,
  type StepOutcome,
  type ActivityOutcome,
  type SyncOutcome,
  type Plan,
  type LeadPlan,
} from "./model.ts";
import {
  entityOf,
  entityStep,
  beginStep,
  commitStep,
  abortStep,
  specFor,
  toCandidate,
  decide,
  planLead,
} from "./plan.ts";

export const matchInfo = (c: Candidate) => ({
  score: c.match.score,
  band: c.band,
  source: c.source,
  explanation: explain(c.match),
});

export function createOpts(om: ObjectMapping, key: string, allowDuplicate: boolean, parent?: RemoteRef): WriteOptions {
  return {
    ...(om.externalIdField ? { externalId: { field: om.externalIdField, value: key } } : {}),
    ...(parent ? { parent } : {}),
    ...(allowDuplicate ? { allowDuplicate } : {}),
  };
}

export function createFields(ctx: SyncContext, om: ObjectMapping, m: MappedObject, parent?: RemoteRef): RemotePayload {
  const pf = ctx.connector.parentField(om.object);
  return { ...m.fields, ...(pf && parent ? { [pf]: parent.id } : {}) };
}

export async function link(
  ctx: SyncContext,
  role: Role,
  req: SyncRequest,
  om: ObjectMapping,
  m: MappedObject,
  key: string,
  p: Extract<Plan, { kind: "link" }>,
  parent?: RemoteRef,
): Promise<StepOutcome | { review: SyncOutcome }> {
  const c = ctx.connector;
  const ref = p.cand.ref;
  let patch: RemotePayload = {};
  let conflicts: CrmConflict[] = [];
  if (ref.object === om.object) {
    const fields = specFor(ctx, om).fields;
    const force = new Set(req.force?.[role] ?? []);
    const guarded = (req.overwrite?.[role] ?? []).filter((t) => !force.has(t) && t in m.fields);
    // a guarded comparison never uses a (possibly lagging) search result: fresh read
    const known =
      !guarded.length && p.cand.record && fields.every((f) => f in p.cand.record!) ? p.cand.record : undefined;
    const existing = known ? { fields: known } : await c.get(ref.object, ref.id, fields);
    if (!existing)
      throw new ConnectorError(`${ref.object} ${ref.id} disappeared while syncing`, true, 404, { code: "NOT_FOUND" });
    const written = guarded.length && req.written ? await req.written(ref, guarded) : { byTarget: {}, createdBy: null };
    const g = guardOverwrite(role, ref, existing.fields, m, guarded, written, req.key, req.hash ?? writtenHash);
    conflicts = g.conflicts;
    patch = complementPatch(existing.fields, m, new Set([...p.overwrite, ...g.overwrite]));
    const pf = c.parentField(om.object);
    if (
      pf &&
      parent &&
      (existing.fields[pf] === null || existing.fields[pf] === undefined || existing.fields[pf] === "")
    )
      patch[pf] = parent.id;
    try {
      if (Object.keys(patch).length || (!pf && parent))
        await c.update(ref.object, ref.id, patch, parent && !pf ? { parent } : {});
    } catch (e) {
      // a CRM duplicate rule on update (e.g. a filled phone collides with another record): a human decides
      if (e instanceof ConnectorError && (e.duplicates.length || e.code === "DUPLICATES_DETECTED")) {
        return {
          review: {
            status: "review",
            role,
            object: om.object,
            candidates: [p.cand],
            reason: `CRM duplicate rule refused completing ${ref.object} ${ref.id}: ${e.code}`,
          },
        };
      }
      throw e;
    }
  }
  // A record found in another object (e.g. a Contact while in Lead mode) is linked, never written.
  const out: StepOutcome = {
    ref,
    action: "updated",
    patched: Object.keys(patch),
    replayed: false,
    match: matchInfo(p.cand),
    values: patch,
    ...(conflicts.length ? { conflicts } : {}),
  };
  await commitStep(ctx, req, role, key, { ref, action: "updated", patched: out.patched });
  return out;
}

// @relation(US-205b, scope=range_start)
/**
 * A corrected target is overwritten only when THIS conversation wrote the
 * current CRM value (same hash, same conversation), or created the record and no hash exists (a
 * legacy push). An empty CRM value is filled as usual; an equal value needs no write. Everything
 * else (a CRM user's edit, another conversation's value, a field we never wrote, no provenance at all)
 * is a conflict and stays.
 */
export function guardOverwrite(
  role: Role,
  ref: RemoteRef,
  existing: Record<string, RemoteValue>,
  m: Pick<MappedObject, "fields">,
  guarded: readonly string[],
  written: { byTarget: Record<string, { hash: string; lead: string | null }>; createdBy: string | null },
  me: string,
  hash: (v: RemoteValue | undefined) => string = writtenHash,
): { overwrite: Set<string>; conflicts: CrmConflict[] } {
  const out = new Set<string>();
  const conflicts: CrmConflict[] = [];
  for (const t of guarded) {
    const cur = existing[t];
    const ours = m.fields[t];
    if (ours === undefined || blank(cur) || sameValue(cur, ours)) continue;
    const w = written.byTarget[t];
    const mine = w ? w.lead === me && w.hash === hash(cur) : written.createdBy === me;
    if (mine) out.add(t);
    else conflicts.push({ role, ref, target: t, crmValue: cur ?? null, ours });
  }
  return { overwrite: out, conflicts };
}
// @relation(US-205b, scope=range_end)

/** CRM duplicate rule fired on create: score the records it named, link or ask a human. */
export async function onDuplicates(
  ctx: SyncContext,
  role: Role,
  req: SyncRequest,
  om: ObjectMapping,
  hints: DuplicateHint[],
): Promise<Plan> {
  const t = ctx.thresholds ?? DEFAULT_THRESHOLDS;
  const mf = matchFieldsOf(om);
  const cands: Candidate[] = [];
  for (const h of hints.slice(0, 5)) {
    const isMain = h.object === om.object;
    const amf = isMain ? mf : (om.alsoMatch.find((a) => a.object === h.object)?.matchFields ?? mf);
    const rec = await ctx.connector.get(
      h.object,
      h.id,
      isMain ? specFor(ctx, om).fields : Object.values(amf).filter((x): x is string => !!x),
    );
    // Unique external id conflict: the record is the one a lost earlier attempt created.
    if (rec && isMain && om.externalIdField && rec.fields[om.externalIdField] === entityOf(req, role)) {
      return {
        kind: "link",
        cand: { ...toCandidate(role, rec, req.lead, amf, t, "external_id"), band: "auto" },
        overwrite: new Set(),
      };
    }
    if (rec)
      cands.push({
        ...toCandidate(role, rec, req.lead, amf, t, "crm_duplicate_rule"),
        ...(h.confidence !== undefined ? { crmConfidence: h.confidence } : {}),
      });
  }
  const p = decide(cands);
  if (p.kind === "create") {
    // The CRM sees a duplicate that our scorer does not: a human decides (never silently bypass the rule).
    return {
      kind: "review",
      candidates: cands.sort((a, b) => b.match.score - a.match.score),
      reason: `CRM duplicate rule matched ${hints.length} record(s)${hints[0]?.rule ? ` (${hints[0].rule})` : ""}`,
    };
  }
  return p;
}

export async function createStep(
  ctx: SyncContext,
  role: Role,
  req: SyncRequest,
  om: ObjectMapping,
  m: MappedObject,
  key: string,
  p: Extract<Plan, { kind: "create" }>,
  parent?: RemoteRef,
): Promise<StepOutcome | { review: SyncOutcome }> {
  await beginStep(ctx, req, role, key);
  try {
    const ref = await ctx.connector.create(
      om.object,
      createFields(ctx, om, m, parent),
      createOpts(om, entityOf(req, role), p.allowDuplicate, parent),
    );
    await commitStep(ctx, req, role, key, { ref, action: "created", patched: Object.keys(m.fields) });
    return { ref, action: "created", patched: Object.keys(m.fields), replayed: false, values: m.fields };
  } catch (e) {
    if (e instanceof ConnectorError && e.duplicates.length && !p.allowDuplicate) {
      const next = await onDuplicates(ctx, role, req, om, e.duplicates);
      if (next.kind === "link") return link(ctx, role, req, om, m, key, next, parent);
      if (next.kind === "review")
        return {
          review: { status: "review", role, object: om.object, candidates: next.candidates, reason: next.reason },
        };
    }
    if (definitelyNotWritten(e)) await abortStep(ctx, req, role, key);
    throw e;
  }
}

export async function runStep(
  ctx: SyncContext,
  role: Role,
  lp: LeadPlan,
  plan: Plan,
  parent?: RemoteRef,
): Promise<StepOutcome | { review: SyncOutcome } | undefined> {
  const om = lp.om[role]!;
  const m = lp.mapped[role]!;
  if (plan.kind === "done") return plan.out;
  if (plan.kind === "skip") return undefined;
  if (plan.kind === "link") return link(ctx, role, lp.req, om, m, lp.keys[role], plan, parent);
  if (plan.kind === "create") return createStep(ctx, role, lp.req, om, m, lp.keys[role], plan, parent);
  return undefined;
}

export function activityInput(ctx: SyncContext, lp: LeadPlan): ActivityInput {
  const marker = activityMarker(lp.req.key);
  const l = lp.req.lead;
  // the subject is cut before the marker is appended, so the marker always survives
  const subject = `${renderSubject(ctx.mapping.activity.subject, l).slice(0, 255 - marker.length - 3)} [${marker}]`;
  const ext = ctx.mapping.activity.externalIdField;
  return {
    subject,
    body: `${l.activityBody}\n\nRef: ${marker}`,
    marker,
    at: (l.lead.completedAt ?? l.lead.capturedAt) || (ctx.now?.() ?? new Date()).toISOString(),
    ...(ext ? { externalId: { field: ext, value: lp.req.key } } : {}),
  };
}

export const l_body = (a: ActivityInput) => a.body.replace(/\n\nRef: lc-[0-9a-f]+$/, "");
/** the content of the conversation activity; a changed content is appended as an update note */
export const activityHash = (a: Pick<ActivityInput, "subject" | "body">) =>
  `h:${createHash("sha256").update(`${a.subject}\n${a.body}`).digest("hex").slice(0, 24)}`;

export async function runActivity(
  ctx: SyncContext,
  lp: LeadPlan,
  person: RemoteRef | undefined,
  organization?: RemoteRef,
): Promise<ActivityOutcome | undefined> {
  if (!ctx.mapping.activity.enabled) return undefined;
  const key = lp.keys.activity;
  const input = activityInput(ctx, lp);
  const h = activityHash(input);
  if (lp.activity.state === "committed" && lp.activity.entry?.ref) {
    const ref = lp.activity.entry.ref;
    const written = lp.activity.entry.patched?.find((x) => x.startsWith("h:"));
    // the activity is never rewritten (a CRM user may have edited it). A changed conversation
    // (rating, answers, owner, consent) is appended as one "conversation updated" note per new content.
    if (written && written !== h && ctx.connector.createNote) {
      const target: ActivityTarget = { ...(person ? { person } : {}), ...(organization ? { organization } : {}) };
      const ukey = `${key}:upd:${h}`;
      const marker = activityMarker(ukey);
      const note = {
        body: `Conversation updated (leadfair)\n\n${l_body(input)}`,
        author: "leadfair",
        at: (ctx.now?.() ?? new Date()).toISOString(),
        marker,
      };
      const j = await ctx.journal.get(ukey);
      if (j?.state !== "committed") {
        const found = j?.state === "begun" ? await ctx.connector.findNote?.(target, marker) : null;
        let uref = found ?? null;
        if (!uref) {
          await ctx.journal.begin(ukey);
          try {
            uref = await ctx.connector.createNote(target, note);
          } catch (e) {
            if (definitelyNotWritten(e)) await ctx.journal.abort(ukey);
            throw e;
          }
        }
        await ctx.journal.commit(ukey, { ref: uref, action: "created" });
      }
      await ctx.journal.commit(key, { ref, action: "updated", patched: [h] });
      return { ref, replayed: false, updated: true };
    }
    return { ref, replayed: true };
  }
  const target: ActivityTarget = { ...(person ? { person } : {}), ...(organization ? { organization } : {}) };
  if (lp.activity.state === "begun") {
    const found = await ctx.connector.findActivity(target, input.marker, ctx.mapping.activity.object, input.externalId);
    if (found) {
      await ctx.journal.commit(key, { ref: found, action: "created", patched: [h] });
      return { ref: found, replayed: true };
    }
  }
  await ctx.journal.begin(key);
  let ref: RemoteRef;
  try {
    ref = await ctx.connector.createActivity(target, input, ctx.mapping.activity.object);
  } catch (e) {
    // a unique activity key (Task.Leadfair_Id__c) names the activity an earlier attempt created
    const dup = e instanceof ConnectorError ? e.duplicates[0] : undefined;
    if (dup) {
      const found = { object: dup.object, id: dup.id };
      await ctx.journal.commit(key, { ref: found, action: "created", patched: [h] });
      return { ref: found, replayed: true };
    }
    if (definitelyNotWritten(e)) await ctx.journal.abort(key);
    throw e;
  }
  await ctx.journal.commit(key, { ref, action: "created", patched: [h] });
  return { ref, replayed: false };
}

// ---------------------------------------------------------------- note entries and deals
export const noteKey = (leadKey: string, id: string) => `${leadKey}:note:${id}`;
export const DELETED = "deleted";
/** the CRM note was deleted in the CRM (404 on update): never written again */
export const GONE = "gone";

// @relation(US-210a, scope=range_start)
/**
 * One CRM note per entry, with author and time. Journal step per entry; `patched`
 * holds the written version ("v:<n>") and "deleted". An edit rewrites the note, a delete removes it
 * (or rewrites it as "deleted by author" where the connector cannot delete). An entry deleted before
 * it ever reached the CRM is never written.
 */
export async function runNotes(
  ctx: SyncContext,
  req: SyncRequest,
  target: ActivityTarget,
): Promise<NoteOutcome[] | undefined> {
  const c = ctx.connector;
  if (!req.notes?.length) return undefined;
  if (!c.createNote) return req.notes.map((n) => ({ id: n.id, ref: null, action: "skipped" as const }));
  const out: NoteOutcome[] = [];
  for (const n of req.notes) {
    const key = noteKey(req.key, n.id);
    const j = await ctx.journal.get(key);
    const v = `v:${n.version}`;
    if (j?.state === "committed" && j.ref) {
      const done = j.patched ?? [];
      if (done.includes(DELETED) || done.includes(GONE)) out.push({ id: n.id, ref: j.ref, action: "unchanged" });
      else if (n.deleted) {
        if (c.deleteNote)
          await c.deleteNote(j.ref).catch((e) => {
            if (!(e instanceof ConnectorError && e.status === 404)) throw e;
          });
        else await c.updateNote?.(j.ref, { ...n.input, body: "(deleted by author)" });
        await ctx.journal.commit(key, { ref: j.ref, action: "updated", patched: [v, DELETED] });
        out.push({ id: n.id, ref: j.ref, action: "deleted" });
      } else if (!done.includes(v) && c.updateNote) {
        try {
          await c.updateNote(j.ref, n.input);
        } catch (e) {
          // a CRM user deleted our note: their deletion wins; the entry is not written again
          if (!(e instanceof ConnectorError && e.status === 404)) throw e;
          await ctx.journal.commit(key, { ref: j.ref, action: "updated", patched: [v, GONE] });
          out.push({ id: n.id, ref: j.ref, action: "removed_in_crm" });
          continue;
        }
        await ctx.journal.commit(key, { ref: j.ref, action: "updated", patched: [v] });
        out.push({ id: n.id, ref: j.ref, action: "updated" });
      } else out.push({ id: n.id, ref: j.ref, action: "unchanged" });
      continue;
    }
    if (j?.state === "begun") {
      // @relation(REQ-F-062, scope=range_start)
      // a lost create: find it by its marker before writing again
      const found = await c.findNote?.(target, n.input.marker);
      // @relation(REQ-F-062, scope=range_end)
      if (found) {
        await ctx.journal.commit(key, { ref: found, action: "created", patched: [`v:-1`] });
        // the next pass compares versions again
        const again = await runNotes(ctx, { ...req, notes: [n] }, target);
        out.push(...(again ?? []));
        continue;
      }
    }
    if (n.deleted) {
      if (j?.state === "begun") await ctx.journal.abort(key);
      out.push({ id: n.id, ref: null, action: "skipped" });
      continue;
    }
    await ctx.journal.begin(key);
    let ref: RemoteRef;
    try {
      ref = await c.createNote(target, n.input);
    } catch (e) {
      if (definitelyNotWritten(e)) await ctx.journal.abort(key);
      throw e;
    }
    await ctx.journal.commit(key, { ref, action: "created", patched: [v] });
    out.push({ id: n.id, ref, action: "created" });
  }
  return out;
}
// @relation(US-210a, scope=range_end)

/** one deal per person and intention; the journal step is shared by the person's conversations. */
export async function runDeal(ctx: SyncContext, req: SyncRequest, target: ActivityTarget) {
  const c = ctx.connector;
  const object = ctx.mapping.deal?.object;
  if (!req.deal || !object || !ctx.mapping.deal?.enabled || !c.createDeal) return undefined;
  const key = `deal:${req.deal.key}`;
  const j = await ctx.journal.get(key);
  if (j?.state === "committed" && j.ref) return { ref: j.ref, replayed: true };
  if (j?.state === "begun") {
    const found = await c.findDeal?.(target, req.deal.input.marker, object);
    if (found) {
      await ctx.journal.commit(key, { ref: found, action: "created" });
      return { ref: found, replayed: true };
    }
  }
  await ctx.journal.begin(key);
  let ref: RemoteRef;
  try {
    ref = await c.createDeal(target, req.deal.input, object);
  } catch (e) {
    if (definitelyNotWritten(e)) await ctx.journal.abort(key);
    throw e;
  }
  await ctx.journal.commit(key, { ref, action: "created" });
  return { ref, replayed: false };
}

/** activity -> notes -> deal, then the synced outcome */
export async function finish(
  ctx: SyncContext,
  lp: LeadPlan,
  person: StepOutcome,
  org: StepOutcome | undefined,
  activity: ActivityOutcome | undefined,
): Promise<SyncOutcome> {
  const target: ActivityTarget = { person: person.ref, ...(org ? { organization: org.ref } : {}) };
  // a conversation pushed before content hashes existed has its legacy notes text inside the activity (no
  // content hash): its legacy entry is not written a second time as a CRM note
  const b3Activity =
    lp.activity.state === "committed" && !(lp.activity.entry?.patched ?? []).some((x) => x.startsWith("h:"));
  const notes = await runNotes(
    ctx,
    b3Activity ? { ...lp.req, notes: (lp.req.notes ?? []).filter((n) => !n.legacy) } : lp.req,
    target,
  );
  // a deal the CRM refuses (missing scope, unknown pipeline) never fails the conversation
  let dealError: string | undefined;
  const deal = await runDeal(ctx, lp.req, target).catch((e: unknown) => {
    if (e instanceof ConnectorError && !e.retryable && !e.ambiguous) {
      dealError = `${e.code ?? e.status ?? "error"}: ${e.message}`.slice(0, 300);
      return undefined;
    }
    throw e;
  });
  const conflicts = [...(person.conflicts ?? []), ...(org?.conflicts ?? [])];
  const wrote =
    (notes ?? []).some((n) => n.action === "created" || n.action === "updated" || n.action === "deleted") ||
    (deal ? !deal.replayed : false);
  const replayed = person.replayed && (org?.replayed ?? true) && (activity?.replayed ?? true) && !wrote;
  return {
    status: "synced",
    person,
    ...(org ? { organization: org } : {}),
    ...(activity ? { activity } : {}),
    ...(notes ? { notes } : {}),
    ...(deal ? { deal } : {}),
    ...(dealError ? { dealError } : {}),
    ...(conflicts.length ? { conflicts } : {}),
    replayed,
  };
}

/** All-creates fast path: one Composite request (Salesforce) for organization + person + activity. */
export async function runGraph(ctx: SyncContext, lp: LeadPlan): Promise<SyncOutcome> {
  const c = ctx.connector;
  const nodes: GraphNode[] = [];
  const om = lp.om;
  const withOrg = lp.organization.kind === "create";
  if (withOrg) {
    await beginStep(ctx, lp.req, "organization", lp.keys.organization);
    nodes.push({
      ref: "organization",
      object: om.organization!.object,
      fields: lp.mapped.organization!.fields,
      opts: createOpts(om.organization!, entityOf(lp.req, "organization"), false),
    });
  }
  await beginStep(ctx, lp.req, "person", lp.keys.person);
  nodes.push({
    ref: "person",
    object: om.person.object,
    fields: lp.mapped.person.fields,
    opts: createOpts(om.person, entityOf(lp.req, "person"), false),
    ...(withOrg ? { parentRef: "organization" } : {}),
  });
  const act = ctx.mapping.activity.enabled ? activityInput(ctx, lp) : undefined;
  if (act) await ctx.journal.begin(lp.keys.activity);
  const begun = [...(withOrg ? [lp.keys.organization] : []), lp.keys.person, ...(act ? [lp.keys.activity] : [])];
  const refs = await c.createGraph!(
    nodes,
    act
      ? {
          object: ctx.mapping.activity.object,
          input: act,
          personRef: "person",
          ...(withOrg ? { organizationRef: "organization" } : {}),
        }
      : undefined,
  ).catch(async (e: unknown) => {
    // allOrNone: a rejected graph wrote nothing
    if (definitelyNotWritten(e)) {
      for (const k of begun) await ctx.journal.abort(k);
      for (const role of ["organization", "person"] as const) {
        const es = entityStep(lp.req, role);
        if (es) await ctx.journal.abort(es);
      }
    }
    throw e;
  });
  let organization: StepOutcome | undefined;
  if (withOrg) {
    organization = {
      ref: refs.organization!,
      action: "created",
      patched: Object.keys(lp.mapped.organization!.fields),
      replayed: false,
    };
    await commitStep(ctx, lp.req, "organization", lp.keys.organization, organization);
  }
  const person: StepOutcome = {
    ref: refs.person!,
    action: "created",
    patched: Object.keys(lp.mapped.person.fields),
    replayed: false,
  };
  await commitStep(ctx, lp.req, "person", lp.keys.person, person);
  if (act)
    await ctx.journal.commit(lp.keys.activity, {
      ref: refs.activity!,
      action: "created",
      patched: [activityHash(act)],
    });
  person.values = lp.mapped.person.fields;
  if (organization) organization.values = lp.mapped.organization!.fields;
  return finish(ctx, lp, person, organization, act ? { ref: refs.activity!, replayed: false } : undefined);
}

export async function executeLead(ctx: SyncContext, lp: LeadPlan): Promise<SyncOutcome> {
  const fresh =
    lp.person.kind === "create" &&
    !lp.person.begun &&
    !lp.person.allowDuplicate &&
    (lp.organization.kind === "skip" || (lp.organization.kind === "create" && !lp.organization.begun)) &&
    lp.activity.state === "none";
  if (ctx.connector.createGraph && fresh) {
    try {
      return await runGraph(ctx, lp);
    } catch (e) {
      // A duplicate rule inside the graph rolls the whole graph back (allOrNone): fall back to steps.
      if (!(e instanceof ConnectorError && e.duplicates.length)) throw e;
    }
  }
  const org = await runStep(ctx, "organization", lp, lp.organization);
  if (org && "review" in org) return org.review;
  const person = await runStep(ctx, "person", lp, lp.person, org?.ref);
  if (!person) throw new Error("person step produced nothing");
  if ("review" in person) return person.review;
  const activity = await runActivity(ctx, lp, person.ref, org?.ref);
  return finish(ctx, lp, person, org, activity);
}

/** Push one lead. Throws ConnectorError on CRM errors (retryable or not). */
export async function syncLead(ctx: SyncContext, req: SyncRequest): Promise<SyncOutcome> {
  const lp = await planLead(ctx, req);
  if ("review" in lp) return lp.review;
  return executeLead(ctx, lp);
}
