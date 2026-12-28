// Batches (backfill, retry-all): the same journal rules per lead, with batched CRM calls.
import { normCompany, normEmailCanonical, orgDomain, type MatchScore } from "../er.ts";
import type { BatchResult, RemoteRecord, RemoteRef } from "../types.ts";
import { definitelyNotWritten } from "./journal.ts";
import type { Role, SyncRequest, SyncContext, StepOutcome, SyncOutcome, LeadPlan } from "./model.ts";
import { entityOf, beginStep, commitStep, abortStep, specFor, planLead } from "./plan.ts";
import { createOpts, createFields, runStep, runActivity, finish, syncLead } from "./execute.ts";

export type ManyResult = { key: string; outcome: SyncOutcome } | { key: string; error: unknown };

/**
 * Push many leads with batched CRM calls where the connector supports them (HubSpot batch API,
 * Salesforce sObject Collections): one email lookup per chunk, one create call per object type.
 * The same journal rules hold per lead, so a crashed batch is safe to repeat.
 */
export async function syncMany(ctx: SyncContext, reqs: readonly SyncRequest[]): Promise<ManyResult[]> {
  const b = ctx.connector.batch;
  if (!b || reqs.length < 2) {
    const out: ManyResult[] = [];
    for (const r of reqs)
      out.push(
        await syncLead(ctx, r).then(
          (outcome) => ({ key: r.key, outcome }),
          (error) => ({ key: r.key, error }),
        ),
      );
    return out;
  }
  const results: ManyResult[] = [];
  for (let i = 0; i < reqs.length; i += b.maxBatch)
    results.push(...(await syncChunk(ctx, reqs.slice(i, i + b.maxBatch))));
  return results;
}

export async function syncChunk(ctx: SyncContext, reqs: readonly SyncRequest[]): Promise<ManyResult[]> {
  const b = ctx.connector.batch!;
  const omPerson = ctx.mapping.objects.find((o) => o.role === "person")!;
  const emails = [...new Set(reqs.map((r) => (r.lead.contact.email ?? "").trim().toLowerCase()).filter(Boolean))];
  const pre = emails.length
    ? await b.searchByEmail(omPerson.object, emails, specFor(ctx, omPerson))
    : new Map<string, RemoteRecord[]>();
  const done = new Map<string, ManyResult>();
  const plans: LeadPlan[] = [];
  for (const r of reqs) {
    try {
      const lp = await planLead(ctx, r, pre.get((r.lead.contact.email ?? "").trim().toLowerCase()));
      if ("review" in lp) done.set(r.key, { key: r.key, outcome: lp.review });
      else plans.push(lp);
    } catch (error) {
      done.set(r.key, { key: r.key, error });
    }
  }
  const shared = new SharedCreates();
  const orgRef = new Map<string, StepOutcome | undefined>();
  const personRef = new Map<string, StepOutcome>();
  const fail = (lp: LeadPlan, error: unknown) => done.set(lp.req.key, { key: lp.req.key, error });

  // organizations: batch the creates, run the rest one by one
  await batchCreates(
    ctx,
    plans.filter((p) => p.organization.kind === "create"),
    "organization",
    undefined,
    orgRef,
    fail,
    shared,
  );
  for (const lp of plans) {
    if (done.has(lp.req.key) || orgRef.has(lp.req.key)) continue;
    try {
      shared.toLink(lp, "organization");
      const r = await runStep(ctx, "organization", lp, lp.organization);
      if (r && "review" in r) done.set(lp.req.key, { key: lp.req.key, outcome: r.review });
      else {
        orgRef.set(lp.req.key, r);
        if (r?.action === "created") shared.add(lp, "organization", r.ref);
      }
    } catch (e) {
      fail(lp, e);
    }
  }
  const live = plans.filter((p) => !done.has(p.req.key));
  await batchCreates(
    ctx,
    live.filter((p) => p.person.kind === "create"),
    "person",
    (lp) => orgRef.get(lp.req.key)?.ref,
    personRef,
    fail,
    shared,
  );
  for (const lp of live) {
    if (done.has(lp.req.key)) continue;
    try {
      let person = personRef.get(lp.req.key);
      if (!person) {
        shared.toLink(lp, "person");
        const r = await runStep(ctx, "person", lp, lp.person, orgRef.get(lp.req.key)?.ref);
        if (!r) throw new Error("person step produced nothing");
        if ("review" in r) {
          done.set(lp.req.key, { key: lp.req.key, outcome: r.review });
          continue;
        }
        person = r;
        if (r.action === "created") shared.add(lp, "person", r.ref);
      }
      const org = orgRef.get(lp.req.key);
      const activity = await runActivity(ctx, lp, person.ref, org?.ref);
      done.set(lp.req.key, { key: lp.req.key, outcome: await finish(ctx, lp, person, org, activity) });
    } catch (e) {
      fail(lp, e);
    }
  }
  return reqs.map((r) => done.get(r.key) ?? { key: r.key, error: new Error("not processed") });
}

/** The same organization (or person) twice in one batch: the first lead creates it, the others link to it. */
export class SharedCreates {
  private refs = new Map<string, RemoteRef>();
  private static SAME: MatchScore = { score: 1, weight: 0, contributions: [], anchor: true };
  key(lp: LeadPlan, role: Role) {
    // the resolved local entity first; without one, the organization key / canonical e-mail
    const ent = lp.req.entityKeys?.[role];
    if (ent) return `${role}:entity:${ent}`;
    const c = lp.req.lead.contact;
    const k = role === "organization" ? orgDomain(c) || normCompany(c.company) : normEmailCanonical(c.email);
    return k ? `${role}:${k}` : undefined;
  }
  add(lp: LeadPlan, role: Role, ref: RemoteRef) {
    const k = this.key(lp, role);
    if (k && !this.refs.has(k)) this.refs.set(k, ref);
  }
  /** turn a pending create into a link to the record created earlier in this batch */
  toLink(lp: LeadPlan, role: Role) {
    const k = this.key(lp, role);
    const ref = k ? this.refs.get(k) : undefined;
    if (ref && lp[role].kind === "create")
      lp[role] = {
        kind: "link",
        cand: { ref, fields: {}, match: SharedCreates.SAME, band: "auto", source: "search" },
        overwrite: new Set(),
      };
  }
}

export async function batchCreates(
  ctx: SyncContext,
  items: LeadPlan[],
  role: Role,
  parentOf: ((lp: LeadPlan) => RemoteRef | undefined) | undefined,
  into: Map<string, StepOutcome | undefined>,
  fail: (lp: LeadPlan, e: unknown) => void,
  shared: SharedCreates,
) {
  // Only fresh creates are batched (one per shared key); a begun step re-resolves through runStep (search first).
  const seen = new Set<string>();
  const fresh = items.filter((lp) => {
    const p = lp[role];
    if (p.kind !== "create" || p.begun || p.allowDuplicate) return false;
    const k = shared.key(lp, role) ?? lp.req.key;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (fresh.length < 2) return;
  const om = fresh[0]!.om[role]!;
  for (const lp of fresh) await beginStep(ctx, lp.req, role, lp.keys[role]);
  let res: BatchResult[];
  try {
    res = await ctx.connector.batch!.createMany(
      om.object,
      fresh.map((lp) => {
        const parent = parentOf?.(lp);
        return {
          fields: createFields(ctx, om, lp.mapped[role]!, parent),
          opts: createOpts(om, entityOf(lp.req, role), false, parent),
        };
      }),
    );
  } catch (e) {
    for (const lp of fresh) fail(lp, e);
    return;
  }
  for (let i = 0; i < fresh.length; i++) {
    const lp = fresh[i]!;
    const r = res[i];
    if (r?.ok) {
      const out: StepOutcome = {
        ref: r.ref,
        action: "created",
        patched: Object.keys(lp.mapped[role]!.fields),
        replayed: false,
        values: lp.mapped[role]!.fields,
      };
      await commitStep(ctx, lp.req, role, lp.keys[role], out);
      into.set(lp.req.key, out);
      shared.add(lp, role, r.ref);
    } else if (r && (r.error.duplicates.length || r.error.code === "DUPLICATES_DETECTED")) {
      // leave it to the per-lead path, which scores the CRM's duplicate hints
      await abortStep(ctx, lp.req, role, lp.keys[role]);
      lp[role] = { kind: "create", allowDuplicate: false, begun: false };
    } else {
      if (r && definitelyNotWritten(r.error)) await abortStep(ctx, lp.req, role, lp.keys[role]);
      fail(lp, r?.error ?? new Error("missing batch result"));
    }
  }
}
