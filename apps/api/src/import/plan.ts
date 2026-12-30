// @relation(US-316-AC1, scope=file)
// Organiser import: dry-run and apply (AC2). One rule set for both, so the preview says
// exactly what the import does. Matching uses the person rules in the database, not a copy of them:
// the keys come from `_lc_person_keys` (role / shared addresses such as info@ are never
// keys, badge keys are per event, blocked addresses are gone from person_key) and a key links only when
// `_lc_names_compatible` says the names do not contradict each other.
//   matched    a badge key (or the event's badge pattern) of the row belongs to a person with a
//              conversation at this event and the names are compatible; else the same for the e-mail
//              key ("by e-mail"); else the row equals a row an earlier import of this event brought in
//              (row fingerprint). Empty contact fields are filled (complement only).
//   created    a visitor our team did not scan (only with "add visitors we did not scan"), or a scanned
//              badge whose names contradict (then the person trigger files a duplicate-review suggestion)
//   duplicate  the same badge ID as a row above, or (rows without badge IDs) the same e-mail key with
//              compatible names; rows with different badge IDs are never duplicates
//   error      no badge ID, no name and no e-mail: nothing to match or create
//   skipped    an unscanned visitor while "add visitors we did not scan" is off (the default, Art. 25)
// Undo (within the undo window): created conversations are removed before their CRM push runs, unless
// someone worked on them since (version or note): those are kept and detached; filled conversations get
// their earlier values back unless someone changed them since. Values already in the CRM stay there.
import { createHash, randomUUID } from "node:crypto";
import type { Queryable, Tx } from "@leadfair/db";
import { Lead, type ContactFields } from "@leadfair/domain";
import { decodeBadgeGuarded } from "@leadfair/badge";
import { validate } from "@leadfair/questionnaire-engine";
import type { JobRunner } from "@leadfair/jobs";
import { JOB_CRM_PUSH, enqueueSync, requeueAfterEdit } from "../jobs/pipeline.ts";
import { getLead, getSync, setSync, writeLead, type EventRow } from "../repo.ts";
import { providerStamp } from "../sync/clock.ts";
import { stampServerWrite } from "../sync/server-writes.ts";
import { loadBadgeConfig } from "../sync/badge.ts";
import { rowValues, type Mapping, type RowValues } from "./columns.ts";

export type Outcome = "matched" | "created" | "duplicate" | "error" | "skipped";

export interface PlannedRow {
  n: number;
  outcome: Outcome;
  /** machine reason: "code", "code:param", several joined by "|" (the console words them; the CSV spells them out) */
  reason: string | null;
  leadIds: string[];
  /** contact fields the import fills (matched) or sets (created) */
  fields: string[];
  name: string;
  company: string;
  badgeId: string | null;
  /** duplicate: the row this one repeats */
  dupOf?: number;
  /** matched: how ("badge", "email", "earlier_import") */
  via?: "badge" | "email" | "earlier_import";
}

export interface ImportOptions {
  /** create conversations for visitors our team did not scan (default off: data minimisation) */
  createUnmatched: boolean;
}

/** Test seam: the undo window (default 15 minutes). */
export const importRuntime = { undoWindowMs: 15 * 60_000 };

interface Existing {
  id: string;
  contact: Record<string, string>;
  fieldHlc: Record<string, string>;
  capturedAt: string;
}

const FILLABLE = [
  "firstName",
  "lastName",
  "email",
  "company",
  "jobTitle",
  "phone",
  "mobile",
  "website",
  "street",
  "city",
  "zip",
  "country",
] as const;

/** Stable identity of a row across files and column orders: normalised values, not cells. */
export function fingerprint(v: RowValues): string {
  const n = (x: string | null | undefined) => (x ?? "").normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  return createHash("sha256")
    .update(
      JSON.stringify([
        n(v.badgeId),
        n(v.contact.firstName),
        n(v.contact.lastName),
        n(v.contact.email),
        n(v.contact.company),
      ]),
    )
    .digest("hex");
}

interface Hit {
  lead: Existing;
  compatible: boolean;
  name: string | null;
}

/** The person keys and name rule for every row, in two queries; plus the badge-pattern and fingerprint matches. */
async function index(q: Queryable, tenantId: string, eventId: string, rows: { n: number; v: RowValues; fp: string }[]) {
  const input = rows.map((r) => ({
    n: r.n,
    email: r.v.contact.email ?? null,
    badge: r.v.badgeId,
    f: r.v.contact.firstName ?? null,
    l: r.v.contact.lastName ?? null,
  }));
  const keyRows = (
    await q.query(
      `with r as (select * from jsonb_to_recordset($3::jsonb) as r(n int, email text, badge text, f text, l text))
       select r.n, k.kind, k.key, pk.person_id, _lc_names_compatible(r.f, r.l, p.first_name, p.last_name) as compatible,
              nullif(concat_ws(' ', p.first_name, p.last_name), '') as pname
       from r cross join lateral _lc_person_keys($1::uuid, $2::uuid, case when r.badge is not null then 'badge' else 'manual' end, jsonb_build_object('email', r.email), r.badge) k
       left join person_key pk on pk.tenant_id = $1 and pk.key = k.key
       left join person p on p.tenant_id = $1 and p.id = pk.person_id`,
      [tenantId, eventId, JSON.stringify(input)],
    )
  ).rows as {
    n: number;
    kind: "email" | "badge";
    key: string;
    person_id: string | null;
    compatible: boolean | null;
    pname: string | null;
  }[];
  const persons = [...new Set(keyRows.map((k) => k.person_id).filter(Boolean))] as string[];
  const leads = (
    await q.query(
      "select id, person_id, source, raw_qr, contact, field_hlc, captured_at from lead where tenant_id = $1 and event_id = $2 and deleted_at is null and erased_at is null and (person_id = any($3::uuid[]) or source = 'badge') order by captured_at, id",
      [tenantId, eventId, persons],
    )
  ).rows;
  const ex = (r: any): Existing => ({
    id: r.id,
    contact: r.contact ?? {},
    fieldHlc: r.field_hlc ?? {},
    capturedAt: new Date(r.captured_at).toISOString(),
  });
  const byPerson = new Map<string, Existing[]>();
  for (const r of leads) if (r.person_id) byPerson.set(r.person_id, [...(byPerson.get(r.person_id) ?? []), ex(r)]);
  const hitsOf = (n: number, kind: "email" | "badge"): Hit[] =>
    keyRows
      .filter((k) => k.n === n && k.kind === kind && k.person_id)
      .flatMap((k) =>
        (byPerson.get(k.person_id!) ?? []).map((lead) => ({ lead, compatible: Boolean(k.compatible), name: k.pname })),
      );
  const emailKey = new Map(keyRows.filter((k) => k.kind === "email").map((k) => [k.n, k.key]));
  // the event's badge patterns: a code like "LS:100234" matches the export's "100234"
  // (names checked by the person name rule)
  const cfg = await loadBadgeConfig(q, tenantId, eventId);
  const byDecoded = new Map<string, any[]>();
  if (cfg?.patterns.length) {
    for (const r of leads) {
      if (r.source !== "badge" || typeof r.raw_qr !== "string") continue;
      try {
        const d = decodeBadgeGuarded(r.raw_qr.trim(), cfg.patterns);
        if (d.kind === "badge_id")
          byDecoded.set(d.id.replace(/\s+/g, ""), [...(byDecoded.get(d.id.replace(/\s+/g, "")) ?? []), r]);
      } catch {
        /* a slow or broken pattern: the person badge key still matches the raw code */
      }
    }
  }
  const decodedPairs = rows.flatMap((r) =>
    r.v.badgeId
      ? (byDecoded.get(r.v.badgeId) ?? []).map((l) => ({
          n: r.n,
          id: l.id,
          f: r.v.contact.firstName ?? null,
          l: r.v.contact.lastName ?? null,
          lf: l.contact?.firstName ?? null,
          ll: l.contact?.lastName ?? null,
        }))
      : [],
  );
  const decodedOk = decodedPairs.length
    ? (
        await q.query(
          "select x.n, x.id, _lc_names_compatible(x.f, x.l, x.lf, x.ll) as ok from jsonb_to_recordset($1::jsonb) as x(n int, id uuid, f text, l text, lf text, ll text)",
          [JSON.stringify(decodedPairs)],
        )
      ).rows
    : [];
  const decodedHits = (n: number): Hit[] =>
    decodedOk
      .filter((d) => d.n === n)
      .map((d) => {
        const r = leads.find((l) => l.id === d.id);
        return {
          lead: ex(r),
          compatible: Boolean(d.ok),
          name: [r.contact?.firstName, r.contact?.lastName].filter(Boolean).join(" ") || null,
        };
      });
  // rows an earlier import of this event brought in (same normalised values), still live
  const fps = (
    await q.query(
      `select r.fingerprint, r.lead_id, l.contact, l.field_hlc, l.captured_at from import_row r join import_job j on j.tenant_id = r.tenant_id and j.id = r.job_id
       join lead l on l.tenant_id = r.tenant_id and l.id = r.lead_id and l.deleted_at is null and l.erased_at is null
       where r.tenant_id = $1 and j.event_id = $2 and j.status = 'imported' and not r.undone and r.outcome in ('created', 'matched') and r.fingerprint = any($3::text[])`,
      [tenantId, eventId, [...new Set(rows.map((r) => r.fp))]],
    )
  ).rows;
  const byFp = new Map<string, Existing>();
  for (const r of fps)
    byFp.set(r.fingerprint, {
      id: r.lead_id,
      contact: r.contact ?? {},
      fieldHlc: r.field_hlc ?? {},
      capturedAt: new Date(r.captured_at).toISOString(),
    });
  // in-file e-mail duplicates (rows without badge IDs): same person e-mail key AND compatible names
  const noBadge = rows.filter((r) => !r.v.badgeId && emailKey.has(r.n));
  const pairs = noBadge.flatMap((b, i) =>
    noBadge
      .slice(0, i)
      .filter((a) => emailKey.get(a.n) === emailKey.get(b.n))
      .map((a) => ({
        a: a.n,
        b: b.n,
        fa: a.v.contact.firstName ?? null,
        la: a.v.contact.lastName ?? null,
        fb: b.v.contact.firstName ?? null,
        lb: b.v.contact.lastName ?? null,
      })),
  );
  const pairOk = pairs.length
    ? (
        await q.query(
          "select x.a, x.b, _lc_names_compatible(x.fa, x.la, x.fb, x.lb) as ok from jsonb_to_recordset($1::jsonb) as x(a int, b int, fa text, la text, fb text, lb text)",
          [JSON.stringify(pairs)],
        )
      ).rows
    : [];
  const emailDupOf = new Map<number, number>();
  for (const p of pairOk) if (p.ok && !emailDupOf.has(p.b)) emailDupOf.set(p.b, p.a);
  return {
    badgeHits: (n: number) => [...hitsOf(n, "badge"), ...decodedHits(n)],
    emailHits: (n: number) => hitsOf(n, "email"),
    byFp,
    emailDupOf,
  };
}

const fillFor = (e: Existing, v: ContactFields) =>
  FILLABLE.filter((k) => v[k] && !e.contact[k] && !e.fieldHlc[`contact.${k}`]);
const uniq = (hs: Existing[]) => [...new Map(hs.map((h) => [h.id, h])).values()];

/** The plan for every row; reads only (dry-run and the first half of apply use it). */
export async function planRows(
  q: Queryable,
  tenantId: string,
  eventId: string,
  headers: string[],
  rows: { n: number; cells: string[] }[],
  mapping: Mapping,
  opts: ImportOptions,
): Promise<{ plan: PlannedRow[]; values: Map<number, RowValues> }> {
  const values = new Map<number, RowValues>();
  const prepared = rows.map((r) => {
    const v = rowValues(headers, r.cells, mapping);
    values.set(r.n, v);
    return { n: r.n, v, fp: fingerprint(v) };
  });
  const ix = await index(q, tenantId, eventId, prepared);
  const seenBadge = new Map<string, number>();
  const plan: PlannedRow[] = [];
  for (const { n, v, fp } of prepared) {
    const name = [v.contact.firstName, v.contact.lastName].filter(Boolean).join(" ");
    const base = { n, name, company: v.contact.company ?? "", badgeId: v.badgeId };
    const note = v.badEmail ? "bad_email" : null;
    if (!v.badgeId && !name && !v.contact.email) {
      plan.push({
        ...base,
        outcome: "error",
        reason: v.badEmail ? "bad_email_only" : "no_identity",
        leadIds: [],
        fields: [],
      });
      continue;
    }
    // in-file duplicates: a badge ID beats an e-mail; different badge IDs are never the same visitor
    const dup = v.badgeId ? seenBadge.get(v.badgeId) : ix.emailDupOf.get(n);
    if (dup) {
      plan.push({
        ...base,
        outcome: "duplicate",
        reason: `${v.badgeId ? "same_badge_as_row" : "same_email_as_row"}:${dup}`,
        leadIds: [],
        fields: [],
        dupOf: dup,
      });
      continue;
    }
    if (v.badgeId) seenBadge.set(v.badgeId, n);
    const matched = (hits: Existing[], via: PlannedRow["via"], extra: string | null) => {
      const fields = [...new Set(hits.flatMap((e) => fillFor(e, v.contact)))];
      plan.push({
        ...base,
        outcome: "matched",
        via,
        reason:
          [
            via === "email" ? "by_email" : via === "earlier_import" ? "earlier_import" : null,
            fields.length ? note : "nothing_new",
            extra,
          ]
            .filter(Boolean)
            .join("|") || null,
        leadIds: hits.map((e) => e.id),
        fields,
      });
    };
    const badge = ix.badgeHits(n);
    const badgeOk = uniq(badge.filter((h) => h.compatible).map((h) => h.lead));
    if (badgeOk.length) {
      matched(badgeOk, "badge", null);
      continue;
    }
    if (badge.length) {
      // our team scanned this badge, but the names contradict: a conversation of its own;
      // the database files the review suggestion
      plan.push({
        ...base,
        outcome: "created",
        reason: [`name_conflict:${badge[0]!.name ?? ""}`, note].filter(Boolean).join("|"),
        leadIds: [],
        fields: Object.keys(v.contact),
      });
      continue;
    }
    const earlier = ix.byFp.get(fp);
    if (earlier) {
      matched([earlier], "earlier_import", null);
      continue;
    }
    const mail = uniq(
      ix
        .emailHits(n)
        .filter((h) => h.compatible)
        .map((h) => h.lead),
    );
    if (mail.length) {
      matched(mail, "email", null);
      continue;
    }
    if (!opts.createUnmatched) {
      plan.push({ ...base, outcome: "skipped", reason: "not_scanned", leadIds: [], fields: [] });
      continue;
    }
    plan.push({ ...base, outcome: "created", reason: note, leadIds: [], fields: Object.keys(v.contact) });
  }
  return { plan, values };
}

export interface Summary {
  rows: number;
  matched: number;
  created: number;
  duplicate: number;
  error: number;
  skipped: number;
  /** matched rows that fill at least one field */
  filled: number;
  /** matched rows that matched by e-mail only (check them) */
  matchedByEmail: number;
  // @relation(US-211, scope=range_start)
  /** created conversations without answers to the required questions (imported as minimum leads) */
  withoutAnswers: number;
  // @relation(US-211, scope=range_end)
  /** scanned badges whose names contradict the export (a conversation of its own + a review suggestion) */
  nameConflicts: number;
}

export function summarise(plan: readonly PlannedRow[]): Summary {
  const s: Summary = {
    rows: plan.length,
    matched: 0,
    created: 0,
    duplicate: 0,
    error: 0,
    skipped: 0,
    filled: 0,
    matchedByEmail: 0,
    withoutAnswers: 0,
    nameConflicts: 0,
  };
  for (const p of plan) {
    s[p.outcome]++;
    const codes = (p.reason ?? "").split("|").map((c) => c.split(":")[0]);
    if (p.outcome === "matched" && p.fields.length) s.filled++;
    if (p.via === "email") s.matchedByEmail++;
    if (codes.includes("without_answers")) s.withoutAnswers++;
    if (codes.includes("name_conflict")) s.nameConflicts++;
  }
  return s;
}

/** Queue the CRM push of a conversation for later (the end of the undo window). */
async function delayedPush(jobs: JobRunner, tx: Tx, leadId: string, traceId: string, runAt: Date) {
  const key = `lead:${tx.ctx.tenantId}:${leadId}`;
  await tx.q(
    "insert into sync_latency (tenant_id, lead_id, ready_at) values ($1, $2, $3) on conflict (tenant_id, lead_id) do nothing",
    [tx.ctx.tenantId, leadId, runAt],
  );
  await jobs.enqueue(
    tx.client,
    JOB_CRM_PUSH,
    { tenantId: tx.ctx.tenantId, leadId, traceId },
    { jobKey: key, queue: key, runAt },
  );
}

/** A filled, completed conversation goes to the CRM again (same record when it is there already). */
async function repush(jobs: JobRunner, tx: Tx, leadId: string, changed: string[]) {
  const row = await getLead(tx.client, tx.ctx.tenantId, leadId);
  if (!row?.lead.completedAt) return;
  const s = await getSync(tx.client, tx.ctx.tenantId, leadId);
  if (s.status === "synced") return void (await requeueAfterEdit(jobs, tx, row.lead, row.traceId, changed));
  if (s.status === "review") return;
  await setSync(tx, leadId, { status: "pending" });
  await enqueueSync(jobs, tx, row.lead, row.traceId);
}

/**
 * Apply the plan inside the caller's transaction. Returns the applied rows (the plan computed under the
 * event lock, so a capture between dry-run and import is taken into account).
 */
export async function applyImport(
  jobs: JobRunner,
  tx: Tx,
  a: {
    jobId: string;
    ev: EventRow;
    organiser: string;
    headers: string[];
    rows: { n: number; cells: string[] }[];
    mapping: Mapping;
    opts: ImportOptions;
    principalRef: string;
    traceId: string;
  },
): Promise<{ plan: PlannedRow[]; undoUntil: Date }> {
  const t = tx.ctx.tenantId;
  // one import per event at a time: two imports of the same file never create a visitor twice
  await tx.q("select pg_advisory_xact_lock(hashtextextended($1, 770771))", [`${t}:import:${a.ev.id}`]);
  const { plan, values } = await planRows(tx.client, t, a.ev.id, a.headers, a.rows, a.mapping, a.opts);
  const undoUntil = new Date(Date.now() + importRuntime.undoWindowMs);
  const now = new Date().toISOString();
  const capturedBy = `Organiser export · ${a.organiser}`.slice(0, 200);
  // @relation(US-211, scope=range_start)
  // minimum lead: created conversations are complete without answers and marked as
  // organiser export (import_row.lead_id, isOrganiserImport()); the sync precheck (jobs/pipeline.ts) must let
  // them through
  const answersMissing = !validate(a.ev.questionnaire, {}).canComplete;
  // @relation(US-211, scope=range_end)
  const leadOfRow = new Map<number, string>();
  for (const p of plan) {
    const v = values.get(p.n)!;
    const fp = fingerprint(v);
    if (p.outcome === "matched" && p.fields.length) {
      const before: { id: string; contact: unknown; fieldHlc: unknown }[] = [];
      const versions: number[] = [];
      const filledAll: string[] = [];
      for (const id of p.leadIds) {
        const cur = (
          await tx.q(
            "select contact, field_hlc, captured_at from lead where tenant_id = $1 and id = $2 and deleted_at is null for update",
            [t, id],
          )
        ).rows[0];
        if (!cur) continue;
        const e: Existing = {
          id,
          contact: cur.contact ?? {},
          fieldHlc: cur.field_hlc ?? {},
          capturedAt: new Date(cur.captured_at).toISOString(),
        };
        const fill = fillFor(e, v.contact);
        if (!fill.length) continue;
        const contact = { ...e.contact };
        const clocks = { ...e.fieldHlc };
        fill.forEach((k, i) => {
          contact[k] = v.contact[k]!;
          clocks[`contact.${k}`] = providerStamp(e.capturedAt, i);
        });
        const upd = (
          await tx.q(
            "update lead set contact = $3, field_hlc = $4, version = version + 1, updated_at = now() where tenant_id = $1 and id = $2 returning version",
            [t, id, contact, clocks],
          )
        ).rows[0];
        before.push({ id, contact: e.contact, fieldHlc: e.fieldHlc });
        versions.push(Number(upd.version));
        filledAll.push(...fill);
        await tx.audit("lead.import_filled", "lead", id, { importId: a.jobId, fields: [...fill].sort() });
        await repush(jobs, tx, id, fill);
      }
      p.fields = [...new Set(filledAll)];
      if (!before.length)
        p.reason = [
          p.via === "email" ? "by_email" : p.via === "earlier_import" ? "earlier_import" : null,
          "nothing_new",
        ]
          .filter(Boolean)
          .join("|");
      if (p.leadIds[0]) leadOfRow.set(p.n, p.leadIds[0]);
      await tx.q(
        "update import_row set outcome = $4, reason = $5, lead_id = $6, before_contact = $7, after_version = $8, fingerprint = $9 where tenant_id = $1 and job_id = $2 and n = $3",
        [
          t,
          a.jobId,
          p.n,
          p.outcome,
          p.reason,
          p.leadIds[0] ?? null,
          before.length ? JSON.stringify(before.map((b, i) => ({ ...b, version: versions[i] }))) : null,
          versions[0] ?? null,
          fp,
        ],
      );
      continue;
    }
    if (p.outcome === "created") {
      const lead = Lead.parse({
        id: randomUUID(),
        eventId: a.ev.id,
        source: v.badgeId ? "badge" : "manual",
        contact: v.contact,
        answers: {},
        capturedBy,
        capturedAt: v.scannedAt ?? now,
        completedAt: now,
        ...(v.badgeId ? { rawQr: v.badgeId } : {}),
      });
      await writeLead(tx, lead, {
        status: "captured",
        traceId: a.traceId,
        contentHash: `import:${a.jobId}:${p.n}`,
        principalRef: a.principalRef,
      });
      await stampServerWrite(tx, lead, undefined, a.ev);
      await setSync(tx, lead.id, { status: "pending" });
      await delayedPush(jobs, tx, lead.id, a.traceId, undoUntil);
      if (answersMissing) p.reason = [p.reason, "without_answers"].filter(Boolean).join("|");
      p.leadIds = [lead.id];
      leadOfRow.set(p.n, lead.id);
      const ver = (await tx.q("select version from lead where tenant_id = $1 and id = $2", [t, lead.id])).rows[0]
        .version;
      await tx.q(
        "update import_row set outcome = 'created', reason = $4, lead_id = $5, after_version = $6, fingerprint = $7 where tenant_id = $1 and job_id = $2 and n = $3",
        [t, a.jobId, p.n, p.reason, lead.id, ver, fp],
      );
      continue;
    }
    // a duplicate row points to the conversation of the row it repeats (erasure and Art. 15 find it)
    const dupLead = p.outcome === "duplicate" && p.dupOf ? (leadOfRow.get(p.dupOf) ?? null) : null;
    if (p.outcome === "matched" && p.leadIds[0]) leadOfRow.set(p.n, p.leadIds[0]);
    await tx.q(
      "update import_row set outcome = $4, reason = $5, lead_id = $6, fingerprint = $7 where tenant_id = $1 and job_id = $2 and n = $3",
      [t, a.jobId, p.n, p.outcome, p.reason, dupLead ?? p.leadIds[0] ?? null, fp],
    );
  }
  return { plan, undoUntil };
}

/** Undo an import: remove created conversations, restore filled ones. Per-row result. */
export async function undoImport(
  jobs: JobRunner,
  tx: Tx,
  jobId: string,
): Promise<{ removed: number; restored: number; kept: { n: number; reason: string }[] }> {
  const t = tx.ctx.tenantId;
  const rows = (
    await tx.q(
      "select n, outcome, lead_id, before_contact, after_version from import_row where tenant_id = $1 and job_id = $2 and outcome in ('matched', 'created') and lead_id is not null and not undone order by n",
      [t, jobId],
    )
  ).rows;
  // lock every conversation the undo touches up front, in one order (a CRM push holding one of them waits or is waited for, no deadlock cycle)
  const ids = [
    ...new Set(
      rows.flatMap((r) => [r.lead_id as string, ...((r.before_contact ?? []) as { id: string }[]).map((b) => b.id)]),
    ),
  ].sort();
  if (ids.length)
    await tx.q("select id from lead where tenant_id = $1 and id = any($2::uuid[]) order by id for update", [t, ids]);
  let removed = 0;
  let restored = 0;
  const kept: { n: number; reason: string }[] = [];
  for (const r of rows) {
    if (r.outcome === "created") {
      const s = await getSync(tx.client, t, r.lead_id);
      const cur = (
        await tx.q("select version from lead where tenant_id = $1 and id = $2 and deleted_at is null for update", [
          t,
          r.lead_id,
        ])
      ).rows[0];
      if (!cur) continue;
      if (s.status === "synced") {
        kept.push({ n: r.n, reason: "in_crm" });
        continue;
      }
      // someone worked on it after the import (edit, answers, completion, a note): keep it, detached from the import
      const worked =
        Number(cur.version) !== Number(r.after_version) ||
        (await tx.q("select 1 from note_entry where tenant_id = $1 and lead_id = $2 limit 1", [t, r.lead_id])).rowCount;
      if (worked) {
        kept.push({ n: r.n, reason: "changed_since" });
        await tx.q(
          "update import_row set undone = true, reason = concat_ws('|', nullif(reason, ''), 'kept_changed') where tenant_id = $1 and job_id = $2 and n = $3",
          [t, jobId, r.n],
        );
        continue;
      }
      await tx.q(
        "update lead set deleted_at = now(), updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
        [t, r.lead_id],
      );
      await tx.audit("lead.deleted", "lead", r.lead_id, { importId: jobId, undo: true });
      removed++;
    } else if (r.before_contact) {
      let any = false;
      for (const b of r.before_contact as {
        id: string;
        contact: Record<string, string>;
        fieldHlc: Record<string, string>;
        version: number;
      }[]) {
        const cur = (
          await tx.q("select version from lead where tenant_id = $1 and id = $2 and deleted_at is null for update", [
            t,
            b.id,
          ])
        ).rows[0];
        if (!cur) continue;
        if (Number(cur.version) !== Number(b.version)) {
          kept.push({ n: r.n, reason: "changed_since" });
          continue;
        }
        await tx.q(
          "update lead set contact = $3, field_hlc = $4, version = version + 1, updated_at = now() where tenant_id = $1 and id = $2",
          [t, b.id, b.contact, b.fieldHlc],
        );
        await tx.audit("lead.import_restored", "lead", b.id, { importId: jobId });
        any = true;
      }
      if (any) restored++;
    }
    await tx.q("update import_row set undone = true where tenant_id = $1 and job_id = $2 and n = $3", [t, jobId, r.n]);
  }
  void jobs;
  return { removed, restored, kept };
}
