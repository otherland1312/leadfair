// @relation(US-311, scope=file)
// "Same person?" One suggestion per person pair, combined from leadfair's own evidence
// (person_suggestion: same key, other name; dedupe_local: a scored local contact) and the CRM's
// (dedupe_crm: a scored CRM record). Both records are shown field by field; the reason is built from
// the field rows (the console words it, EN/DE). Whatever is chosen, every conversation stays and is
// written to the CRM as its own activity: "link" joins the person / contact, never a conversation.
import type { Queryable } from "@leadfair/db";

export const COMPARE_FIELDS = ["firstName", "lastName", "company", "email", "phone", "jobTitle", "city"] as const;
export type CompareField = (typeof COMPARE_FIELDS)[number];
export type Side = Partial<Record<CompareField, string>>;

/** CRM / local candidate field names -> contact fields (HubSpot lower-case, Salesforce PascalCase) */
const ALIASES: Record<CompareField, string[]> = {
  firstName: ["firstName", "firstname", "FirstName", "first_name"],
  lastName: ["lastName", "lastname", "LastName", "last_name"],
  company: ["company", "Company", "companyName", "name"],
  email: ["email", "Email"],
  phone: ["phone", "Phone", "mobilephone", "MobilePhone", "mobile"],
  jobTitle: ["jobTitle", "jobtitle", "Title", "title"],
  city: ["city", "City"],
};

export function normaliseSide(fields: Record<string, unknown> | null | undefined): Side {
  const out: Side = {};
  if (!fields) return out;
  for (const f of COMPARE_FIELDS) {
    for (const a of ALIASES[f]) {
      const v = fields[a];
      if (typeof v === "string" && v.trim()) {
        out[f] = v.trim();
        break;
      }
    }
  }
  return out;
}

const norm = (s: string | undefined) =>
  (s ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9@.]+/g, " ")
    .trim();

export interface Row {
  field: CompareField;
  left: string | null;
  right: string | null;
  /** same | different | one side empty */
  match: "same" | "different" | "missing";
}

/** field rows for two records; only fields at least one side has */
export function compareRows(left: Side, right: Side): Row[] {
  const rows: Row[] = [];
  for (const f of COMPARE_FIELDS) {
    const a = left[f] ?? null;
    const b = right[f] ?? null;
    if (a === null && b === null) continue;
    rows.push({
      field: f,
      left: a,
      right: b,
      match: a === null || b === null ? "missing" : norm(a) === norm(b) ? "same" : "different",
    });
  }
  return rows;
}

/**
 * The reason in parts: which groups agree and which differ ("name" = first + last name together).
 * The console turns it into "Same name, different company" / "Gleicher Name, andere Firma".
 */
export function reasonParts(rows: Row[]): { same: string[]; different: string[] } {
  const by = (f: CompareField) => rows.find((r) => r.field === f)?.match;
  const groups: [string, CompareField[]][] = [
    ["name", ["firstName", "lastName"]],
    ["email", ["email"]],
    ["company", ["company"]],
    ["phone", ["phone"]],
  ];
  const same: string[] = [];
  const different: string[] = [];
  for (const [g, fs] of groups) {
    const ms = fs.map(by).filter(Boolean);
    if (!ms.length || ms.includes("missing")) continue;
    if (ms.every((m) => m === "same")) same.push(g);
    else different.push(g);
  }
  return { same, different };
}

export interface Ref {
  kind: "review_item" | "person_suggestion";
  id: string;
  /** review items: dedupe_local | dedupe_crm */
  type?: string;
  /** review items: the candidate (local contact id or CRM record id) */
  candidateId?: string;
}

export interface Suggestion {
  key: string;
  leadId: string;
  eventId: string;
  sources: ("leadfair" | "crm")[];
  left: Side;
  right: Side;
  rows: Row[];
  reason: { same: string[]; different: string[] };
  score: number | null;
  /** the other conversation (leadfair side), when there is one in scope */
  otherLeadId: string | null;
  refs: Ref[];
}

interface ItemIn {
  id: string;
  type: string;
  leadId: string;
  eventId: string;
  contact: Record<string, unknown>;
  candidates: any[];
}

/**
 * Combine review items (as GET /api/review-items returns them for the caller, scoping applied) and the
 * open person suggestions into one suggestion per pair.
 */
export async function sameScopedSuggestions(
  q: Queryable,
  tenantId: string,
  visible: readonly string[] | null,
  eventId: string | null,
  items: ItemIn[],
): Promise<Suggestion[]> {
  // local contact -> persons of its live conversations (anchor for combining)
  const contactIds = [
    ...new Set(
      items
        .filter((i) => i.type === "dedupe_local")
        .flatMap((i) => i.candidates.map((c) => c.contactId as string))
        .filter(Boolean),
    ),
  ];
  const crmIds = [
    ...new Set(
      items
        .filter((i) => i.type === "dedupe_crm")
        .flatMap((i) => i.candidates.map((c) => c.ref?.id as string))
        .filter(Boolean),
    ),
  ];
  const crmToContact = new Map<string, string>();
  if (crmIds.length) {
    for (const r of (
      await q.query(
        "select remote_id, entity_id from crm_entity_link where tenant_id = $1 and entity = 'contact' and remote_id = any($2)",
        [tenantId, crmIds],
      )
    ).rows)
      crmToContact.set(r.remote_id, r.entity_id);
  }
  const allContacts = [...new Set([...contactIds, ...crmToContact.values()])];
  const contactPerson = new Map<string, { personId: string | null; leadId: string }>();
  if (allContacts.length) {
    const rows = (
      await q.query(
        `select distinct on (le.contact_id) le.contact_id, l.person_id, l.id from lead_entity le join lead l on l.tenant_id = le.tenant_id and l.id = le.lead_id
       where le.tenant_id = $1 and le.contact_id = any($2) and l.deleted_at is null and ($3::uuid[] is null or l.event_id = any($3)) order by le.contact_id, l.captured_at`,
        [tenantId, allContacts, visible],
      )
    ).rows;
    for (const r of rows) contactPerson.set(r.contact_id, { personId: r.person_id, leadId: r.id });
  }
  const leadPerson = new Map<string, string | null>();
  const subjectIds = [...new Set(items.map((i) => i.leadId))];
  const ps = (
    await q.query(
      `select s.id, s.lead_id, s.person_id, l.event_id, l.contact, l.person_id as lead_person, p.first_name, p.last_name, p.company, p.emails,
            (select o.id from lead o where o.tenant_id = s.tenant_id and o.person_id = s.person_id and o.deleted_at is null and ($3::uuid[] is null or o.event_id = any($3)) order by o.captured_at limit 1) as other_lead,
            (select count(*)::int from lead o where o.tenant_id = s.tenant_id and o.person_id = s.person_id and o.deleted_at is null and not ($3::uuid[] is null or o.event_id = any($3))) as out_of_scope
     from person_suggestion s join lead l on l.tenant_id = s.tenant_id and l.id = s.lead_id join person p on p.tenant_id = s.tenant_id and p.id = s.person_id
     where s.tenant_id = $1 and s.resolved_at is null and l.deleted_at is null and l.status <> 'discarded' and ($3::uuid[] is null or l.event_id = any($3)) and ($2::uuid is null or l.event_id = $2)
       and (l.person_id is distinct from s.person_id)
     order by s.created_at limit 500`,
      [tenantId, eventId, visible],
    )
  ).rows;
  for (const r of (
    await q.query("select id, person_id from lead where tenant_id = $1 and id = any($2)", [
      tenantId,
      [...subjectIds, ...ps.map((x) => x.lead_id)],
    ])
  ).rows)
    leadPerson.set(r.id, r.person_id);

  const pairKey = (leadId: string, anchor: string) => {
    const me = leadPerson.get(leadId);
    if (anchor.startsWith("person:") && me) return ["person:" + me, anchor].sort().join("|");
    return `${leadId}|${anchor}`;
  };
  const out = new Map<string, Suggestion>();
  const add = (key: string, s: Omit<Suggestion, "key" | "rows" | "reason">) => {
    const cur = out.get(key);
    if (cur) {
      for (const src of s.sources) if (!cur.sources.includes(src)) cur.sources.push(src);
      cur.refs.push(...s.refs);
      for (const f of COMPARE_FIELDS) if (!cur.right[f] && s.right[f]) cur.right[f] = s.right[f];
      cur.score = Math.max(cur.score ?? 0, s.score ?? 0) || cur.score;
      cur.otherLeadId ??= s.otherLeadId;
      cur.rows = compareRows(cur.left, cur.right);
      cur.reason = reasonParts(cur.rows);
      return;
    }
    const rows = compareRows(s.left, s.right);
    out.set(key, { key, ...s, rows, reason: reasonParts(rows) });
  };
  for (const r of ps) {
    if (r.out_of_scope > 0) continue; // the other person's conversations are not all visible to the caller
    const right: Side = {
      ...(r.first_name ? { firstName: r.first_name } : {}),
      ...(r.last_name ? { lastName: r.last_name } : {}),
      ...(r.company ? { company: r.company } : {}),
      ...(r.emails?.[0] ? { email: r.emails[0] } : {}),
    };
    add(pairKey(r.lead_id, `person:${r.person_id}`), {
      leadId: r.lead_id,
      eventId: r.event_id,
      sources: ["leadfair"],
      left: normaliseSide(r.contact),
      right,
      score: null,
      otherLeadId: r.other_lead ?? null,
      refs: [{ kind: "person_suggestion", id: String(r.id) }],
    });
  }
  for (const it of items) {
    for (const c of it.candidates) {
      if (c.erased || c.outOfScope) continue;
      const local = it.type === "dedupe_local" ? (c.contactId as string) : crmToContact.get(c.ref?.id);
      const cp = local ? contactPerson.get(local) : undefined;
      const anchor = cp?.personId ? `person:${cp.personId}` : local ? `contact:${local}` : `crm:${c.ref?.id}`;
      add(pairKey(it.leadId, anchor), {
        leadId: it.leadId,
        eventId: it.eventId,
        sources: [it.type === "dedupe_crm" ? "crm" : "leadfair"],
        left: normaliseSide(it.contact),
        right: normaliseSide(c.fields),
        score: typeof c.score === "number" ? c.score : null,
        otherLeadId: cp?.leadId && cp.leadId !== it.leadId ? cp.leadId : null,
        refs: [
          {
            kind: "review_item",
            id: it.id,
            type: it.type,
            candidateId: (it.type === "dedupe_crm" ? c.ref?.id : c.contactId) as string,
          },
        ],
      });
    }
  }
  return [...out.values()];
}
