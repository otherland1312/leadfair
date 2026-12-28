// A conversation without a person: the activity goes to the matching organization, or stays CSV-only.
import { ObjectMapping, type MappingDoc } from "@leadfair/domain";
import { mapLead } from "../mapping.ts";
import type { ActivityTarget } from "../types.ts";
import type {
  SyncRequest,
  NoteOutcome,
  SyncContext,
  StepOutcome,
  ActivityOutcome,
  SyncOutcome,
  LeadPlan,
} from "./model.ts";
import { stepKeys, commitStep, planStep } from "./plan.ts";
import { matchInfo, runActivity, runNotes } from "./execute.ts";

/**
 * The account-only push. A conversation without a person (no-scan: company + interest,
 * no name, e-mail or phone) becomes an activity on the MATCHING organization, or stays CSV-only:
 *   - the organization is only ever looked up and linked (complement-only patch), never created;
 *   - no match, or a human decided "not this account" (decision create) -> `unmatched` (CSV-only);
 *   - a review-band match -> `review` (a person decides, like any dedupe);
 *   - activity + note entries go to the organization (journal steps `<key>:activity`, `<key>:note:<id>`: a retry
 *     finds them by marker, 0 duplicates); no person record, no consent field, no deal.
 */
export type AccountOutcome =
  | {
      status: "account";
      organization: StepOutcome;
      activity?: ActivityOutcome;
      notes?: NoteOutcome[];
      replayed: boolean;
    }
  | { status: "unmatched"; reason: string }
  | Extract<SyncOutcome, { status: "review" }>;

/** the organization object of the mapping, else the connector's account lookup (Salesforce Lead mode) */
export function accountObjectOf(ctx: Pick<SyncContext, "mapping" | "connector">): ObjectMapping | null {
  const om = ctx.mapping.objects.find((o) => o.role === "organization");
  if (om) return om;
  const l = ctx.connector.accountLookup?.();
  return l ? ObjectMapping.parse({ role: "organization", object: l.object, fields: l.fields }) : null;
}

export async function syncAccount(ctx: SyncContext, req: SyncRequest): Promise<AccountOutcome> {
  const om = accountObjectOf(ctx);
  if (!om) return { status: "unmatched", reason: "the CRM has no account object to match on" };
  if (!ctx.mapping.activity.enabled)
    return { status: "unmatched", reason: "activities are switched off in the CRM mapping" };
  const mapped = mapLead({ ...ctx.mapping, objects: [om] } as MappingDoc, req.lead, ctx.schema).organization!;
  if (!req.lead.contact.company?.trim() || mapped.missingRequired.length)
    return { status: "unmatched", reason: "no company to match an account on" };
  const keys = stepKeys(req.key);
  // never a create: the organization step is planned without any begun create of ours
  let plan = await planStep(ctx, "organization", req, om, mapped, keys.organization);
  // The scorer keeps a bare company name from anchoring a PERSON link. Here only an activity is written and the account
  // is never changed, so ONE plausible candidate whose name is an exact match (nothing contradicting) is the account
  if (plan.kind === "review" && !req.decisions?.organization && plan.candidates.length === 1) {
    const c = plan.candidates[0]!;
    if (
      c.match.contributions.find((x) => x.field === "name")?.level === "exact" &&
      !c.match.contributions.some((x) => x.level === "different")
    )
      plan = { kind: "link", cand: c, overwrite: new Set() };
  }
  if (plan.kind === "review")
    return {
      status: "review",
      role: "organization",
      object: om.object,
      candidates: plan.candidates,
      reason: plan.reason,
    };
  if (plan.kind === "create" || plan.kind === "skip")
    return {
      status: "unmatched",
      reason:
        req.decisions?.organization?.action === "create"
          ? "a reviewer decided that no CRM account matches"
          : "no matching account in the CRM",
    };
  let org: StepOutcome;
  if (plan.kind === "done") org = plan.out;
  else {
    // complement-only taken to its end: the account record is linked, never written (the conversation is the activity)
    org = { ref: plan.cand.ref, action: "updated", patched: [], replayed: false, match: matchInfo(plan.cand) };
    await commitStep(ctx, req, "organization", keys.organization, { ref: org.ref, action: "updated", patched: [] });
  }
  const aj = await ctx.journal.get(keys.activity);
  const omPerson = ctx.mapping.objects.find((o) => o.role === "person")!;
  const lp: LeadPlan = {
    req,
    keys,
    mapped: { person: mapLead(ctx.mapping, req.lead, ctx.schema).person, organization: mapped },
    om: { person: omPerson, organization: om },
    person: { kind: "skip" },
    organization: plan,
    activity: { state: aj?.state ?? "none", ...(aj ? { entry: aj } : {}) },
  };
  const target: ActivityTarget = { organization: org.ref };
  const activity = await runActivity(ctx, lp, undefined, org.ref);
  // legacy owner-only entries are filtered by the caller; every other entry is its own CRM note
  const notes = await runNotes(ctx, req, target);
  const wrote = (notes ?? []).some((n) => n.action === "created" || n.action === "updated" || n.action === "deleted");
  return {
    status: "account",
    organization: org,
    ...(activity ? { activity } : {}),
    ...(notes ? { notes } : {}),
    replayed: org.replayed && (activity?.replayed ?? true) && !wrote,
  };
}
