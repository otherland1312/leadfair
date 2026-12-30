// @relation(US-346-AC1, US-227, scope=file)
// The record a draft is written from: note log, answers, intention, promises (confirmed tasks,
// ), booth staff names, visitor language, marketing permission (UWG). Read in the caller's tenant context.
import type { Queryable } from "@leadfair/db";
import { visibleQuestions } from "@leadfair/questionnaire-engine";
import * as repo from "../repo.ts";
import { nameFromEmail } from "../office/names.ts";
import { resolveLang } from "./model.ts";
import type { DraftRecord } from "./types.ts";

export interface DraftLead {
  id: string;
  eventId: string;
  capturedByPrincipal: string;
  ownerUserId: string | null;
  erased: boolean;
  deleted: boolean;
  email: string | null;
}

export async function loadLead(q: Queryable, tenantId: string, leadId: string): Promise<DraftLead | null> {
  const l = (
    await q.query(
      "select id, event_id, captured_by_principal, owner_user_id, erased_at, deleted_at, status, contact ->> 'email' as email from lead where tenant_id = $1 and id = $2",
      [tenantId, leadId],
    )
  ).rows[0];
  if (!l) return null;
  return {
    id: l.id,
    eventId: l.event_id,
    capturedByPrincipal: l.captured_by_principal,
    ownerUserId: l.owner_user_id,
    erased: Boolean(l.erased_at),
    deleted: Boolean(l.deleted_at) || l.status === "discarded",
    email: validEmail(l.email),
  };
}

/** the visitor's address for the compose links: one plain address or nothing (no header tricks); the same rule as
 * the console's validRecipient (apps/console/src/drafts/compose.ts): no ? & = # % in it */
export function validEmail(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const e = v.trim();
  return e.length <= 254 && /^[^\s@<>()"',;:\\?&=#%]+@[^\s@<>()"',;:\\?&=#%]+\.[A-Za-z]{2,}$/.test(e) ? e : null;
}

export type MarketingState = "confirmed" | "doi_pending" | "doi_expired" | "doi_declined" | "withdrawn" | "none";
/** why marketing is (not) confirmed: the panel names the double opt-in when that is what is missing */
export async function marketingState(q: Queryable, tenantId: string, leadId: string): Promise<MarketingState> {
  const r = (
    await q.query(
      `select lead_marketing_permission($1, $2) as ok, cr.withdrawn_at, cr.doi_status
         from (select 1) one left join consent_record cr on cr.tenant_id = $1 and cr.lead_id = $2 and cr.purpose = 'marketing_email'`,
      [tenantId, leadId],
    )
  ).rows[0];
  if (r?.ok === true) return "confirmed";
  if (r?.withdrawn_at) return "withdrawn";
  // confirmed but not permitted: the address was suppressed (opt-out) after the confirmation
  if (r?.doi_status === "confirmed") return "withdrawn";
  if (r?.doi_status === "pending" || r?.doi_status === "held") return "doi_pending";
  // booth consent given, but the double opt-in mail expired or the visitor declined it
  if (r?.doi_status === "expired") return "doi_expired";
  if (r?.doi_status === "declined") return "doi_declined";
  return "none";
}

/** mail domains shared by many people: an address there is not the workspace's own */
const PUBLIC_MAIL = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "yahoo.com",
  "icloud.com",
  "gmx.de",
  "gmx.net",
  "web.de",
  "t-online.de",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "mail.de",
  "freenet.de",
]);

const personName = (display: string | null | undefined, email: string | null | undefined) =>
  (display?.trim() || (email ? nameFromEmail(email) : "")).slice(0, 200);

const CHOICE = new Set(["single", "multi", "boolean"]);

function answerText(v: unknown): string {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (Array.isArray(v)) return v.map(String).join(", ");
  return String(v);
}

export async function loadRecord(
  q: Queryable,
  tenantId: string,
  leadId: string,
  senderUserId: string | null,
  senderLabel: string,
): Promise<DraftRecord> {
  const l = (
    await q.query(
      `select l.contact, l.answers, l.intention, l.visitor_language, l.locale, l.consent ->> 'language' as consent_lang, l.event_id,
              cu.display_name as cap_name, cu.email as cap_email, ou.display_name as owner_name, ou.email as owner_email,
              e.name as event_name, e.materials, t.name as tenant_name, lead_marketing_permission(l.tenant_id, l.id) as mkt
         from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id join tenant t on t.id = l.tenant_id
         left join app_user cu on l.captured_by_principal = 'user:' || cu.id::text
         left join app_user ou on ou.id = l.owner_user_id
        where l.tenant_id = $1 and l.id = $2`,
      [tenantId, leadId],
    )
  ).rows[0];
  // team notes only: an owner-only note never reaches the model, not even the sender's
  const notes = (
    await q.query(
      `select n.id, n.author_label, n.author_user_id, u.display_name as author_name, u.email as author_email, n.body from note_entry n left join app_user u on u.id = n.author_user_id
        where n.tenant_id = $1 and n.lead_id = $2 and n.deleted_at is null and n.body <> '' and n.visibility = 'team' order by n.hlc, n.id`,
      [tenantId, leadId],
    )
  ).rows;
  const tasks = (
    await q.query(
      "select text, due_on, note_id from lead_task where tenant_id = $1 and lead_id = $2 order by created_at",
      [tenantId, leadId],
    )
  ).rows;
  const sender = senderUserId
    ? (await q.query("select display_name, email from app_user where id = $1", [senderUserId])).rows[0]
    : null;
  const members = (
    await q.query(
      "select u.display_name, u.email from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 limit 1000",
      [tenantId],
    )
  ).rows;
  const contact = (l.contact ?? {}) as Record<string, string | undefined>;
  const qn = (await repo.getEvent(q, tenantId, l.event_id))?.questionnaire ?? null;
  // an answer is staff-chosen when it is an option of a choice question (the workspace's words); free text and numbers
  // are the visitor's (context only)
  const answers = (qn ? visibleQuestions(qn, l.answers ?? {}) : [])
    .map((x: any) => {
      const v = (l.answers ?? {})[x.id];
      const options = Array.isArray(x.options) ? x.options.map(String) : [];
      const chosen =
        CHOICE.has(x.type) &&
        (x.type === "boolean"
          ? typeof v === "boolean"
          : (Array.isArray(v) ? v : [v]).every((o) => options.includes(String(o))));
      return {
        question: String(x.label),
        answer: answerText(v),
        source: chosen ? ("staff" as const) : ("visitor" as const),
      };
    })
    .filter((a) => a.answer !== "");
  const senderName = personName(sender?.display_name, sender?.email) || senderLabel;
  // staff names come from people only: the sender, the capturing user, the owning user and note authors who
  // are users; never a device key's or an API key's label ("booth-1", "Pixel Stand 3")
  const staff = [
    ...new Set(
      [
        senderName,
        l.cap_name || l.cap_email ? personName(l.cap_name, l.cap_email) : "",
        l.owner_name || l.owner_email ? personName(l.owner_name, l.owner_email) : "",
        ...notes
          .filter((n) => n.author_user_id)
          .map((n) => personName(n.author_name, n.author_email) || String(n.author_label ?? "")),
      ]
        .map((s) => s.trim())
        .filter((s) => s && !s.includes("@")),
    ),
  ];
  const lower = new Set(staff.map((s) => s.toLowerCase()));
  const otherPeople = members
    .map((m) => personName(m.display_name, m.email))
    .filter((n) => n && !lower.has(n.toLowerCase()));
  return {
    visitor: {
      firstName: contact.firstName,
      lastName: contact.lastName,
      company: contact.company,
      jobTitle: contact.jobTitle,
    },
    language: resolveLang(l.visitor_language, l.consent_lang, l.locale),
    ownCompany: String(l.tenant_name ?? ""),
    eventName: String(l.event_name ?? ""),
    sender: senderName,
    staff,
    otherPeople,
    notes: notes.map((n) => ({
      id: String(n.id),
      author: n.author_user_id ? String(n.author_label ?? "") : "",
      text: String(n.body),
    })),
    answers,
    intention: l.intention ?? null,
    promises: tasks.map((t) => ({
      noteId: t.note_id ? String(t.note_id) : null,
      text: String(t.text),
      dueOn: t.due_on
        ? t.due_on instanceof Date
          ? t.due_on.toISOString().slice(0, 10)
          : String(t.due_on).slice(0, 10)
        : null,
    })),
    marketing: l.mkt === true ? "confirmed" : "requested_only",
    materials: Array.isArray(l.materials) ? l.materials.map(String) : [],
    ownDomains: [
      ...new Set(
        members
          .map((m) =>
            String(m.email ?? "")
              .split("@")[1]
              ?.toLowerCase(),
          )
          .filter((d): d is string => Boolean(d) && !PUBLIC_MAIL.has(d!)),
      ),
    ],
  };
}
