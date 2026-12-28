// Planning: map the lead, check required fields, search and score candidates per object (SPEC-11),
// and decide link, create or review before any write.
import { ObjectMapping, type ErThresholds } from "@leadfair/domain";
import { ConnectorError, MappingError } from "../errors.ts";
import { band, DEFAULT_THRESHOLDS, orgDomain, scoreOrg, scorePerson } from "../er.ts";
import { keysOf, mapLead, matchFieldsOf, type CanonicalLead, type MappedObject } from "../mapping.ts";
import type { RemotePayload, RemoteRecord, RemoteRef, RemoteValue, SearchSpec } from "../types.ts";
import type { Role, Candidate, SyncRequest, SyncContext, SyncOutcome, Plan, LeadPlan } from "./model.ts";

export const stepKeys = (key: string) => ({
  person: `${key}:person`,
  organization: `${key}:organization`,
  activity: `${key}:activity`,
});
/** external id value of a role: the local entity id, or the lead key */
export const entityOf = (req: SyncRequest, role: Role) => req.entityKeys?.[role] ?? req.key;
export const entityStep = (req: SyncRequest, role: Role) =>
  req.entityKeys?.[role] ? `entity:${role}:${req.entityKeys[role]}` : undefined;

export async function beginStep(ctx: SyncContext, req: SyncRequest, role: Role, key: string) {
  await ctx.journal.begin(key);
  const e = entityStep(req, role);
  if (e) await ctx.journal.begin(e);
}
export async function commitStep(
  ctx: SyncContext,
  req: SyncRequest,
  role: Role,
  key: string,
  v: { ref: RemoteRef; action: "created" | "updated"; patched?: string[] },
) {
  await ctx.journal.commit(key, v);
  const e = entityStep(req, role);
  if (e) {
    try {
      await ctx.journal.commit(e, { ref: v.ref, action: v.action });
    } catch (err) {
      // the entity step records "this entity exists in the CRM"; another report may have recorded it first
      if (!(
        err instanceof ConnectorError &&
        err.code === "STEP_LOST" &&
        (await ctx.journal.get(e))?.state === "committed"
      ))
        throw err;
    }
  }
}
export async function abortStep(ctx: SyncContext, req: SyncRequest, role: Role, key: string) {
  await ctx.journal.abort(key);
  const e = entityStep(req, role);
  if (e) await ctx.journal.abort(e);
}

export function incomingKeys(role: Role, l: CanonicalLead) {
  const c = l.contact;
  return role === "person"
    ? {
        email: c.email,
        firstName: c.firstName,
        lastName: c.lastName,
        company: c.company,
        phone: c.phone,
        mobile: c.mobile,
        website: c.website,
        city: c.city,
        domain: orgDomain(c) || undefined,
      }
    : { name: c.company, domain: orgDomain(c) || undefined, website: c.website, city: c.city };
}

export function specFor(ctx: SyncContext, om: ObjectMapping, mf = matchFieldsOf(om)): SearchSpec {
  const pf = ctx.connector.parentField(om.object);
  const fields = new Set<string>([
    ...om.fields.map((f) => f.target),
    ...Object.values(mf).filter((x): x is string => !!x),
  ]);
  if (pf) fields.add(pf);
  if (om.externalIdField) fields.add(om.externalIdField);
  return {
    fields: [...fields],
    matchFields: mf,
    ...(om.externalIdField ? { externalIdField: om.externalIdField } : {}),
  };
}

export function toCandidate(
  role: Role,
  rec: RemoteRecord,
  l: CanonicalLead,
  mf: ReturnType<typeof matchFieldsOf>,
  t: ErThresholds,
  source: Candidate["source"],
): Candidate {
  const theirs = keysOf(rec.fields, mf);
  const match =
    role === "person"
      ? scorePerson(incomingKeys("person", l), theirs)
      : scoreOrg(incomingKeys("organization", l), theirs);
  const shown: Record<string, RemoteValue> = {};
  for (const f of Object.values(mf)) if (f && rec.fields[f] !== undefined) shown[f] = rec.fields[f]!;
  return {
    ref: { object: rec.object, id: rec.id },
    fields: shown,
    match,
    band: band(match, t),
    source,
    record: rec.fields,
  };
}

export function decide(cands: Candidate[]): Plan {
  const sorted = [...cands].sort((a, b) => b.match.score - a.match.score);
  const auto = sorted.filter((c) => c.band === "auto");
  if (auto.length === 1) return { kind: "link", cand: auto[0]!, overwrite: new Set() };
  if (auto.length > 1) {
    // Several near-certain matches = duplicates inside the CRM. Link only if one is clearly ahead.
    if (auto[0]!.match.score - auto[1]!.match.score >= 0.02 && auto[0]!.match.weight - auto[1]!.match.weight >= 4)
      return { kind: "link", cand: auto[0]!, overwrite: new Set() };
    return {
      kind: "review",
      candidates: auto.slice(0, 5),
      reason: `${auto.length} records in the CRM match this lead`,
    };
  }
  const review = sorted.filter((c) => c.band === "review");
  if (review.length)
    return {
      kind: "review",
      candidates: review.slice(0, 5),
      reason: `possible duplicate in the CRM (score ${review[0]!.match.score.toFixed(2)})`,
    };
  return { kind: "create", allowDuplicate: false, begun: false };
}

export async function planStep(
  ctx: SyncContext,
  role: Role,
  req: SyncRequest,
  om: ObjectMapping,
  mapped: MappedObject,
  key: string,
  prefetched?: RemoteRecord[],
): Promise<Plan> {
  const j = await ctx.journal.get(key);
  if (j?.state === "committed" && j.ref)
    return {
      kind: "done",
      out: { ref: j.ref, action: j.action ?? "updated", patched: j.patched ?? [], replayed: true },
    };
  const t = ctx.thresholds ?? DEFAULT_THRESHOLDS;
  const c = ctx.connector;
  const mf = matchFieldsOf(om);
  const spec = specFor(ctx, om, mf);
  const es = entityStep(req, role);
  const je = es ? await ctx.journal.get(es) : undefined;
  // begun here or by another report of the same entity: an earlier create may have been applied
  const begun = j?.state === "begun" || je?.state === "begun";

  const decision = req.decisions?.[role];
  if (decision?.action === "create" && !begun)
    return { kind: "create", allowDuplicate: decision.allowDuplicate ?? true, begun: false };
  if (decision?.action === "link") {
    const rec = await c.get(
      decision.ref.object,
      decision.ref.id,
      decision.ref.object === om.object
        ? spec.fields
        : Object.values(om.alsoMatch.find((a) => a.object === decision.ref.object)?.matchFields ?? {}).filter(
            (x): x is string => !!x,
          ),
    );
    if (rec) {
      const cand = toCandidate(
        role,
        rec,
        req.lead,
        decision.ref.object === om.object
          ? mf
          : (om.alsoMatch.find((a) => a.object === decision.ref.object)?.matchFields ?? {}),
        t,
        "decision",
      );
      return { kind: "link", cand, overwrite: new Set(decision.overwrite ?? []) };
    }
    // the chosen record is gone (deleted or merged in the CRM): resolve again
  }
  const hint = req.hints?.[role] ?? (je?.state === "committed" ? je.ref : undefined);
  if (hint && hint.object === om.object && !decision) {
    const rec = await c.get(hint.object, hint.id, spec.fields);
    if (rec)
      return withOverwrite(
        {
          kind: "link",
          cand: { ...toCandidate(role, rec, req.lead, mf, t, "known_link"), band: "auto" },
          overwrite: new Set(),
        },
        req,
        role,
      );
  }

  const q =
    role === "person"
      ? {
          email: req.lead.contact.email,
          firstName: req.lead.contact.firstName,
          lastName: req.lead.contact.lastName,
          company: req.lead.contact.company,
        }
      : { name: req.lead.contact.company, domain: orgDomain(req.lead.contact) || undefined };
  // creates are plain inserts; a record that already carries our external id makes the
  // unique field reject the insert, and that record is then complemented, never overwritten. So the
  // external id needs a lookup only when an earlier attempt may have created the record (begun).
  const ext = om.externalIdField && begun ? { externalId: entityOf(req, role) } : {};
  const query = { ...q, ...ext, limit: 20 };
  const records =
    prefetched && prefetched.length && !om.externalIdField ? prefetched : await c.search(om.object, query, spec);
  const self = om.externalIdField
    ? records.find((r) => r.fields[om.externalIdField!] === entityOf(req, role))
    : undefined;
  if (self)
    return withOverwrite(
      {
        kind: "link",
        cand: { ...toCandidate(role, self, req.lead, mf, t, "external_id"), band: "auto" },
        overwrite: new Set(),
      },
      req,
      role,
    );
  // read-your-write: after a lost create, a record holding exactly the values we sent is ours
  if (begun) {
    const mine = records.filter((r) => sameValues(mapped.fields, r.fields));
    if (mine.length === 1)
      return withOverwrite(
        {
          kind: "link",
          cand: { ...toCandidate(role, mine[0]!, req.lead, mf, t, "own_write"), band: "auto" },
          overwrite: new Set(),
        },
        req,
        role,
      );
  }
  const cands = records.map((r) => toCandidate(role, r, req.lead, mf, t, "search"));
  for (const also of om.alsoMatch ?? []) {
    const more = await c.search(
      also.object,
      { ...q, limit: 10 },
      { fields: Object.values(also.matchFields).filter((x): x is string => !!x), matchFields: also.matchFields },
    );
    cands.push(...more.map((r) => toCandidate(role, r, req.lead, also.matchFields, t, "search")));
  }
  const p = withOverwrite(decide(cands), req, role);
  if (p.kind === "create" && begun) {
    // an earlier attempt may have created the record and the lookup may not show it yet
    if (!om.externalIdField && !usableKeys(role, q, mf)) {
      return {
        kind: "review",
        candidates: [],
        reason:
          "an earlier attempt may have created this record and it cannot be looked up again (no e-mail, external id or name keys): please check the CRM",
      };
    }
    const lag = c.searchLagMs?.(om.object, query, spec) ?? 0;
    const since = Math.max(j?.begunAt ?? 0, je?.begunAt ?? 0);
    const now = (ctx.now?.() ?? new Date()).getTime();
    if (lag > 0 && since > 0 && since + lag > now) {
      const wait = since + lag - now;
      throw new ConnectorError(
        `waiting ${wait} ms for the CRM search index before deciding whether an earlier attempt created the record`,
        true,
        undefined,
        { code: "SEARCH_LAG", deferMs: wait },
      );
    }
  }
  if (p.kind === "create") return { ...p, begun };
  if (p.kind === "review" && begun) {
    // A lost earlier attempt may have created one of these. Prefer linking an exact anchor match.
    const anchored = cands
      .filter((x) => x.match.anchor && x.match.score >= t.review)
      .sort((a, b) => b.match.score - a.match.score);
    if (anchored.length === 1)
      return withOverwrite({ kind: "link", cand: anchored[0]!, overwrite: new Set() }, req, role);
  }
  return p;
}

export function sameValues(sent: RemotePayload, rec: Record<string, RemoteValue>) {
  const keys = Object.keys(sent).filter((k) => k in rec);
  return (
    keys.length >= 2 &&
    keys.every(
      (k) =>
        String(sent[k] ?? "")
          .trim()
          .toLowerCase() ===
        String(rec[k] ?? "")
          .trim()
          .toLowerCase(),
    )
  );
}

export function withOverwrite(p: Plan, req: SyncRequest, role: Role): Plan {
  // corrections are guarded in link() (guardedTargets); only force targets join the plain overwrite set
  const force = req.force?.[role];
  if (p.kind === "link" && force?.length) return { ...p, overwrite: new Set([...p.overwrite, ...force]) };
  return p;
}

/** does the lookup have anything to find a lost create by? */
export function usableKeys(
  role: Role,
  q: { email?: string; lastName?: string; firstName?: string; company?: string; name?: string; domain?: string },
  mf: ReturnType<typeof matchFieldsOf>,
) {
  if (role === "organization") return Boolean((q.name && mf.name) || (q.domain && mf.domain));
  return Boolean(
    (q.email && mf.email) ||
    (q.lastName && mf.lastName && ((q.company && mf.company) || (q.firstName && mf.firstName))) ||
    (q.firstName && mf.firstName && q.company && mf.company),
  );
}

/** the organization a linked person record already belongs to (Salesforce AccountId, HubSpot association) */
export async function existingParent(
  ctx: SyncContext,
  cand: Candidate,
  omPerson: ObjectMapping,
  omOrg: ObjectMapping,
): Promise<RemoteRef | undefined> {
  if (cand.ref.object !== omPerson.object) return undefined;
  const pf = ctx.connector.parentField(omPerson.object);
  if (pf) {
    const v = cand.record?.[pf] ?? (await ctx.connector.get(cand.ref.object, cand.ref.id, [pf]))?.fields[pf];
    return v ? { object: omOrg.object, id: String(v) } : undefined;
  }
  return (await ctx.connector.parentOf?.(cand.ref, omOrg.object)) ?? undefined;
}

export function hasOrgData(m?: MappedObject) {
  return Boolean(m && Object.keys(m.fields).length > 0);
}

export async function planLead(
  ctx: SyncContext,
  req: SyncRequest,
  prefetchedPerson?: RemoteRecord[],
): Promise<LeadPlan | { review: SyncOutcome }> {
  const mapped = mapLead(ctx.mapping, req.lead, ctx.schema);
  for (const [target, v] of Object.entries(req.fieldOverrides ?? {})) {
    for (const m of [mapped.person, mapped.organization]) {
      if (
        !m ||
        !(
          target in m.fields ||
          ctx.mapping.objects.find((o) => o.role === m.role)?.fields.some((f) => f.target === target)
        )
      )
        continue;
      m.fields[target] = v;
      m.missingRequired = m.missingRequired.filter((x) => x.target !== target);
    }
  }
  const omPerson = ctx.mapping.objects.find((o) => o.role === "person")!;
  const omOrg = ctx.mapping.objects.find((o) => o.role === "organization");
  const keys = stepKeys(req.key);
  // An organization without its required fields (e.g. no company name) is skipped, not an error:
  // the person is written without an account/company link.
  if (mapped.organization?.missingRequired.length) mapped.organization = { ...mapped.organization, fields: {} };
  for (const m of [mapped.person]) {
    if (m.missingRequired.length) {
      throw new MappingError(
        `required CRM field(s) empty: ${m.missingRequired.map((x) => `${m.object}.${x.target} (from ${x.source})`).join(", ")}`,
        m.missingRequired.map((x) => ({
          code: "REQUIRED_EMPTY",
          message: `${x.target} is required`,
          fields: [x.target],
        })),
      );
    }
  }
  // the person first. A person found in the CRM who already belongs to an organization keeps
  // it: that organization is used instead of searching (no orphan duplicate account or company).
  const person = await planStep(ctx, "person", req, omPerson, mapped.person, keys.person, prefetchedPerson);
  if (person.kind === "review")
    return {
      review: {
        status: "review",
        role: "person",
        object: omPerson.object,
        candidates: person.candidates,
        reason: person.reason,
      },
    };
  let organization: Plan = { kind: "skip" };
  if (omOrg && hasOrgData(mapped.organization)) {
    const parent = person.kind === "link" ? await existingParent(ctx, person.cand, omPerson, omOrg) : undefined;
    const oj = await ctx.journal.get(keys.organization);
    if (parent && oj?.state !== "committed") {
      const rec = await ctx.connector.get(parent.object, parent.id, specFor(ctx, omOrg).fields);
      if (rec)
        organization = withOverwrite(
          {
            kind: "link",
            cand: {
              ...toCandidate(
                "organization",
                rec,
                req.lead,
                matchFieldsOf(omOrg),
                ctx.thresholds ?? DEFAULT_THRESHOLDS,
                "known_link",
              ),
              band: "auto",
            },
            overwrite: new Set(),
          },
          req,
          "organization",
        );
    }
    if (organization.kind === "skip")
      organization = await planStep(ctx, "organization", req, omOrg, mapped.organization!, keys.organization);
  }
  if (organization.kind === "review")
    return {
      review: {
        status: "review",
        role: "organization",
        object: omOrg!.object,
        candidates: organization.candidates,
        reason: organization.reason,
      },
    };
  const aj = await ctx.journal.get(keys.activity);
  return {
    req,
    keys,
    mapped,
    om: { person: omPerson, ...(omOrg ? { organization: omOrg } : {}) },
    person,
    organization,
    activity: { state: aj?.state ?? "none", entry: aj },
  };
}
