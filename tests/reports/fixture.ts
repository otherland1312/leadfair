// @relation(US-352, scope=file)
// Fixture event with a HAND CALCULATION (the report must equal the hand calculation on the
// fixture event). The expected numbers below were worked out by hand from the table, not by running the code.
// Used by the int tests (tests/reports/report.int.test.ts) and the console E2E (tests/console/report.spec.ts).
//
//  #  name            company         type        rating  e-mail DOI  intention  promises (open/done)  CRM
//  1  Anna Albers     Albers GmbH     customer    hot     yes    yes  yes        1 / 0                 synced
//  2  Bernd Brandt    Brandt AG       prospect    hot     yes    no   yes        0 / 1                 synced
//  3  Clara Claus     Claus KG        prospect    hot     yes    yes  no         0 / 0                 error
//  4  Dieter Dorn     Dorn Technik    prospect    warm    yes    yes  yes        1 / 1                 synced
//  5  Eva Engel       Engel Systems   customer    warm    yes    no   yes        0 / 0                 synced
//  6  Frank Fuchs     Fuchs Logistik  prospect    warm    no     no   yes        0 / 0                 pending
//  7  Gina Graf       Graf Bau        prospect    cold    yes    no   no         0 / 0                 synced
//  8  Hans Hahn       Hahn Metall     prospect    cold    yes    yes  yes        1 / 0                 synced
//  9  Ines Iske       (none)          prospect    —       yes    no   no         0 / 0                 synced
// 10  Jonas Jäger     Jäger Söhne     customer    hot     yes    no   yes        0 / 0                 review
// 11  Karl Kühn       Wettbewerb AG   competitor  hot     yes    -    -          0 / 0                 -
// 12  Lena Lorenz     Presse Verlag   press       —       yes    -    -          0 / 1                 -
// 13  Mia Moser       Uni Hannover    applicant   —       yes    -    -          0 / 0                 -
// 14  Nina Neu        Neu GmbH        (unset)     warm    yes    no   yes        0 / 0                 synced
//  x  Otto Ohne       Ohne AG         prospect    hot     discarded                                       -> not counted
//  y  Paul Plan       Plan GmbH       prospect    hot     not completed (draft)                           -> not counted
//
// Cost: stand space 8,000.00 + stand construction 9,500.00 + travel and hotel 2,750.50 + staff 1,800.00 + other 949.50
//       = 23,000.00 EUR (2,300,000 cents).
// Hand calculation:
//   conversations 14; by type: customer 3 (1, 5, 10), prospect 8 (2, 3, 4, 6, 7, 8, 9, 14 - unset counts as prospect),
//     competitor 1, applicant 1, press 1, other 0
//   leads (customer + prospect) 11; hot 4 (1, 2, 3, 10), warm 4 (4, 5, 6, 14), cold 2 (7, 8), not rated 1 (9)
//   cost per lead 2,300,000 / 11 = 209,090.9 -> 209,091 cents = 2,090.91 EUR
//   cost per top-level (hot) lead 2,300,000 / 4 = 575,000 cents = 5,750.00 EUR
//   quality of 11 leads: e-mail 10 (all but 6) = 90.9 % -> 91 %; DOI 4 (1, 3, 4, 8) = 36.4 % -> 36 %;
//     intention 8 (1, 2, 4, 5, 6, 8, 10, 14) = 72.7 % -> 73 %; >= 1 promise 4 (1, 2, 4, 8) = 36 %;
//     in the CRM without error 8 (1, 2, 4, 5, 7, 8, 9, 14) = 72.7 % -> 73 %
//   promises over all 14 conversations: open 3 (1, 4, 8), done 3 (2, 4, 12)
//   top conversations, customers first, then by name: Albers GmbH, Jäger Söhne, Brandt AG, Claus KG
import { randomUUID } from "node:crypto";

export interface FixtureConversation {
  first: string;
  last: string;
  company: string | null;
  type: string | null;
  rating: string | null;
  score?: number | null;
  email: boolean;
  doi: boolean;
  intention: boolean;
  open: number;
  done: number;
  crm: "synced" | "error" | "pending" | "review" | null;
  status?: "discarded" | "draft";
}

const c = (
  first: string,
  last: string,
  company: string | null,
  type: string | null,
  rating: string | null,
  email: boolean,
  doi: boolean,
  intention: boolean,
  open: number,
  done: number,
  crm: FixtureConversation["crm"],
  status?: FixtureConversation["status"],
): FixtureConversation => ({
  first,
  last,
  company,
  type,
  rating,
  email,
  doi,
  intention,
  open,
  done,
  crm,
  ...(status ? { status } : {}),
});

export const FIXTURE: FixtureConversation[] = [
  c("Anna", "Albers", "Albers GmbH", "customer", "hot", true, true, true, 1, 0, "synced"),
  c("Bernd", "Brandt", "Brandt AG", "prospect", "hot", true, false, true, 0, 1, "synced"),
  c("Clara", "Claus", "Claus KG", "prospect", "hot", true, true, false, 0, 0, "error"),
  c("Dieter", "Dorn", "Dorn Technik", "prospect", "warm", true, true, true, 1, 1, "synced"),
  c("Eva", "Engel", "Engel Systems", "customer", "warm", true, false, true, 0, 0, "synced"),
  c("Frank", "Fuchs", "Fuchs Logistik", "prospect", "warm", false, false, true, 0, 0, "pending"),
  c("Gina", "Graf", "Graf Bau", "prospect", "cold", true, false, false, 0, 0, "synced"),
  c("Hans", "Hahn", "Hahn Metall", "prospect", "cold", true, true, true, 1, 0, "synced"),
  c("Ines", "Iske", null, "prospect", null, true, false, false, 0, 0, "synced"),
  c("Jonas", "Jäger", "Jäger Söhne", "customer", "hot", true, false, true, 0, 0, "review"),
  c("Karl", "Kühn", "Wettbewerb AG", "competitor", "hot", true, false, false, 0, 0, null),
  c("Lena", "Lorenz", "Presse Verlag", "press", null, true, false, false, 0, 1, null),
  c("Mia", "Moser", "Uni Hannover", "applicant", null, true, false, false, 0, 0, null),
  c("Nina", "Neu", "Neu GmbH", null, "warm", true, false, true, 0, 0, "synced"),
  c("Otto", "Ohne", "Ohne AG", "prospect", "hot", true, true, true, 1, 0, "synced", "discarded"),
  c("Paul", "Plan", "Plan GmbH", "prospect", "hot", true, true, true, 0, 0, null, "draft"),
];

export const FIXTURE_COST = {
  lines: { standSpace: 8000, standBuild: 9500, travel: 2750.5, staff: 1800, other: 949.5 },
};

/** The hand calculation above, as numbers. */
export const HAND = {
  conversations: 14,
  byType: { customer: 3, prospect: 8, competitor: 1, applicant: 1, press: 1, other: 0 },
  leads: 11,
  split: { hot: 4, warm: 4, cold: 2, none: 1 },
  top: 4,
  totalCents: 2_300_000,
  perLeadCents: 209_091,
  perTopLeadCents: 575_000,
  quality: { email: [10, 91], doi: [4, 36], intention: [8, 73], promise: [4, 36], crm: [8, 73] },
  promises: { open: 3, done: 3 },
  topCompanies: ["Albers GmbH", "Jäger Söhne", "Brandt AG", "Claus KG"],
  /** the same figures as the German PDF / page print them */
  de: {
    perLead: "2.090,91 €",
    perTop: "5.750,00 €",
    total: "23.000 €",
    leads: "11",
    top: "4",
    email: "91 %",
    doi: "36 %",
    intention: "73 %",
    promise: "36 %",
    crm: "73 %",
  },
  en: {
    perLead: "€2,090.91",
    perTop: "€5,750.00",
    total: "€23,000",
    leads: "11",
    top: "4",
    email: "91%",
    doi: "36%",
    intention: "73%",
    promise: "36%",
    crm: "73%",
  },
} as const;

/** a SQL runner in the tenant's RLS context (owner role) */
export type Sql = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

export function fixtureLead(eventId: string, x: FixtureConversation) {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    eventId,
    source: "manual",
    contact: {
      firstName: x.first,
      lastName: x.last,
      ...(x.email
        ? {
            email: `${x.first.toLowerCase()}.${x.last.toLowerCase().replace(/ä/g, "ae").replace(/ü/g, "ue")}@fixture.example`,
          }
        : {}),
      ...(x.company ? { company: x.company } : {}),
    },
    answers: { interest: ["Drives"] },
    consent: { marketingEmail: x.doi, capturedAt: now, noticeVersion: "v1" },
    capturedBy: "booth1",
    capturedAt: now,
    completedAt: now,
  };
}

/** Create the fixture conversations through the capture API (`put`). Returns the lead ids in FIXTURE order. */
export async function createFixture(
  eventId: string,
  put: (lead: ReturnType<typeof fixtureLead>) => Promise<void>,
  rows: FixtureConversation[] = FIXTURE,
): Promise<string[]> {
  const ids: string[] = [];
  for (const x of rows) {
    const l = fixtureLead(eventId, x);
    await put(l);
    ids.push(l.id);
  }
  return ids;
}

/**
 * Set what the phone or later steps set (contact type, rating, intention, score, DOI, promises, CRM state, discarded /
 * draft) with SQL. Idempotent: run it again after background jobs (CRM push of a dev server) touched the rows.
 */
export async function applyFixture(ids: string[], sql: Sql, rows: FixtureConversation[] = FIXTURE): Promise<void> {
  for (const [i, x] of rows.entries()) {
    const id = ids[i]!;
    await sql(
      `update lead set contact_type = $2, rating = $3, intention = $4, score = case when $7 then $5::int else score end,
         status = case when $6::text = 'discarded' then 'discarded' else status end,
         completed_at = case when $6::text = 'draft' then null else completed_at end
       where id = $1`,
      [id, x.type, x.rating, x.intention ? "Offer" : null, x.score ?? null, x.status ?? null, x.score !== undefined],
    );
    if (x.doi) {
      const n = await sql(
        "update consent_record set doi_status = 'confirmed', doi_confirmed_at = now(), withdrawn_at = null where lead_id = $1 and purpose = 'marketing_email' returning id",
        [id],
      );
      if (!n.rows.length) throw new Error(`fixture: no marketing consent record for ${x.first} ${x.last}`);
    } else
      await sql(
        "update consent_record set doi_status = 'pending', doi_confirmed_at = null where lead_id = $1 and doi_status = 'confirmed'",
        [id],
      );
    await sql("delete from lead_task where lead_id = $1", [id]);
    for (let k = 0; k < x.open; k++)
      await sql(
        "insert into lead_task (tenant_id, lead_id, text, created_by) select tenant_id, id, 'Send offer', 'user:fixture' from lead where id = $1",
        [id],
      );
    for (let k = 0; k < x.done; k++)
      await sql(
        "insert into lead_task (tenant_id, lead_id, text, created_by, done_at) select tenant_id, id, 'Call back', 'user:fixture', now() from lead where id = $1",
        [id],
      );
    if (x.crm)
      await sql(
        `insert into lead_sync (tenant_id, lead_id, target, status) select tenant_id, id, 'crm', $2 from lead where id = $1
         on conflict (tenant_id, lead_id, target) do update set status = excluded.status`,
        [id, x.crm],
      );
    else await sql("delete from lead_sync where lead_id = $1 and target = 'crm'", [id]);
  }
}

export async function seedFixture(
  eventId: string,
  put: (lead: ReturnType<typeof fixtureLead>) => Promise<void>,
  sql: Sql,
  rows: FixtureConversation[] = FIXTURE,
): Promise<string[]> {
  const ids = await createFixture(eventId, put, rows);
  await applyFixture(ids, sql, rows);
  return ids;
}

/** the fixture event's dates: closed (ended before today) */
export const FIXTURE_DATES = { startsOn: "2026-11-17", endsOn: "2026-11-20" };
