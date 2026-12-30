// @relation(REQ-F-097, scope=file)
// Authorization policy (SPEC-20, ADR-013). Pure and dependency-free so the API, the
// future console and tests share one definition. RLS enforces the tenant boundary underneath;
// this module decides role x action x event scope inside a tenant.
// ADR-013 names Cedar-style policy-as-code; this module keeps a typed table.

// @relation(US-416, scope=range_start)
// `expert` = the product expert called to the booth (captures, team view, notes; no follow-up, no console)
export const ROLES = [
  "owner",
  "admin",
  "event_manager",
  "booth_staff",
  "expert",
  "reviewer",
  "viewer",
  "integration",
] as const;
// @relation(US-416, scope=range_end)
export type Role = (typeof ROLES)[number];
/** Roles a human membership can hold. `integration` is for API keys / service accounts only. */
export const MEMBER_ROLES = ROLES.filter((r) => r !== "integration") as Exclude<Role, "integration">[];

export const ACTIONS = [
  "tenant.read",
  "member.read",
  "member.manage",
  "member.manage_owner",
  "apikey.manage",
  "audit.read",
  "event.create",
  "event.read",
  "event.update",
  "lead.capture",
  "lead.read",
  "lead.update",
  "lead.export",
  "lead.sync_retry",
  "extract.run",
  "crm.inspect",
  // @relation(REQ-F-064, scope=range_start)
  // SPEC-12, SPEC-15; integration.manage also covers the badge providers and
  // tenant secrets (admin + MFA)
  "integration.read",
  // @relation(REQ-F-064, scope=range_end)
  "integration.manage",
  "review.read",
  "review.decide",
  "sync.read",
  // SPEC-22, SPEC-24, SPEC-23, SPEC-25: licences + billing, privacy (DSAR, retention, notices;
  // owner/admin with MFA), follow-up e-mail, live analytics
  "billing.read",
  "billing.manage",
  "privacy.manage",
  "followup.manage",
  "followup.send",
  "analytics.read",
  // SPEC-18: outbound webhook subscriptions and their delivery log (owner, admin, API keys)
  "webhook.read",
  "webhook.manage",
  // @relation(US-416, US-117, scope=range_start)
  // The event team's minimal view of colleagues' conversations (and the
  // online person lookup), appending to a conversation's note log, opening the web console, reading the
  // published consent / notice texts on the phone
  "team.read",
  // @relation(US-416, US-117, scope=range_end)
  "note.append",
  "console.access",
  "consent_text.read",
  // @relation(US-249, US-210, US-229, US-261, US-248-AC4, US-346, US-352, scope=range_start)
  // push token registration (every human member, own devices), CRM account match and
  // the top-account cache, key-account rule, Teams channels, setting a colleague's Teams
  // address (the member's own address goes through the profile), follow-up drafts, the
  // management report and the event cost entry (costs visible to owners, admins and the event manager only)
  "push.register",
  // @relation(US-249, US-210, US-229, US-261, US-248-AC4, US-346, US-352, scope=range_end)
  "account.read",
  "keyaccount.manage",
  "teams.manage",
  "member.teams_address",
  "draft.create",
  "report.read",
  "event.cost.manage",
] as const;
export type Action = (typeof ACTIONS)[number];

/** Actions that act on one event's data and therefore honour event scopes. */
export const EVENT_SCOPED: ReadonlySet<Action> = new Set([
  "event.read",
  "event.update",
  "lead.capture",
  "lead.read",
  "lead.update",
  "lead.export",
  "lead.sync_retry",
  "extract.run",
  "review.read",
  "review.decide",
  "sync.read",
  "followup.manage",
  "followup.send",
  "analytics.read",
  "team.read",
  "note.append",
  "account.read",
  "keyaccount.manage",
  "teams.manage",
  "draft.create",
  "report.read",
  "event.cost.manage",
]);

const ALL = ACTIONS.filter(() => true);
const GRANTS: Record<Role, readonly Action[]> = {
  owner: ALL,
  admin: ALL.filter((a) => a !== "member.manage_owner"),
  event_manager: [
    "tenant.read",
    "member.read",
    "event.create",
    "event.read",
    "event.update",
    "lead.capture",
    "lead.read",
    "lead.update",
    "lead.export",
    "lead.sync_retry",
    "extract.run",
    "review.read",
    "review.decide",
    "sync.read",
    "billing.read",
    "followup.manage",
    "followup.send",
    "analytics.read",
    "team.read",
    "note.append",
    "console.access",
    "consent_text.read",
    "push.register",
    "account.read",
    "keyaccount.manage",
    "teams.manage",
    "draft.create",
    "report.read",
    "event.cost.manage",
  ],
  booth_staff: [
    "tenant.read",
    "event.read",
    "lead.capture",
    "lead.read",
    "extract.run",
    "followup.send",
    "team.read",
    "note.append",
    "consent_text.read",
    "push.register",
    "account.read",
    "draft.create",
  ],
  // no lead.read: the API's own-leads-only read paths test `role === "booth_staff"`; experts read
  // their own conversations through sync and colleagues' through the team view
  expert: [
    "tenant.read",
    "event.read",
    "lead.capture",
    "extract.run",
    "team.read",
    "note.append",
    "consent_text.read",
    "push.register",
    "account.read",
  ],
  // @relation(US-210a-AC6, scope=range_start)
  // Reviewer and read-only read the log, they do not append
  reviewer: [
    "tenant.read",
    "event.read",
    "lead.read",
    "lead.update",
    "review.read",
    "review.decide",
    "analytics.read",
    "team.read",
    "console.access",
    "consent_text.read",
    "push.register",
  ],
  // @relation(US-210a-AC6, scope=range_end)
  // The read-only head of sales reads the management report (team figures; the cost stays with O/A/E)
  viewer: [
    "tenant.read",
    "event.read",
    "lead.read",
    "analytics.read",
    "team.read",
    "console.access",
    "consent_text.read",
    "push.register",
    "report.read",
  ],
  // API keys (booth device keys): no team view (shared counter tablets get it in a later release); notes on own conversations only
  integration: [
    "tenant.read",
    "event.read",
    "lead.capture",
    "lead.read",
    "lead.export",
    "extract.run",
    "webhook.read",
    "webhook.manage",
    "consent_text.read",
  ],
};

// @relation(REQ-NF-045, scope=range_start)
/** Roles whose accounts must have MFA. */
export const MFA_REQUIRED: ReadonlySet<Role> = new Set(["owner", "admin"]);
// @relation(REQ-NF-045, scope=range_end)
/** Roles that always see every event of the tenant. */
const TENANT_WIDE: ReadonlySet<Role> = new Set(["owner", "admin"]);

export interface Subject {
  kind: "user" | "apikey";
  role: Role;
  /** null = all events */
  eventScopes: readonly string[] | null;
  /** users: second factor present in the login (amr). API keys: n/a */
  mfa: boolean;
  /** API keys: the actions the key was created for (subset of the integration grants) */
  scopes?: readonly string[];
}

export type Decision =
  { allow: true } | { allow: false; reason: "role" | "mfa_required" | "event_scope" | "key_scope" };

export function roleAllows(role: Role, action: Action): boolean {
  return GRANTS[role].includes(action);
}

export function can(s: Subject, action: Action, resource: { eventId?: string } = {}): Decision {
  if (s.kind === "user" && MFA_REQUIRED.has(s.role) && !s.mfa) return { allow: false, reason: "mfa_required" };
  if (!roleAllows(s.role, action)) return { allow: false, reason: "role" };
  if (s.kind === "apikey" && !(s.scopes ?? []).includes(action)) return { allow: false, reason: "key_scope" };
  if (EVENT_SCOPED.has(action) && resource.eventId !== undefined && !inEventScope(s, resource.eventId))
    return { allow: false, reason: "event_scope" };
  return { allow: true };
}

export function inEventScope(s: Pick<Subject, "role" | "eventScopes">, eventId: string): boolean {
  return TENANT_WIDE.has(s.role) || s.eventScopes === null || s.eventScopes.includes(eventId);
}

/** SQL helper: event ids the subject may see, or null for all. */
export function visibleEvents(s: Pick<Subject, "role" | "eventScopes">): readonly string[] | null {
  return TENANT_WIDE.has(s.role) ? null : s.eventScopes;
}

// @relation(US-414, scope=range_start)
/**
 * Booth roles read their OWN conversations in full; colleagues' only through the team
 * view. Read paths that filter to own leads should ask this instead of `role === "booth_staff"`.
 */
export const OWN_LEADS_ONLY: ReadonlySet<Role> = new Set(["booth_staff", "expert"]);
// @relation(US-414, scope=range_end)
export const readsOwnLeadsOnly = (s: Pick<Subject, "kind" | "role">) => s.kind === "user" && OWN_LEADS_ONLY.has(s.role);

/** Roles that may change any lead of their events; everyone else only their own. */
export const LEAD_MANAGERS: ReadonlySet<Role> = new Set(["owner", "admin", "event_manager"]);

/**
 * Ownership rule for lead writes (and booth-staff reads): managers write every lead of their
 * events, booth staff, reviewers' devices and API keys only leads they captured themselves.
 */
export function ownsOrManages(s: Pick<Subject, "role">, ref: string, capturedByPrincipal: string): boolean {
  return LEAD_MANAGERS.has(s.role) || capturedByPrincipal === ref;
}

// @relation(US-344, scope=range_start)
/**
 * Roles a member must hold to own conversations (routing owners; read-only roles never own;
 * the same list as migrations 0752 / 0796). Hand-overs use the same rule.
 */
export const OWNER_ROLES: ReadonlySet<Role> = new Set(["owner", "admin", "event_manager", "booth_staff", "expert"]);
// @relation(US-344, scope=range_end)

// @relation(US-241, scope=range_start)
/**
 * Who may hand a conversation to a colleague: whoever may capture for its event AND either manages
 * the event's conversations, captured it, or owns it now (a conversation handed to me I may hand on).
 */
export function canHandOver(
  s: Subject,
  ref: string,
  userId: string | null,
  lead: { eventId: string; capturedByPrincipal: string; ownerUserId: string | null },
): boolean {
  if (!can(s, "lead.capture", { eventId: lead.eventId }).allow) return false;
  return (
    LEAD_MANAGERS.has(s.role) || lead.capturedByPrincipal === ref || (userId !== null && lead.ownerUserId === userId)
  );
}
// @relation(US-241, scope=range_end)

/** Scopes an API key may be created with. */
export const API_KEY_SCOPES = GRANTS.integration;

// ---------------------------------------------------------------- team view and the note log

/** The actions a subject holds (for GET /api/sync/capabilities; the console refuses logins without console.access). */
export function actionsOf(s: Subject): Action[] {
  return ACTIONS.filter((a) => can(s, a).allow);
}

/**
 * Events whose team view the subject receives: every event in scope when the role holds
 * team.read (users only; API keys never get colleagues' conversations).
 */
export function teamViewEvents(s: Subject, visibleEventIds: readonly string[]): string[] {
  if (s.kind !== "user") return [];
  return visibleEventIds.filter((e) => can(s, "team.read", { eventId: e }).allow);
}

// @relation(US-210a-AC6, scope=range_start)
/**
 * May the subject append an entry to this conversation's note log? Team members with
 * note.append for the event, or whoever captured the conversation (own notes, also booth device keys).
 */
export function canAppendNote(s: Subject, ref: string, c: { eventId: string; capturedByPrincipal: string }): boolean {
  if (can(s, "note.append", { eventId: c.eventId }).allow) return true;
  return c.capturedByPrincipal === ref && can(s, "lead.capture", { eventId: c.eventId }).allow;
}
// @relation(US-210a-AC6, scope=range_end)

/** An entry is edited or deleted only by its author, whatever the role (no moderation in MVP). */
export function canEditNote(ref: string, authorPrincipal: string): boolean {
  return ref === authorPrincipal;
}
