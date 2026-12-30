// @relation(TST-047, REQ-F-102, scope=file)
// Erasure integration test, SPEC-24.
//   1. Inventory: every table in schemas public and sync is classified in the PII plan (fails on a new
//      table; sync tables are schema-qualified).
//   2. One data subject is written into every personal-data table through the real paths (web
//      capture, device sync with a conflict, badge scan, card extraction, HubSpot push with entity
//      resolution, dedupe review, consent, follow-up e-mail).
//   3. The access export (JSON) contains the subject's data.
//   4. Erasure: afterwards no row of any table contains any of the subject's values (full scan),
//      the leads are tombstones (devices drop them), re-uploads are refused, the CRM record leadfair
//      created is deleted by the queued job (HubSpot GDPR delete) and the result is logged per
//      connector; a record that existed in the CRM before is reported, not deleted.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { ageWorkspace, confirmDoi, setPolicy, verifiedDomain } from "../helpers/mail-ready.ts";
import { TestDevice } from "../helpers/sync.ts";
import { openSyncSource, type SyncSource } from "../helpers/sync-source.ts";
import { PII_EXEMPT, PII_PLAN } from "../../apps/api/src/privacy/pii.ts";
import { MockExtractor } from "@leadfair/extraction";

let h: Harness;
let syncSrc: SyncSource;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
before(async () => {
  h = await harness({ extractor: new MockExtractor() });
  syncSrc = await openSyncSource();
});
after(async () => {
  await syncSrc?.end();
  await h?.stop();
});

// public tables by name, the sync projections schema-qualified (sync.lead_v, sync.event_v)
const tables = async () =>
  (
    await h.owner.query(
      "select case when n.nspname = 'public' then c.relname else n.nspname || '.' || c.relname end as t from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'sync') and c.relkind in ('r', 'p') order by 1",
    )
  ).rows.map((r) => r.t as string);

// @relation(TST-047, REQ-F-102, scope=range_start)
describe("personal-data inventory", () => {
  test("every table in schemas public and sync is classified in the PII plan, and the plan names no missing table", async () => {
    const all = await tables();
    const missing = all.filter((t) => !PII_PLAN[t] && !(PII_EXEMPT as readonly string[]).includes(t));
    assert.deepEqual(
      missing,
      [],
      `tables without a personal-data classification (apps/api/src/privacy/pii.ts): ${missing.join(", ")}`,
    );
    const stale = Object.keys(PII_PLAN).filter((t) => !all.includes(t));
    assert.deepEqual(stale, [], `PII plan lists tables that do not exist: ${stale.join(", ")}`);
  });
});
// @relation(TST-047, REQ-F-102, scope=range_end)

const IDENTITY_TABLES = ["auth_session", "sign_in_link", "user_mfa"];

/** Every row of every tenant table (plus the job queue) whose JSON text contains one of the markers. */
async function scan(tenantId: string, markers: string[]) {
  const hits: string[] = [];
  const check = (where: string, rows: { j: unknown }[]) => {
    for (const row of rows)
      for (const m of markers) if (String(row.j).toLowerCase().includes(m.toLowerCase())) hits.push(`${where}: ${m}`);
  };
  for (const t of await tables()) {
    if (t === "schema_migrations") continue;
    if (t.startsWith("sync.")) {
      // the app role has no access to schema sync; the owner reads it (RLS not forced), filtered by tenant
      check(
        t,
        (await h.owner.query(`select row_to_json(x)::text as j from ${t} x where tenant_id = $1`, [tenantId])).rows,
      );
      // and the sync database PowerSync replicates from, after the feed caught up
      if (syncSrc.mode === "sync-db")
        check(
          `<db>_sync ${t}`,
          (await syncSrc.query(`select row_to_json(x)::text as j from ${t} x where tenant_id = $1`, [tenantId])).rows,
        );
      continue;
    }
    // 0730: identity-level tables (sessions, sign-in links, MFA) are reachable only through SECURITY DEFINER
    // functions, so the app role cannot read them; the owner scans every row of them (no tenant filter: stricter)
    if (IDENTITY_TABLES.includes(t)) {
      check(t, (await h.owner.query(`select row_to_json(x)::text as j from ${t} x`)).rows);
      continue;
    }
    check(t, (await h.db.read(tenantId, (q) => q.query(`select row_to_json(x)::text as j from ${t} x`))).rows);
  }
  const jobs = await h.jobsPool.query("select payload::text as j from graphile_worker._private_jobs");
  for (const row of jobs.rows)
    for (const m of markers)
      if (String(row.j).toLowerCase().includes(m.toLowerCase())) hits.push(`graphile_worker jobs: ${m}`);
  return [...new Set(hits)];
}

// @relation(TST-047, REQ-F-102, US-248, US-346, scope=range_start)
describe("erasure removes the subject from every table; CRM erasure per connector", () => {
  let ws: Ws;
  const tag = randomUUID().slice(0, 6);
  const subject = {
    firstName: "Zora",
    lastName: `Quantis${tag}`,
    email: `zora.quantis.${tag}@subject.test`,
    phone: "+49 170 5550199",
    company: `Quantisfirm${tag} GmbH`,
    city: "Wolfsburg",
    jobTitle: "Head of Quantis",
  };
  const note = `confidential-note-${tag}`;
  const markers = [subject.lastName, subject.email, `quantisfirm${tag}`, "5550199", note, `budgetowner-${tag}`];
  const leadIds: string[] = [];
  // the request names the subject; the card lead (1) and the name-only lead (3) are not found by
  // the e-mail, so the admin confirms them explicitly
  const bound = () => ({
    subject: { email: subject.email },
    confirmedUnmatched: [leadIds[1]!, leadIds[3]!],
    verification: { method: "email_reply", reference: "reply from the subject's address" },
  });
  let crm: Awaited<ReturnType<Harness["connectHubSpot"]>>;

  before(async () => {
    ws = await h.workspace("Erase");
    // follow-ups need a paid licence
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q(
        "insert into licence (tenant_id, kind, plan_key, status, event_id, staff_limit, device_limit, grace_days, amount_cents, currency, created_by, activated_at, valid_from, valid_until) values ($1, 'event_pass', 'event_s', 'active', $2, 5, 5, 14, 49000, 'eur', 'test', now(), now(), now() + interval '20 days')",
        [ws.tenantId, ws.eventId],
      ),
    );
    crm = await h.connectHubSpot(ws, { externalIdProperty: true });
    // mail sending needs an aged workspace with a verified sending domain; the subject confirms the DOI
    await ageWorkspace(h, ws);
    await setPolicy(h, ws);
    await verifiedDomain(h, ws);
    // follow-up template, so a sent copy exists (email_message)
    assert.equal(
      (
        await h.call("PUT", `/api/events/${ws.eventId}/follow-up-template`, {
          token: ws.ownerToken,
          body: {
            version: 0,
            template: {
              defaultLanguage: "en",
              fromName: "Erase Sales",
              variants: [
                {
                  key: "default",
                  language: "en",
                  subject: "Thanks {{contact.firstName}}",
                  body: "Dear {{contact.firstName}} {{contact.lastName}} of {{contact.company}}, thanks for visiting.",
                },
              ],
            },
          },
        })
      ).status,
      200,
    );
    // (a) web capture with consent, signature, notes and a free-text answer; pushed to HubSpot
    const web = h.lead(ws.eventId, {
      contact: subject,
      notes: note,
      answers: { interest: ["Drives"], followup: "Offer", budget_owner: `budgetowner-${tag}` },
      consent: {
        marketingEmail: true,
        capturedAt: new Date().toISOString(),
        noticeVersion: "default-v1",
        language: "en",
        signature: `M0 0 L10 10 ${tag}`,
      },
    });
    assert.equal((await h.call("PUT", `/api/leads/${web.id}`, { token: ws.deviceKey, body: web })).status, 200);
    leadIds.push(web.id);
    await h.until(
      async () => (await h.call("GET", `/api/leads/${web.id}`, { token: ws.ownerToken })).json.sync.status === "synced",
    );
    // (b) card scan (image + device OCR) -> backfill extraction
    const png =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const card = h.lead(ws.eventId, {
      source: "card",
      contact: {},
      cardImage: png,
      ocrText: `${subject.firstName} ${subject.lastName} ${subject.phone}`,
    });
    assert.equal((await h.call("PUT", `/api/leads/${card.id}`, { token: ws.deviceKey, body: card })).status, 200);
    leadIds.push(card.id);
    // (c) device sync: badge scan + two devices editing the same field (conflict_log keeps the loser)
    assert.equal(
      (
        await h.call("PUT", `/api/events/${ws.eventId}/badge-provider`, {
          token: ws.ownerToken,
          body: { provider: { provider: "fake" } },
        })
      ).status,
      200,
    );
    const d1 = new TestDevice();
    const d2 = new TestDevice();
    const create = d1.create(ws.eventId, {
      source: "badge",
      rawQr: `LC-${tag}`,
      contact: { firstName: subject.firstName, lastName: subject.lastName, email: subject.email },
    });
    assert.equal((await d1.send(h, ws.deviceKey, [create])).json.applied.length, 1);
    const late = d1.edit(create.id, { notes: `${note} from d1` });
    const early = d2.edit(create.id, { notes: `${note} from d2` });
    await d1.send(h, ws.deviceKey, [late]);
    await d2.send(h, ws.deviceKey, [early]);
    leadIds.push(create.id);
    // (d) same person, other company and no e-mail: a dedupe review item naming the subject's contact
    const dupe = h.lead(ws.eventId, {
      contact: { firstName: subject.firstName, lastName: subject.lastName, company: "Other Holding GmbH" },
    });
    assert.equal((await h.call("PUT", `/api/leads/${dupe.id}`, { token: ws.deviceKey, body: dupe })).status, 200);
    leadIds.push(dupe.id);
    // (e) follow-up sent to the subject
    await confirmDoi(h, ws, web.id);
    const fu = await h.call("POST", `/api/leads/${web.id}/follow-up`, {
      token: ws.ownerToken,
      body: { idempotencyKey: `erase-${tag}` },
    });
    assert.equal(fu.status, 202, fu.text);
    await h.until(
      async () =>
        ((await h.call("GET", `/api/leads/${web.id}/follow-up`, { token: ws.ownerToken })).json as any[])[0]?.status ===
        "sent",
    );
    // (e2): a task the owner confirmed from a call note about the subject
    assert.equal(
      (
        await h.call("POST", `/api/leads/${web.id}/tasks`, {
          token: ws.ownerToken,
          body: { text: `Send ${subject.lastName} the datasheet` },
        })
      ).status,
      201,
    );
    // (e3): an AI follow-up draft about the subject
    assert.equal((await h.call("POST", `/api/leads/${web.id}/drafts`, { token: ws.ownerToken, body: {} })).status, 201);
    // (f) a /v1 export file that holds the subject's leads (api_export)
    const exp = await h.call("POST", "/v1/exports", {
      token: ws.ownerToken,
      body: { format: "csv", eventId: ws.eventId },
      headers: { "idempotency-key": `erase-exp-${tag}` },
    });
    assert.equal(exp.status, 202, exp.text);
    await h.until(
      async () => (await h.call("GET", `/v1/exports/${exp.json.id}`, { token: ws.ownerToken })).json.status === "ready",
    );
    // (g) the organiser's export names the subject (a row matching the badge scan, a duplicate row
    // naming the address) and an upload of the event is still in progress (raw parts)
    const file = Buffer.from(
      `Badge ID;Vorname;Nachname;Firma;E-Mail\r\nLC-${tag};${subject.firstName};${subject.lastName};${subject.company};${subject.email}\r\n;${subject.firstName};${subject.lastName};;${subject.email}\r\n`,
    );
    const imp = await h.call("POST", `/api/events/${ws.eventId}/imports`, {
      token: ws.ownerToken,
      body: { fileName: "organiser.csv", bytes: file.length, parts: 1, organiser: "LeadSuccess" },
    });
    await h.call("PUT", `/api/imports/${imp.json.id}/parts/0`, {
      token: ws.ownerToken,
      body: { data: file.toString("base64") },
    });
    assert.equal(
      (
        await h.call("POST", `/api/imports/${imp.json.id}/import`, {
          token: ws.ownerToken,
          body: {
            organiser: "LeadSuccess",
            mapping: {
              badgeId: "Badge ID",
              firstName: "Vorname",
              lastName: "Nachname",
              company: "Firma",
              email: "E-Mail",
            },
          },
        })
      ).status,
      200,
    );
    const part = Buffer.alloc(640 * 1024, 32);
    part.write(subject.email);
    const up = await h.call("POST", `/api/events/${ws.eventId}/imports`, {
      token: ws.ownerToken,
      body: { fileName: "day2.csv", bytes: part.length + 10, parts: 2 },
    });
    assert.equal(
      (
        await h.call("PUT", `/api/imports/${up.json.id}/parts/0`, {
          token: ws.ownerToken,
          body: { data: part.toString("base64") },
        })
      ).status,
      200,
    );
    await h.until(
      async () =>
        (
          await h.db.read(ws.tenantId, (q) =>
            q.query("select count(*)::int as n from extraction_run where lead_id = $1", [card.id]),
          )
        ).rows[0].n > 0,
    );
    await h.until(
      async () =>
        (
          await h.db.read(ws.tenantId, (q) =>
            q.query("select count(*)::int as n from badge_scan where lead_id = $1", [create.id]),
          )
        ).rows[0].n > 0,
    );
    await h.until(
      async () =>
        (
          await h.db.read(ws.tenantId, (q) =>
            q.query("select count(*)::int as n from review_item where subject_id = $1", [dupe.id]),
          )
        ).rows[0].n > 0,
      20_000,
    );
  });

  test("before: the subject is present in every personal-data table (the scan below is not vacuous)", async () => {
    const ids = leadIds;
    const per: Record<string, string> = {
      lead: "select count(*)::int as n from lead where id = any($1::uuid[])",
      lead_sync: "select count(*)::int as n from lead_sync where lead_id = any($1::uuid[])",
      sync_attempt: "select count(*)::int as n from sync_attempt where lead_id = any($1::uuid[])",
      sync_latency: "select count(*)::int as n from sync_latency where lead_id = any($1::uuid[])",
      crm_link: "select count(*)::int as n from crm_link where split_part(idem_key, ':', 1) = any($1::text[])",
      lead_entity: "select count(*)::int as n from lead_entity where lead_id = any($1::uuid[])",
      contact:
        "select count(*)::int as n from contact where id in (select contact_id from lead_entity where lead_id = any($1::uuid[]))",
      organization:
        "select count(*)::int as n from organization where id in (select organization_id from lead_entity where lead_id = any($1::uuid[]))",
      match_key:
        "select count(*)::int as n from match_key where entity_id in (select contact_id from lead_entity where lead_id = any($1::uuid[]))",
      crm_entity_link:
        "select count(*)::int as n from crm_entity_link where entity_id in (select contact_id from lead_entity where lead_id = any($1::uuid[]))",
      review_item: "select count(*)::int as n from review_item where subject_id = any($1::uuid[])",
      extraction_run: "select count(*)::int as n from extraction_run where lead_id = any($1::uuid[])",
      conflict_log: "select count(*)::int as n from conflict_log where entity_id = any($1::uuid[])",
      badge_scan: "select count(*)::int as n from badge_scan where lead_id = any($1::uuid[])",
      consent_record: "select count(*)::int as n from consent_record where lead_id = any($1::uuid[])",
      email_message: "select count(*)::int as n from email_message where lead_id = any($1::uuid[])",
      consent_history: "select count(*)::int as n from consent_history where lead_id = any($1::uuid[])",
      "sync.lead_v": "select count(*)::int as n from sync.lead_v where id = any($1::uuid[])",
      api_export: "select count(*)::int as n from api_export where lead_ids && $1::uuid[]",
      // persons, their dedupe keys, the note log and the team view
      person:
        "select count(*)::int as n from person where id in (select person_id from lead where id = any($1::uuid[]))",
      person_key:
        "select count(*)::int as n from person_key where person_id in (select person_id from lead where id = any($1::uuid[]))",
      note_entry: "select count(*)::int as n from note_entry where lead_id = any($1::uuid[])",
      "sync.team_conversation_v": "select count(*)::int as n from sync.team_conversation_v where id = any($1::uuid[])",
      "sync.note_entry_v": "select count(*)::int as n from sync.note_entry_v where lead_id = any($1::uuid[])",
      // organiser-export rows of the subject and the parts of an upload in progress at the event
      import_row: "select count(*)::int as n from import_row where lead_id = any($1::uuid[])",
      // tasks confirmed from call notes
      lead_task: "select count(*)::int as n from lead_task where lead_id = any($1::uuid[])",
      // AI follow-up drafts
      followup_draft: "select count(*)::int as n from followup_draft where lead_id = any($1::uuid[])",
      import_part:
        "select count(*)::int as n from import_part where job_id in (select id from import_job where event_id in (select event_id from lead where id = any($1::uuid[])))",
    };
    const subjectTables = Object.entries(PII_PLAN)
      .filter(([, v]) => v.class === "subject")
      .map(([t]) => t)
      .sort();
    assert.deepEqual(Object.keys(per).sort(), subjectTables, "a presence check per subject table");
    for (const [t, sql] of Object.entries(per)) {
      const n = t.startsWith("sync.")
        ? (await h.owner.query(sql, [ids])).rows[0].n
        : (await h.db.read(ws.tenantId, (q) => q.query(sql, [ids]))).rows[0].n;
      assert.ok(n > 0, `${t}: no row of the subject before erasure`);
    }
    const before = await scan(ws.tenantId, markers);
    for (const m of markers)
      assert.ok(
        before.some((x) => x.endsWith(`: ${m}`)),
        `marker ${m} is stored somewhere before erasure`,
      );
    // the projections carry the subject too, in both databases (so the scan after erasure is not vacuous there)
    assert.ok(
      before.some((x) => x.startsWith("sync.lead_v: ")),
      "sync.lead_v holds the subject before erasure",
    );
    if (syncSrc.mode === "sync-db")
      assert.ok(
        before.some((x) => x.startsWith("<db>_sync sync.lead_v: ")),
        "the sync database holds the subject before erasure",
      );
  });

  test("search + access export (Art. 15, JSON) cover the subject's leads", async () => {
    const byEmail = await h.call("POST", "/api/privacy/subjects/search", {
      token: ws.ownerToken,
      body: { email: subject.email.toUpperCase() },
    });
    const byName = await h.call("POST", "/api/privacy/subjects/search", {
      token: ws.ownerToken,
      body: { name: subject.lastName },
    });
    const found = new Set([...byEmail.json.matches, ...byName.json.matches].map((m: any) => m.leadId));
    // the card lead holds only what the (mock) extraction read; the admin adds it by id
    for (const id of leadIds.filter((_, i) => i !== 1)) assert.ok(found.has(id), `lead ${id} found by e-mail or name`);
    const exp = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: { kind: "access", leadIds, ...bound() },
    });
    assert.equal(exp.status, 200, exp.text);
    assert.equal(exp.json.format, "leadfair.dsar.v1");
    assert.equal(exp.json.leads.length, 4);
    for (const m of [subject.email, subject.lastName, note]) assert.ok(exp.text.includes(m), `export contains ${m}`);
    assert.ok(exp.json.consentRecords.some((c: any) => c.purpose === "marketing_email" && c.legal_basis === "consent"));
    assert.ok(exp.json.followUps.length >= 1 && exp.json.crmRecords.length >= 1);
    assert.ok(exp.json.apiExports.length >= 1, "the /v1 export file holding the leads is listed");
    assert.match(exp.headers.get("content-disposition") ?? "", /attachment; filename="dsar-/);
    assert.equal(
      (
        await h.call("POST", "/api/privacy/dsar", {
          token: ws.deviceKey,
          body: { kind: "access", leadIds, ...bound() },
        })
      ).status,
      403,
      "device keys have no privacy rights",
    );
  });

  test("erasure: no value of the subject remains in any table; tombstones, refusals, CRM deletion, audit", async () => {
    assert.equal(
      (
        await h.call("POST", "/api/privacy/dsar", {
          token: ws.ownerToken,
          body: { kind: "erasure", leadIds, ...bound() },
        })
      ).status,
      400,
      "needs the typed confirmation",
    );
    const r = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: { kind: "erasure", leadIds, confirm: "ERASE", ...bound() },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.leads, 4);
    assert.ok(r.json.crm.queued >= 1, "the HubSpot contacts leadfair created are queued");
    // the queued CRM erasures run: HubSpot GDPR delete, result logged per record and connector
    const done = await h.until(async () => {
      const rows = (await h.call("GET", `/api/privacy/crm-erasures?dsar=${r.json.requestId}`, { token: ws.ownerToken }))
        .json as any[];
      return rows.length === r.json.crm.queued && rows.every((x) => x.status === "done") ? rows : null;
    });
    // leadfair's notes / activities of the subject are queued too; the GDPR delete is for the contacts
    assert.ok(done!.every((x) => x.crm === "hubspot"));
    for (const x of done!.filter((r) => r.object === "contacts")) {
      assert.ok(crm.sim.gdprDeleted.includes(x.recordId), "deleted through the GDPR delete endpoint");
      assert.equal(crm.sim.objects.contacts!.has(x.recordId), false);
    }

    const left = await scan(ws.tenantId, markers);
    assert.deepEqual(left, [], `values of the erased subject remain: ${left.join("; ")}`);

    // tombstones: the row leaves sync.lead_v, so devices drop it (PowerSync); the API hides them
    const rows = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select id, contact, answers, notes, deleted_at, erased_at from lead where id = any($1::uuid[])", [
          leadIds,
        ]),
      )
    ).rows;
    assert.equal(rows.length, 4);
    for (const x of rows)
      assert.ok(x.deleted_at && x.erased_at && Object.keys(x.contact).length === 0 && x.notes === null, "tombstone");
    // the tombstones leave the device projection in the main and the sync database
    assert.equal(
      (await h.owner.query("select count(*)::int as n from sync.lead_v where id = any($1::uuid[])", [leadIds])).rows[0]
        .n,
      0,
      "no sync.lead_v row in <db>",
    );
    assert.equal(
      (await syncSrc.query("select count(*)::int as n from sync.lead_v where id = any($1::uuid[])", [leadIds])).rows[0]
        .n,
      0,
      "no sync.lead_v row in <db>_sync",
    );
    for (const id of leadIds)
      assert.equal((await h.call("GET", `/api/leads/${id}`, { token: ws.ownerToken })).status, 404);
    // late uploads cannot resurrect the data
    const again = h.lead(ws.eventId, { id: leadIds[0], contact: subject });
    assert.equal((await h.call("PUT", `/api/leads/${leadIds[0]}`, { token: ws.deviceKey, body: again })).status, 410);
    const d = new TestDevice();
    const res = await d.send(h, ws.deviceKey, [d.edit(leadIds[2]!, { "contact.lastName": subject.lastName })]);
    assert.deepEqual(
      res.json.rejected.map((x: any) => x.code),
      ["erased"],
    );
    assert.deepEqual(await scan(ws.tenantId, markers), [], "still clean after the refused re-uploads");
    // suppression: the erased address gets no follow-up, even when captured again later
    const recapture = h.lead(ws.eventId, { contact: { lastName: "Again", email: subject.email } });
    await h.call("PUT", `/api/leads/${recapture.id}`, { token: ws.deviceKey, body: recapture });
    const pre = await h.call("POST", `/api/leads/${recapture.id}/follow-up/preview`, { token: ws.ownerToken });
    assert.equal(pre.json.blocked, "suppressed");
    // audit: the erasure is recorded, without values; the chain still verifies
    const audit = (await h.call("GET", "/api/audit?limit=1000", { token: ws.ownerToken })).json as any[];
    assert.ok(audit.some((a) => a.action === "privacy.dsar_erasure"));
    assert.equal(audit.filter((a) => a.action === "privacy.lead_erased").length, 4);
    assert.ok(audit.some((a) => a.action === "privacy.crm_record_erased"));
    assert.equal((await h.call("GET", "/api/audit/verify", { token: ws.ownerToken })).json.ok, true);
    const list = (await h.call("GET", "/api/privacy/dsar", { token: ws.ownerToken })).json as any[];
    assert.match(list.find((x) => x.id === r.json.requestId).subjectHint, /^z\*\*\*@subject\.test$/);
  });

  test("a CRM record that existed before leadfair is reported (skipped_existing), never deleted", async () => {
    const ws2 = await h.workspace("PreExisting");
    const c2 = await h.connectHubSpot(ws2, { externalIdProperty: true });
    const email = `pre-${tag}@subject.test`;
    // seed the record straight into the simulated portal (it predates the connection)
    const id = `pre${tag}`;
    c2.sim.objects.contacts!.set(id, {
      id,
      properties: { email, firstname: "Pre", lastname: "Existing" },
      createdAt: Date.now(),
    });
    const l = h.lead(ws2.eventId, { contact: { firstName: "Pre", lastName: "Existing", email, company: "Pre AG" } });
    await h.call("PUT", `/api/leads/${l.id}`, { token: ws2.deviceKey, body: l });
    await h.until(async () =>
      ["synced", "review"].includes(
        (await h.call("GET", `/api/leads/${l.id}`, { token: ws2.ownerToken })).json.sync.status,
      ),
    );
    const st = (await h.call("GET", `/api/leads/${l.id}`, { token: ws2.ownerToken })).json.sync;
    assert.equal(st.status, "synced", "matched the existing record by e-mail + name (complement only)");
    assert.equal(st.crmId, id, "linked to the existing record");
    const r = await h.call("POST", "/api/privacy/dsar", {
      token: ws2.ownerToken,
      body: {
        kind: "erasure",
        leadIds: [l.id],
        confirm: "ERASE",
        subject: { email },
        verification: { method: "email_reply", reference: "test" },
      },
    });
    // the conversation's activity note leadfair created on that record is queued; the record is not
    assert.deepEqual([r.json.crm.queued, r.json.crm.skippedExisting], [1, 1]);
    assert.ok(c2.sim.objects.contacts!.has(id), "the customer's own record stays");
    const rows = (await h.call("GET", "/api/privacy/crm-erasures", { token: ws2.ownerToken })).json as any[];
    assert.equal(rows.find((x) => x.object === "contacts").status, "skipped_existing");
    assert.ok(["pending", "done"].includes(rows.find((x) => x.object === "notes").status));
  });
});
// @relation(TST-047, REQ-F-102, US-248, US-346, scope=range_end)

// @relation(US-125-AC4, scope=range_start)
// A member's profile photo is staff data (out of a visitor DSAR) and goes with the member: after the
// member is removed, no table holds any of the photo's bytes or its signed URL (the audit keeps the sha only).
describe("staff data: a removed member's photo is gone from every table", () => {
  // @relation(US-125-AC4, scope=range_start)
  test("member removal erases the profile photo everywhere (full-table scan of the stored bytes)", async () => {
    const ws = await h.workspace("ErasePhoto");
    const email = `photo-${randomUUID().slice(0, 6)}@staff.test`;
    const m = await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email, role: "booth_staff", eventScopes: [ws.eventId] },
    });
    assert.equal(m.status, 201, m.text);
    const token = await h.login(email, false);
    const w = 160,
      rgba = new Uint8Array(w * w * 4);
    for (let i = 0; i < w * w; i++) rgba.set([(i * 7) % 256, (i * 13) % 256, (i * 3) % 256, 255], i * 4);
    const { encodePng } = await import("../../apps/api/src/branding/png.ts");
    const put = await h.call("PUT", "/api/me/photo", {
      token,
      body: { contentType: "image/png", dataBase64: encodePng({ width: w, height: w, rgba }).toString("base64") },
    });
    assert.equal(put.status, 201, put.text);
    const stored = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select encode(bytes, 'hex') as hex from member_photo where user_id = $1", [m.json.userId]),
      )
    ).rows[0].hex as string;
    // three 24-byte windows of the JPEG's entropy-coded data, and the signed URL's signature
    const markers = [
      stored.slice(800, 848),
      stored.slice(stored.length / 2, stored.length / 2 + 48),
      stored.slice(-200, -152),
      new URL(put.json.photo.url, "http://x").searchParams.get("s")!,
    ];
    assert.ok((await scan(ws.tenantId, markers)).length > 0, "before: the photo is found (the scan is not vacuous)");
    assert.equal((await h.call("DELETE", `/api/members/${m.json.userId}`, { token: ws.ownerToken })).status, 200);
    assert.deepEqual(await scan(ws.tenantId, markers), [], "after: no copy of the photo in any table");
  });
  // @relation(US-125-AC4, scope=range_end)
});
// @relation(US-125-AC4, scope=range_end)
