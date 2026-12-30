// @relation(REQ-F-080, US-421-AC3, scope=file)
// UI-vs-OpenAPI parity: every write action of the console has a
// /v1 operation. Each operation below is the console's own `/api` route behind the public-API front door:
//   - the body is validated against the SAME Zod schema the console route uses (exported next to the route),
//     so the OpenAPI document shows the real request shape and the two can never drift;
//   - the /v1 gate checks the console route's permission (`action`, plus `alsoRequires`) before anything runs,
//     and the route then applies all of its own checks (event scope, ownership, four-eyes, MFA) exactly as for
//     the console: the console route is called in-process with the caller's own credentials. An OAuth access
//     token (lfat_, /v1 only) is handed over as the principal /v1 authenticated (`INPROCESS_PRINCIPAL`, reachable
//     only from code: the Hono env of a network request is the node server's {incoming, outgoing});
//   - errors become RFC 9457 problems (a console 400 is a rule beyond the schema here: 422, since the schema
//     already passed); POSTs take an optional Idempotency-Key (claimed before the call, completed after a 2xx,
//     released on any other answer; a replay answers the recorded status with `Idempotent-Replayed: true`);
//   - `x-console-route` names the console route, so the parity check (office/parity.ts) maps each console write
//     to its operation; tests/office/v1-console.int.test.ts proves per role that the /v1 gate refuses nobody the
//     console accepts (and the console refuses everyone the gate refuses).
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Context } from "hono";
import type { Action } from "@leadfair/policy";
import * as api from "@leadfair/domain/api";
import { INPROCESS_PRINCIPAL, type Principal } from "../auth/principal.ts";
import { LeadReviewBody } from "../leads/routes.ts";
import { TenantCreateBody } from "../workspace/routes.ts";
import {
  InviteBody,
  InviteResendBody,
  JoinCodeBody,
  JoinCodeRevokeBody,
  SignInLinkBody,
  SignOutBody,
} from "../auth/routes.ts";
import { BadgeSetupBody, BadgeTestBody, MappingFixBody, PretixSetupBody } from "../badge-setup/routes.ts";
import { CheckoutBody } from "../billing/routes.ts";
import {
  IntegrationCreateBody,
  MappingDraftBody,
  OAuthCompleteBody,
  ReviewItemDecisionBody,
  SyncErrorFixBody,
  SyncErrorRetryBody,
} from "../crm/routes.ts";
import { EventCloneBody, EventPatchBody, QuestionnairePutBody, SetupSkipCrmBody } from "../dashboard/routes.ts";
import { EmailAssetBody, FollowUpSendBody, FollowUpTemplateBody } from "../followup/routes.ts";
import { ImportCreateBody, ImportPartBody, RunBody } from "../import/routes.ts";
import { DomainBody } from "../mail/domains.ts";
import { PolicyBody } from "../mail/doi.ts";
import { ConsoleDeleteBody, SamePersonDecideBody } from "../office/routes.ts";
import { ConsentNoticeBody, DsarBody, Lookup } from "../privacy/routes.ts";
import { RetentionRules } from "../privacy/retention.ts";
import { AnalyticsSettingBody } from "../privacy/works-council.ts";
import { LeadOwnerBody, RoutingRulesBody } from "../routing/routes.ts";
import { BODY_LIMIT_LOGO, BrandAccentBody, BrandLogoBody } from "../branding/routes.ts";
import { MemberHandoverBody } from "../routing/handover.ts";
import { ContactButtonsBody } from "../routing/team-comms.ts";
import { BODY_LIMIT_PHOTO, MemberPhotoBody, PhotoBody, PhotoImportBody } from "../photos/routes.ts";
import { DraftBody, SentBody } from "../drafts/routes.ts";
import { KeyAccountRuleInput } from "@leadfair/domain";
import { claimIdempotency, completeIdempotency, IdempotencyKey, requestHash } from "./idempotency.ts";
import { ApiProblem, problem } from "./problem.ts";
import { defineOp, type AnyOp, type ResponseSpec } from "./registry.ts";
import type { V1Deps } from "./shared.ts";
import { ConsoleResult } from "./console-result.ts";

/** body cap of POST /v1/email-assets (the console route takes 2 MB attachments as base64) */
export const BODY_LIMIT_ASSET = 8 * 1024 * 1024;

interface Bridge {
  method: "post" | "put" | "patch" | "delete";
  path: string;
  operationId: string;
  summary: string;
  description?: string;
  tags: string[];
  /** the console route: "POST /api/events/:id/clone" (its parameters are filled in the order of `path`'s) */
  console: string;
  /** undefined: `auth` says who may call */
  action?: Action;
  alsoRequires?: Action[];
  /** identity: any signed-in user (no workspace needed); public: no credentials (the console route throttles) */
  auth?: "identity" | "public";
  params?: z.ZodObject;
  /** query parameters the console route reads (forwarded as given; documented and validated here) */
  query?: z.ZodObject;
  body?: z.ZodType;
  maxBody?: number;
}

const Id = api.ApiId;
const P = {
  event: z.object({ eventId: Id }).strict(),
  lead: z.object({ leadId: Id }).strict(),
  imp: z.object({ importId: Id }).strict(),
  part: z.object({ importId: Id, part: z.coerce.number().int().min(0).max(63) }).strict(),
  integration: z.object({ integrationId: Id }).strict(),
  mapping: z.object({ integrationId: Id, version: z.coerce.number().int().min(1).max(100_000) }).strict(),
  item: z.object({ itemId: Id }).strict(),
  user: z.object({ userId: Id }).strict(),
  device: z.object({ deviceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }).strict(),
  licence: z.object({ licenceId: Id }).strict(),
  seat: z.object({ licenceId: Id, userId: Id }).strict(),
};

/**
 * The sending domain as typed (the console route normalises "https://www.kessler.example/", "messe@kessler.example",
 * "kessler.example."): the documented input shape, so a body the document calls valid is one the route accepts.
 */
const DomainInput = z
  .object({
    domain: z
      .string()
      .max(300)
      .regex(
        /^\s*([A-Za-z]+:\/\/)?([^@/\s]*@)?([Ww][Ww][Ww]\.)?([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,8}[A-Za-z]{2,63}\.?([/?#]\S*)?\s*$/,
      ),
    fromLocal: z
      .string()
      .max(64)
      .regex(/^\s*[A-Za-z0-9]([A-Za-z0-9._-]{0,62}[A-Za-z0-9])?\s*$/)
      .optional(),
  })
  .strict();

const OWN_EVENTS = "Event managers act on the events they manage; owners and admins on every event.";

/** a function: the bodies come from route modules that import this one indirectly (app.ts -> v1/index.ts) */
export const consoleBridges = (): Bridge[] => [
  // ---------- events and their setup
  {
    method: "patch",
    path: "/v1/events/{eventId}",
    operationId: "updateEvent",
    summary: "Change an event (name, dates, venue, booth, languages, time zone, rating, material list)",
    description: `Same rules as the console's event settings. Fields a bought pass locked change only with \`override.reason\`, which needs billing.manage (owners, admins). ${OWN_EVENTS}`,
    tags: ["events"],
    console: "PATCH /api/events/:id",
    action: "event.update",
    params: P.event,
    body: EventPatchBody,
  },
  {
    method: "post",
    path: "/v1/events/{eventId}/clone",
    operationId: "cloneEvent",
    summary: "Create an event as a copy of another (questionnaire, badge setup, staff, follow-up)",
    tags: ["events"],
    console: "POST /api/events/:id/clone",
    action: "event.create",
    params: P.event,
    body: EventCloneBody,
  },
  {
    method: "put",
    path: "/v1/events/{eventId}/questionnaire",
    operationId: "replaceEventQuestionnaire",
    summary: "Publish a new questionnaire version for an event",
    tags: ["questionnaires"],
    console: "PUT /api/events/:id/questionnaire",
    action: "event.update",
    params: P.event,
    body: QuestionnairePutBody,
  },
  {
    method: "put",
    path: "/v1/events/{eventId}/badge-setup",
    operationId: "putBadgeSetup",
    summary: "Set the event's badge source (vCard, pretix, ID only, none) and the phones' camera default",
    tags: ["events"],
    console: "PUT /api/events/:id/badge-setup",
    action: "event.update",
    params: P.event,
    body: BadgeSetupBody,
  },
  {
    method: "put",
    path: "/v1/events/{eventId}/badge-setup/pretix",
    operationId: "putPretixSetup",
    summary: "Connect the event's pretix badge lookup",
    tags: ["events"],
    console: "PUT /api/events/:id/badge-setup/pretix",
    action: "integration.manage",
    params: P.event,
    body: PretixSetupBody,
  },
  {
    method: "post",
    path: "/v1/events/{eventId}/badge-setup/test",
    operationId: "testBadgeScan",
    summary: "Decode a test badge payload with the event's badge setup",
    tags: ["events"],
    console: "POST /api/events/:id/badge-setup/test",
    action: "event.update",
    params: P.event,
    body: BadgeTestBody,
  },
  {
    method: "put",
    path: "/v1/events/{eventId}/follow-up-template",
    operationId: "putFollowUpTemplate",
    summary: "Save the event's follow-up e-mail template",
    tags: ["events"],
    console: "PUT /api/events/:id/follow-up-template",
    action: "followup.manage",
    params: P.event,
    body: FollowUpTemplateBody,
  },
  {
    method: "post",
    path: "/v1/events/{eventId}/setup/skip-crm",
    operationId: "skipSetupCrm",
    summary: "Mark the CRM step of the event setup as skipped (or not)",
    tags: ["events"],
    console: "POST /api/events/:id/setup/skip-crm",
    action: "event.update",
    params: P.event,
    body: SetupSkipCrmBody,
  },
  {
    method: "post",
    path: "/v1/events/{eventId}/setup/test-lead",
    operationId: "sendSetupTestLead",
    summary: "Capture the setup's test lead and push it to the CRM",
    tags: ["events"],
    console: "POST /api/events/:id/setup/test-lead",
    action: "event.update",
    alsoRequires: ["lead.capture"],
    params: P.event,
  },
  // ---------- organiser lead import
  {
    method: "post",
    path: "/v1/events/{eventId}/imports",
    operationId: "createImport",
    summary: "Start an organiser lead-list import (upload the file in parts next)",
    tags: ["imports"],
    console: "POST /api/events/:id/imports",
    action: "lead.update",
    alsoRequires: ["lead.capture"],
    params: P.event,
    body: ImportCreateBody,
  },
  {
    method: "put",
    path: "/v1/imports/{importId}/parts/{part}",
    operationId: "uploadImportPart",
    summary: "Upload one part of an import file (base64)",
    tags: ["imports"],
    console: "PUT /api/imports/:id/parts/:n",
    action: "lead.update",
    alsoRequires: ["lead.capture"],
    params: P.part,
    body: ImportPartBody,
  },
  {
    method: "post",
    path: "/v1/imports/{importId}/dry-run",
    operationId: "dryRunImport",
    summary: "Check an import with a column mapping (nothing is written)",
    tags: ["imports"],
    console: "POST /api/imports/:id/dry-run",
    action: "lead.update",
    alsoRequires: ["lead.capture"],
    params: P.imp,
    body: RunBody,
  },
  {
    method: "post",
    path: "/v1/imports/{importId}/import",
    operationId: "runImport",
    summary: "Run an import",
    tags: ["imports"],
    console: "POST /api/imports/:id/import",
    action: "lead.update",
    alsoRequires: ["lead.capture"],
    params: P.imp,
    body: RunBody,
  },
  {
    method: "post",
    path: "/v1/imports/{importId}/undo",
    operationId: "undoImport",
    summary: "Undo an import",
    tags: ["imports"],
    console: "POST /api/imports/:id/undo",
    action: "lead.update",
    alsoRequires: ["lead.capture"],
    params: P.imp,
  },
  // ---------- leads
  {
    method: "post",
    path: "/v1/leads/{leadId}/follow-up",
    operationId: "sendFollowUp",
    summary: "Send the follow-up e-mail of a lead (consent and double opt-in rules apply)",
    description: "Booth staff send for the leads they captured.",
    tags: ["leads"],
    console: "POST /api/leads/:id/follow-up",
    action: "followup.send",
    params: P.lead,
    body: FollowUpSendBody,
  },
  {
    method: "post",
    path: "/v1/leads/{leadId}/follow-up/preview",
    operationId: "previewFollowUp",
    summary: "Preview the follow-up e-mail of a lead (nothing is sent)",
    tags: ["leads"],
    console: "POST /api/leads/:id/follow-up/preview",
    action: "followup.send",
    params: P.lead,
  },
  // @relation(US-346, scope=range_start)
  // AI follow-up drafts (the owner sends them from their own mailbox; leadfair sends nothing)
  {
    method: "post",
    path: "/v1/leads/{leadId}/drafts",
    operationId: "createFollowUpDraft",
    summary: "Write an AI follow-up mail draft from the conversation's record (EU model route; nothing is sent)",
    description:
      "The conversation's owner, its capturer, or someone who may edit it. Counts against the workspace's AI budget. Claims the record does not support are flagged and dropped; without confirmed marketing consent the draft answers only what the visitor asked for.",
    tags: ["leads"],
    console: "POST /api/leads/:id/drafts",
    action: "draft.create",
    params: P.lead,
    body: DraftBody,
  },
  // @relation(US-346, scope=range_end)
  {
    method: "post",
    path: "/v1/leads/{leadId}/drafts/{draftId}/sent",
    operationId: "markFollowUpDraftSent",
    summary: "Note that a follow-up draft was sent from the user's own mailbox",
    description:
      "Adds the note entry 'Follow-up sent (from own mailbox)' to the conversation, once per draft, and keeps the edited subject and text as sent. Refused (409 consent_changed) when the marketing consent the draft was written under is gone.",
    tags: ["leads"],
    console: "POST /api/leads/:id/drafts/:draftId/sent",
    action: "draft.create",
    params: z.object({ leadId: Id, draftId: Id }).strict(),
    body: SentBody,
  },
  {
    method: "post",
    path: "/v1/leads/{leadId}/owner",
    operationId: "assignLeadOwner",
    summary: "Assign the owner of a lead (routing never changes it again)",
    tags: ["leads"],
    console: "POST /api/leads/:id/owner",
    action: "event.update",
    params: P.lead,
    body: LeadOwnerBody,
  },
  {
    method: "post",
    path: "/v1/leads/{leadId}/retry",
    operationId: "retryLeadSync",
    summary: "Push a lead to the CRM again",
    tags: ["leads"],
    console: "POST /api/leads/:id/retry",
    action: "lead.sync_retry",
    params: P.lead,
  },
  {
    method: "post",
    path: "/v1/leads/{leadId}/review",
    operationId: "decideHeldLead",
    summary: "Approve (optionally with corrected contact fields) or discard a lead held for review",
    description: "Four-eyes rules of the review queue apply.",
    tags: ["leads"],
    console: "POST /api/leads/:id/review",
    action: "review.decide",
    params: P.lead,
    body: LeadReviewBody,
  },
  {
    method: "post",
    path: "/v1/lead-deletions",
    operationId: "deleteLeads",
    summary:
      "Delete conversations (gone from phones, grid and analytics), optionally also what leadfair wrote to the CRM",
    description:
      "Needs lead.update and event.update in each lead's event (owners, admins, event managers); `crm: delete_written` needs integration.manage. Irreversible; no suppression.",
    tags: ["leads"],
    console: "POST /api/office/leads/delete",
    action: "event.update",
    alsoRequires: ["lead.update"],
    body: ConsoleDeleteBody,
  },
  // ---------- review and CRM errors
  {
    method: "post",
    path: "/v1/review/same-person/decisions",
    operationId: "decideSamePerson",
    summary: "Decide a 'same person?' suggestion: link or different",
    tags: ["review"],
    console: "POST /api/office/review/same-person/decide",
    action: "review.decide",
    body: SamePersonDecideBody,
  },
  {
    method: "post",
    path: "/v1/review-items/{itemId}/decision",
    operationId: "decideReviewItem",
    summary: "Decide a review item (duplicate, CRM change)",
    tags: ["review"],
    console: "POST /api/review-items/:id/decision",
    action: "review.decide",
    params: P.item,
    body: ReviewItemDecisionBody,
  },
  {
    method: "post",
    path: "/v1/sync-errors/{leadId}/fix",
    operationId: "fixSyncError",
    summary: "Fix a CRM error with a value (optionally for every lead with the same cause)",
    tags: ["review"],
    console: "POST /api/sync-errors/:leadId/fix",
    action: "lead.sync_retry",
    params: P.lead,
    body: SyncErrorFixBody,
  },
  {
    method: "post",
    path: "/v1/sync-errors/{leadId}/retry",
    operationId: "retrySyncError",
    summary: "Retry a lead in the CRM error queue (contact corrections need lead.update)",
    tags: ["review"],
    console: "POST /api/sync-errors/:leadId/retry",
    action: "lead.sync_retry",
    params: P.lead,
    body: SyncErrorRetryBody,
  },
  {
    method: "post",
    path: "/v1/sync-errors/retry-all",
    operationId: "retryAllSyncErrors",
    summary: "Retry every lead in the CRM error queue",
    tags: ["review"],
    console: "POST /api/sync-errors/retry-all",
    action: "lead.sync_retry",
  },
  {
    method: "put",
    path: "/v1/routing-rules",
    operationId: "putRoutingRules",
    summary: "Replace the owner routing rules of an event (or the workspace's rules) and re-route",
    description:
      "Event rules need event.update in that event; workspace rules (`eventId: null`) need integration.manage.",
    tags: ["routing"],
    console: "PUT /api/routing-rules",
    action: "event.update",
    body: RoutingRulesBody,
  },
  // ---------- CRM connection and mapping
  {
    method: "post",
    path: "/v1/integrations",
    operationId: "createIntegration",
    summary: "Connect a CRM (starts the OAuth flow, or a HubSpot private app token)",
    tags: ["integrations"],
    console: "POST /api/integrations",
    action: "integration.manage",
    body: IntegrationCreateBody,
  },
  {
    method: "post",
    path: "/v1/integrations/oauth-callback",
    operationId: "completeIntegrationOAuth",
    summary: "Complete a CRM OAuth flow with the state and code of the redirect",
    tags: ["integrations"],
    console: "POST /api/integrations/oauth/complete",
    action: "integration.manage",
    body: OAuthCompleteBody,
  },
  {
    method: "post",
    path: "/v1/integrations/{integrationId}/mappings",
    operationId: "createMappingDraft",
    summary: "Save a field mapping draft (template or document) and dry-run it",
    tags: ["integrations"],
    console: "POST /api/integrations/:id/mappings",
    action: "integration.manage",
    params: P.integration,
    body: MappingDraftBody,
  },
  {
    method: "post",
    path: "/v1/integrations/{integrationId}/mappings/{version}/activate",
    operationId: "activateMapping",
    summary: "Activate a mapping version",
    tags: ["integrations"],
    console: "POST /api/integrations/:id/mappings/:version/activate",
    action: "integration.manage",
    params: P.mapping,
  },
  {
    method: "post",
    path: "/v1/integrations/{integrationId}/mappings/{version}/check",
    operationId: "checkMapping",
    summary: "Check a mapping version: problems in words with their fixes",
    tags: ["integrations"],
    console: "POST /api/integrations/:id/mappings/:version/check",
    action: "integration.manage",
    params: P.mapping,
  },
  {
    method: "post",
    path: "/v1/integrations/{integrationId}/mappings/{version}/fix",
    operationId: "fixMappingPicklist",
    summary: "Apply the fix of a mapping problem (picklist values) as a new draft",
    tags: ["integrations"],
    console: "POST /api/integrations/:id/mappings/:version/fix",
    action: "integration.manage",
    params: P.mapping,
    body: MappingFixBody,
  },
  // ---------- team and devices
  {
    method: "delete",
    path: "/v1/members/{userId}",
    operationId: "removeMember",
    summary: "Remove a member (an owner only by an owner; never the last owner)",
    tags: ["members"],
    console: "DELETE /api/members/:userId",
    action: "member.manage",
    params: P.user,
  },
  {
    method: "post",
    path: "/v1/members/{userId}/handover",
    operationId: "handOverMemberConversations",
    summary: "Hand every open conversation a member owns to a colleague (one step, audited; CRM owners follow)",
    description: `\`eventId: null\` = every event the caller manages. Refused (nothing moves) when the colleague cannot own conversations of one of the events. ${OWN_EVENTS}`,
    tags: ["members"],
    console: "POST /api/members/:userId/handover",
    action: "event.update",
    params: P.user,
    body: MemberHandoverBody,
  },
  // @relation(US-229-AC2, scope=range_start)
  // the key-account rule of an event; keyaccount.manage is a person's permission, no API-key scope
  {
    method: "put",
    path: "/v1/key-accounts/rule",
    operationId: "putKeyAccountRule",
    summary:
      "Set an event's key-account rule (accounts owned in the CRM, a CRM field condition, or an uploaded list) and switch its arrival alerts on or off",
    description: `\`event\` names the event. ${OWN_EVENTS}`,
    tags: ["events"],
    console: "PUT /api/key-accounts/rule",
    action: "keyaccount.manage",
    query: z.object({ event: Id }).strict(),
    body: KeyAccountRuleInput,
  },
  // @relation(US-229-AC2, scope=range_end)
  {
    method: "put",
    path: "/v1/workspace/contact-buttons",
    operationId: "putContactButtons",
    summary: "Choose the contact buttons the phones show next to a colleague (phone, teams, whatsapp)",
    tags: ["members"],
    console: "PUT /api/workspace/contact-buttons",
    action: "member.manage",
    body: ContactButtonsBody,
  },
  // @relation(US-125, scope=range_start)
  // Profile photos (PNG in; stored as a 256 px JPEG without metadata)
  {
    method: "put",
    path: "/v1/me/photo",
    operationId: "putMyPhoto",
    summary: "Set or replace your own profile photo (PNG, at most 3 MB; stored as a 256 px square without metadata)",
    description:
      "Signed-in people only (an API key has no profile). The photo is shown only to members of the same workspace.",
    tags: ["members"],
    console: "PUT /api/me/photo",
    action: "tenant.read",
    body: PhotoBody,
    maxBody: BODY_LIMIT_PHOTO,
  },
  // @relation(US-125, scope=range_end)
  {
    method: "delete",
    path: "/v1/me/photo",
    operationId: "removeMyPhoto",
    summary: "Remove your own profile photo (initials show again)",
    tags: ["members"],
    console: "DELETE /api/me/photo",
    action: "tenant.read",
  },
  {
    method: "put",
    path: "/v1/members/{userId}/photo",
    operationId: "putMemberPhoto",
    summary: "Set or replace a member's profile photo, confirming the person agreed (KUG §22)",
    description:
      "Owners and admins (an owner's photo only by an owner). The member sees who set it and can replace or remove it.",
    tags: ["members"],
    console: "PUT /api/members/:userId/photo",
    action: "member.manage",
    params: P.user,
    body: MemberPhotoBody,
    maxBody: BODY_LIMIT_PHOTO,
  },
  {
    method: "delete",
    path: "/v1/members/{userId}/photo",
    operationId: "removeMemberPhoto",
    summary: "Remove a member's profile photo",
    tags: ["members"],
    console: "DELETE /api/members/:userId/photo",
    action: "member.manage",
    params: P.user,
  },
  {
    method: "post",
    path: "/v1/members/{userId}/photo/import",
    operationId: "importMemberPhoto",
    summary:
      "Import a member's photo from a connected directory (Microsoft 365, Google Workspace) when they have none, confirming the person agreed",
    tags: ["members"],
    console: "POST /api/members/:userId/photo/import",
    action: "member.manage",
    params: P.user,
    body: PhotoImportBody,
  },
  {
    method: "post",
    path: "/v1/members/{userId}/approve",
    operationId: "approveMember",
    summary: "Approve a member who joined by the event QR",
    description: OWN_EVENTS,
    tags: ["members"],
    console: "POST /api/auth/members/:userId/approve",
    action: "event.update",
    params: P.user,
  },
  {
    method: "post",
    path: "/v1/invites",
    operationId: "createInvites",
    summary: "Invite people by e-mail (personal sign-in links)",
    description: `Owners and admins invite any role (owners only by an owner); event managers invite booth staff, experts and reviewers to their events.`,
    tags: ["members"],
    console: "POST /api/auth/invites",
    action: "event.update",
    body: InviteBody,
  },
  {
    method: "post",
    path: "/v1/invites/{userId}/resend",
    operationId: "resendInvite",
    summary: "Send an invite again",
    tags: ["members"],
    console: "POST /api/auth/invites/:userId/resend",
    action: "event.update",
    params: P.user,
    body: InviteResendBody,
  },
  {
    method: "post",
    path: "/v1/join-codes",
    operationId: "createJoinCode",
    summary: "Open the event's join QR (replaces the open one)",
    description: OWN_EVENTS,
    tags: ["members"],
    console: "POST /api/auth/join-codes",
    action: "event.update",
    body: JoinCodeBody,
  },
  {
    method: "post",
    path: "/v1/join-codes/revoke",
    operationId: "revokeJoinCode",
    summary: "Stop the event's join QR (joins nobody approved yet end)",
    tags: ["members"],
    console: "POST /api/auth/join-codes/revoke",
    action: "event.update",
    body: JoinCodeRevokeBody,
  },
  {
    method: "post",
    path: "/v1/devices/{deviceId}/wipe",
    operationId: "wipeDevice",
    summary: "Wipe a phone (admins any phone, everyone else their own)",
    tags: ["members"],
    console: "POST /api/devices/:id/wipe",
    action: "lead.capture",
    params: P.device,
  },
  {
    method: "post",
    path: "/v1/workspaces",
    operationId: "createWorkspace",
    summary: "Sign up: create an EU workspace and become its owner",
    description: "Needs a signed-in user (company login or e-mail link); no workspace header.",
    tags: ["members"],
    console: "POST /api/tenants",
    auth: "identity",
    body: TenantCreateBody,
  },
  {
    method: "post",
    path: "/v1/sign-out",
    operationId: "signOut",
    summary: "End the presented user session (`keepForUpload`: upload-only for up to 7 days)",
    tags: ["members"],
    console: "POST /api/auth/sign-out",
    auth: "identity",
    body: SignOutBody.optional(),
  },
  {
    method: "post",
    path: "/v1/sign-in-links",
    operationId: "requestSignInLink",
    summary: "Send a sign-in link by e-mail (same answer for unknown addresses)",
    tags: ["members"],
    console: "POST /api/auth/link",
    auth: "public",
    body: SignInLinkBody,
  },
  // ---------- billing
  {
    method: "post",
    path: "/v1/billing/checkout",
    operationId: "createCheckout",
    summary: "Start a checkout for a pass or a pool",
    tags: ["billing"],
    console: "POST /api/billing/checkout",
    action: "billing.manage",
    body: CheckoutBody,
  },
  {
    method: "post",
    path: "/v1/billing/portal",
    operationId: "openBillingPortal",
    summary: "Open the billing portal (payment method, invoices)",
    tags: ["billing"],
    console: "POST /api/billing/portal",
    action: "billing.manage",
  },
  {
    method: "post",
    path: "/v1/billing/licences/{licenceId}/reconcile",
    operationId: "reconcileLicence",
    summary: "Reconcile a licence with the payment provider",
    tags: ["billing"],
    console: "POST /api/billing/licences/:id/reconcile",
    action: "billing.manage",
    params: P.licence,
  },
  {
    method: "put",
    path: "/v1/billing/licences/{licenceId}/seats/{userId}",
    operationId: "assignSeat",
    summary: "Give a member a seat of a licence",
    tags: ["billing"],
    console: "PUT /api/billing/licences/:id/seats/:userId",
    action: "billing.manage",
    params: P.seat,
  },
  {
    method: "delete",
    path: "/v1/billing/licences/{licenceId}/seats/{userId}",
    operationId: "removeSeat",
    summary: "Take a seat back",
    tags: ["billing"],
    console: "DELETE /api/billing/licences/:id/seats/:userId",
    action: "billing.manage",
    params: P.seat,
  },
  // ---------- privacy and mail
  {
    method: "post",
    path: "/v1/consent-notices",
    operationId: "publishConsentNotice",
    summary: "Publish a consent or notice text version (immutable)",
    tags: ["privacy"],
    console: "POST /api/consent-notices",
    action: "privacy.manage",
    body: ConsentNoticeBody,
  },
  {
    method: "post",
    path: "/v1/email-assets",
    operationId: "uploadEmailAsset",
    summary: "Upload a follow-up attachment (PDF, PNG, JPEG; up to 2 MB)",
    tags: ["privacy"],
    console: "POST /api/email-assets",
    action: "followup.manage",
    body: EmailAssetBody,
    maxBody: BODY_LIMIT_ASSET,
  },
  {
    method: "post",
    path: "/v1/mail/domain",
    operationId: "setSendingDomain",
    summary: "Set the sending domain (DNS records to publish come back)",
    tags: ["privacy"],
    console: "POST /api/mail/domain",
    action: "privacy.manage",
    body: DomainInput.pipe(DomainBody),
  },
  {
    method: "post",
    path: "/v1/mail/domain/verify",
    operationId: "verifySendingDomain",
    summary: "Check the sending domain's DNS records now",
    tags: ["privacy"],
    console: "POST /api/mail/domain/verify",
    action: "privacy.manage",
  },
  {
    method: "put",
    path: "/v1/mail/policy",
    operationId: "putMailPolicy",
    summary: "Set the double opt-in timing, privacy notice URL and contact address",
    tags: ["privacy"],
    console: "PUT /api/mail/policy",
    action: "privacy.manage",
    body: PolicyBody,
  },
  {
    method: "post",
    path: "/v1/privacy/dsar",
    operationId: "createDsar",
    summary: "Answer a data-subject request: access (export) or erasure",
    tags: ["privacy"],
    console: "POST /api/privacy/dsar",
    action: "privacy.manage",
    body: DsarBody,
  },
  {
    method: "post",
    path: "/v1/privacy/retention/run",
    operationId: "runRetention",
    summary: "Run the retention sweep now",
    tags: ["privacy"],
    console: "POST /api/privacy/retention/run",
    action: "privacy.manage",
  },
  {
    method: "post",
    path: "/v1/privacy/subjects/search",
    operationId: "searchSubjects",
    summary: "Find the leads of a data subject (e-mail, phone or name; audited)",
    tags: ["privacy"],
    console: "POST /api/privacy/subjects/search",
    action: "privacy.manage",
    body: Lookup,
  },
  {
    method: "put",
    path: "/v1/privacy/retention",
    operationId: "putRetention",
    summary: "Set the retention periods (shortening takes effect after the cool-off)",
    tags: ["privacy"],
    console: "PUT /api/privacy/retention",
    action: "privacy.manage",
    body: RetentionRules,
  },
  // @relation(US-124, scope=range_start)
  // ---------- customer branding
  {
    method: "post",
    path: "/v1/branding/logo",
    operationId: "putWorkspaceLogo",
    summary: "Set the workspace logo (SVG with a PNG raster, or PNG; light and optional dark variant)",
    description:
      "SVG files are sanitised (no scripts, no external references); PNGs are trimmed to their visible content. Each file at most 512 KB; each variant must stay legible on the themes it is shown in. Owners, admins and event managers of all events.",
    tags: ["branding"],
    console: "POST /api/branding/logo",
    action: "event.update",
    body: BrandLogoBody,
    maxBody: BODY_LIMIT_LOGO,
  },
  // @relation(US-124, scope=range_end)
  {
    method: "delete",
    path: "/v1/branding/logo",
    operationId: "removeWorkspaceLogo",
    summary: "Remove the workspace logo (the leadfair logo shows again)",
    tags: ["branding"],
    console: "DELETE /api/branding/logo",
    action: "event.update",
  },
  {
    method: "put",
    path: "/v1/branding/accent",
    operationId: "putBrandAccent",
    summary: "Set or clear the workspace accent colour (applied per theme only where it passes the contrast checks)",
    tags: ["branding"],
    console: "PUT /api/branding/accent",
    action: "event.update",
    body: BrandAccentBody,
  },
  {
    method: "post",
    path: "/v1/events/{eventId}/branding/logo",
    operationId: "putEventLogo",
    summary: "Set an event's own logo (overrides the workspace logo for this event)",
    description: OWN_EVENTS,
    tags: ["branding"],
    console: "POST /api/events/:id/branding/logo",
    action: "event.update",
    params: P.event,
    body: BrandLogoBody,
    maxBody: BODY_LIMIT_LOGO,
  },
  {
    method: "delete",
    path: "/v1/events/{eventId}/branding/logo",
    operationId: "removeEventLogo",
    summary: "Remove an event's own logo (the workspace logo applies again)",
    tags: ["branding"],
    console: "DELETE /api/events/:id/branding/logo",
    action: "event.update",
    params: P.event,
  },
  {
    method: "put",
    path: "/v1/privacy/analytics-setting",
    operationId: "putAnalyticsSetting",
    summary: "Turn per-person statistics on or off (works-council setting)",
    description: "Only an owner of the workspace; a note is required to switch it on.",
    tags: ["privacy"],
    console: "PUT /api/privacy/analytics-setting",
    action: "privacy.manage",
    body: AnalyticsSettingBody,
  },
];

const CODES: Record<number, string> = {
  401: "unauthenticated",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  410: "gone",
  413: "payload_too_large",
  422: "unprocessable",
  429: "rate_limited",
  501: "not_configured",
  502: "upstream_failed",
  503: "service_unavailable",
};

/** "POST /api/events/:id/clone" + {eventId} -> "/api/events/<id>/clone" (parameters in order) */
export function consolePath(b: Pick<Bridge, "console" | "path">, params: Record<string, unknown> | undefined): string {
  const names = [...b.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
  let i = 0;
  return b.console.split(" ")[1]!.replace(/:\w+/g, () => encodeURIComponent(String(params?.[names[i++]!] ?? "")));
}

async function forward(
  d: V1Deps,
  b: Bridge,
  c: Context,
  p: Principal | undefined,
  params: unknown,
  requestId: string,
): Promise<{ status: number; json: unknown; headers: Headers }> {
  if (!d.app) throw new Error("console bridge needs the app (registerV1)");
  const headers: Record<string, string> = { "x-request-id": requestId };
  for (const k of ["authorization", "x-tenant-id", "accept-language"]) {
    const v = c.req.header(k);
    if (v) headers[k] = v;
  }
  const raw = b.body ? await c.req.text() : "";
  if (raw.length) headers["content-type"] = "application/json";
  // OAuth access tokens exist only on /v1: the console route gets the principal /v1 authenticated
  const oauth = /^Bearer\s+lfat_/i.test(c.req.header("authorization") ?? "");
  const env = {
    incoming: (c.env as { incoming?: unknown } | undefined)?.incoming,
    ...(oauth && p ? { [INPROCESS_PRINCIPAL]: p } : {}),
  };
  const url = consolePath(b, params as Record<string, unknown>) + new URL(c.req.url).search;
  const res = await d.app.request(
    url,
    { method: b.method.toUpperCase(), headers, ...(raw.length ? { body: raw } : {}) },
    env,
  );
  const text = await res.text();
  let json: unknown;
  try {
    json = text.length ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}

function toProblem(status: number, json: unknown, headers: Headers): ApiProblem {
  const err = json && typeof json === "object" ? (json as Record<string, unknown>).error : undefined;
  const msg = (json && typeof json === "object" ? (json as Record<string, unknown>).message : undefined) as
    string | undefined;
  const text = typeof err === "string" ? err : undefined;
  // the schema passed already: what the console route still refuses with 400 is a rule beyond it
  const st = status === 400 ? 422 : status >= 500 && ![501, 502, 503].includes(status) ? 500 : status;
  const code =
    st === 500
      ? "internal_error"
      : text && /^[a-z][a-z0-9_]{2,40}$/.test(text)
        ? text
        : status === 400
          ? "rule_violation"
          : (CODES[st] ?? "error");
  const detail =
    st === 500
      ? "an internal error occurred; quote the request id when you contact support"
      : [text, msg].filter(Boolean).join(": ") || undefined;
  const h: Record<string, string> = {};
  const ra = headers.get("retry-after");
  if (ra) h["retry-after"] = ra;
  return new ApiProblem(st, code, detail, { headers: h });
}

function responsesOf(b: Bridge, idempotent: boolean): Record<number, ResponseSpec> {
  const replay = idempotent ? { headers: ["Idempotent-Replayed"] } : {};
  const r: Record<number, ResponseSpec> = {
    200: { description: "done: the console route's answer", schema: ConsoleResult, ...replay },
    404: { description: "no such resource (or outside the caller's scope)" },
    409: {
      description:
        "the resource is not in a state that allows this, or a request with this Idempotency-Key is in progress",
    },
    410: { description: "gone" },
    422: { description: "a rule beyond the schema (the console's 400), or a reused Idempotency-Key" },
    429: { description: "rate limit exceeded (also the console route's own limits)", headers: ["Retry-After"] },
    501: { description: "not configured on this server" },
    502: { description: "the CRM or the payment provider did not answer as expected" },
    503: { description: "not configured on this server, or busy", headers: ["Retry-After"] },
  };
  if (b.method === "post" || b.method === "put") {
    r[201] = { description: "created: the console route's answer", schema: ConsoleResult, ...replay };
    r[202] = { description: "accepted (queued): the console route's answer", schema: ConsoleResult, ...replay };
  }
  if (b.auth === "identity") r[401] = { description: "not signed in" };
  return r;
}

/** /v1 request bodies are closed: a console schema that strips unknown keys refuses them here */
function closed(t: z.ZodType): z.ZodType {
  if (t instanceof z.ZodObject) return (t.def.catchall ? t : t.strict()) as z.ZodType;
  if (t instanceof z.ZodUnion)
    return z.union(t.options.map((o) => closed(o as z.ZodType)) as [z.ZodType, z.ZodType, ...z.ZodType[]]);
  if (t instanceof z.ZodOptional) return closed(t.unwrap() as z.ZodType).optional();
  return t;
}

export function consoleOps(d: V1Deps): AnyOp[] {
  // the self-hosted edition has no billing routes, so /v1 neither lists nor routes their bridges
  const bridges = consoleBridges().filter((b) => d.edition !== "selfhosted" || !b.tags.includes("billing"));
  return bridges.map((b) => {
    const idempotent = b.method === "post" && Boolean(b.action);
    return defineOp({
      method: b.method,
      path: b.path,
      operationId: b.operationId,
      summary: b.summary,
      description: [
        b.description,
        `The console's \`${b.console}\` behind /v1: same body, same checks.${idempotent ? " An optional `Idempotency-Key` makes a retry safe (a replay answers the first status with `Idempotent-Replayed: true` and `{ replayed: true }`, not the first body)." : ""}`,
      ]
        .filter(Boolean)
        .join(" "),
      tags: b.tags,
      ...(b.action ? { action: b.action } : {}),
      ...(b.alsoRequires ? { alsoRequires: b.alsoRequires } : {}),
      ...(b.auth === "identity" ? { security: "bearer" as const } : {}),
      consoleRoute: b.console,
      ...(b.params ? { params: b.params } : {}),
      ...(b.query ? { query: b.query } : {}),
      ...(b.body ? { body: closed(b.body), rulesAs422: true } : {}),
      ...(b.maxBody ? { maxBody: b.maxBody } : {}),
      ...(idempotent
        ? {
            headers: [
              {
                name: "Idempotency-Key",
                required: false,
                description: "makes a retried request safe: the operation runs once",
                schema: IdempotencyKey,
              },
            ],
          }
        : {}),
      responses: responsesOf(b, idempotent),
      async handler({ c, p, params, body, requestId }) {
        const rawKey = idempotent ? c.req.header("idempotency-key") : undefined;
        const key =
          rawKey === undefined
            ? null
            : IdempotencyKey.safeParse(rawKey).success
              ? rawKey
              : problem(400, "validation_failed", "invalid Idempotency-Key header");
        const scope =
          key && p
            ? {
                principal: p.ref,
                operation: b.operationId,
                key,
                requestHash: requestHash({ params, body: body ?? null }),
              }
            : null;
        const ctx = p ? { tenantId: p.tenantId, actor: p.actor, requestId } : null;
        if (scope && ctx) {
          // a claim whose request never finished (process gone) is released after 5 minutes
          await d.db.command(ctx, (tx) =>
            tx.q(
              "delete from api_idempotency where tenant_id = $1 and principal = $2 and operation = $3 and idem_key = $4 and resource_id is null and created_at < now() - interval '5 minutes'",
              [p!.tenantId, scope.principal, scope.operation, scope.key],
            ),
          );
          const claim = await d.db.command(ctx, (tx) => claimIdempotency(tx, scope));
          if (claim.kind === "replay")
            return new Response(JSON.stringify({ replayed: true }), {
              status: claim.status,
              headers: {
                "content-type": "application/json",
                "cache-control": "no-store",
                "idempotent-replayed": "true",
              },
            });
        }
        let out: Awaited<ReturnType<typeof forward>> | null = null;
        try {
          out = await forward(d, b, c, p, params, requestId);
        } finally {
          if (scope && ctx) {
            const ok = out !== null && out.status >= 200 && out.status < 300;
            const rid =
              out?.json &&
              typeof out.json === "object" &&
              typeof (out.json as { id?: unknown }).id === "string" &&
              /^[0-9a-f-]{36}$/i.test((out.json as { id: string }).id)
                ? (out.json as { id: string }).id
                : randomUUID();
            await d.db.command(ctx, (tx) =>
              ok
                ? completeIdempotency(tx, scope, rid, out!.status)
                : tx
                    .q(
                      "delete from api_idempotency where tenant_id = $1 and principal = $2 and operation = $3 and idem_key = $4",
                      [p!.tenantId, scope.principal, scope.operation, scope.key],
                    )
                    .then(() => undefined),
            );
          }
        }
        if (out.status >= 400) throw toProblem(out.status, out.json, out.headers);
        return new Response(out.json === null ? "null" : JSON.stringify(out.json), {
          status: out.status === 204 ? 200 : out.status,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      },
    });
  });
}
