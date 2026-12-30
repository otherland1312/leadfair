// @relation(US-352, US-356, scope=file)
// int: the management report against the hand-calculated fixture event (fixture.ts), cost entry
// (lines, total, mismatch, removal, audit, who sees costs), "—" instead of a division error, an event without CRM
// and without rating (score bands), team totals by default and per-person rows only with the switch, and the
// PDF (German default, English, logo + 'via leadfair', the same figures).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { demoEvent, harness, type Harness } from "../helpers/harness.ts";
import { encodePng, type Image } from "../../apps/api/src/branding/png.ts";
import { pdfTextRuns as rawRuns } from "../../apps/api/src/reports/pdf.ts";

/** the PDF's text runs with no-break spaces as plain spaces (Intl puts them between number and unit) */
const pdfTextRuns = (b: Buffer) => rawRuns(b).map((s) => s.replace(/[\u00a0\u202f]/g, " "));
import {
  FIXTURE,
  FIXTURE_COST,
  FIXTURE_DATES,
  HAND,
  seedFixture,
  type FixtureConversation,
  type Sql,
} from "./fixture.ts";

let h: Harness;
before(async () => {
  // no worker: background jobs (CRM push, DOI) must not change the fixture after seeding
  h = await harness({ worker: false });
});
after(() => h?.stop());
type Ws = Awaited<ReturnType<Harness["workspace"]>>;

const sqlFor =
  (tenantId: string): Sql =>
  async (sql, params = []) => {
    const c = await h.owner.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      const r = await c.query(sql, params);
      await c.query("commit");
      return r;
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  };

async function fixtureWorkspace(
  name: string,
  rows: FixtureConversation[] = FIXTURE,
  o: { crm?: boolean; rating?: unknown } = {},
) {
  const ws = await h.workspace(name);
  const sql = sqlFor(ws.tenantId);
  await sql("update event set starts_on = $2, ends_on = $3 where id = $1", [
    ws.eventId,
    FIXTURE_DATES.startsOn,
    FIXTURE_DATES.endsOn,
  ]);
  if (o.rating !== undefined)
    await sql("update event set rating = $2 where id = $1", [ws.eventId, JSON.stringify(o.rating)]);
  if (o.crm !== false)
    await sql(
      "insert into integration (tenant_id, kind, auth_kind, status, name, created_by) values (app_tenant(), 'hubspot', 'oauth', 'active', 'HubSpot', 'user:fixture')",
    );
  const ids = await seedFixture(
    ws.eventId,
    async (l) => {
      const r = await h.call("PUT", `/api/leads/${l.id}`, {
        token: ws.deviceKey,
        body: { ...l, answers: h.lead(ws.eventId).answers },
      });
      assert.equal(r.status, 200, r.text);
    },
    sql,
    rows,
  );
  return { ws, sql, ids };
}

const report = (ws: Ws, token = ws.ownerToken, eventId = ws.eventId) =>
  h.call("GET", `/api/events/${eventId}/report`, { token, headers: { "x-tenant-id": ws.tenantId } });
const putCost = (ws: Ws, body: unknown, token = ws.ownerToken) =>
  h.call("PUT", `/api/events/${ws.eventId}/report/cost`, { token, headers: { "x-tenant-id": ws.tenantId }, body });
const pdf = (ws: Ws, lang?: string, token = ws.ownerToken) =>
  h.call("GET", `/api/events/${ws.eventId}/report.pdf${lang ? `?lang=${lang}` : ""}`, {
    token,
    headers: { "x-tenant-id": ws.tenantId },
  });

async function member(ws: Ws, role: string, eventScopes?: string[]) {
  const email = `${role}-${randomUUID().slice(0, 6)}@report.test`;
  const inv = await h.call("POST", "/api/members", {
    token: ws.ownerToken,
    body: { email, role, ...(eventScopes ? { eventScopes } : {}) },
  });
  assert.ok([200, 201].includes(inv.status), inv.text);
  return { email, token: await h.login(email) };
}

// @relation(US-352, scope=range_start)
describe("management report", () => {
  // @relation(US-352-AC3, scope=range_start)
  test("figures equal the hand calculation on the fixture event (types, leads, rating split, cost per lead and per top lead, quality, promises, top conversations)", async () => {
    const { ws } = await fixtureWorkspace("Repfix");
    const cost = await putCost(ws, FIXTURE_COST);
    assert.equal(cost.status, 200, cost.text);
    assert.equal(cost.json.cost.totalCents, HAND.totalCents, "total = sum of the lines");
    const r = await report(ws);
    assert.equal(r.status, 200, r.text);
    const f = r.json.figures;
    assert.equal(r.json.event.closed, true);
    assert.deepEqual([r.json.event.startsOn, r.json.event.endsOn], [FIXTURE_DATES.startsOn, FIXTURE_DATES.endsOn]);
    assert.equal(f.conversations, HAND.conversations);
    assert.deepEqual(Object.fromEntries(f.byType.map((x: any) => [x.key, x.count])), HAND.byType);
    assert.equal(f.leads, HAND.leads);
    assert.equal(f.split.basis, "rating");
    assert.deepEqual(Object.fromEntries(f.split.rows.map((x: any) => [x.key, x.count])), HAND.split);
    assert.deepEqual(f.topLevel, { label: { de: "Heiß", en: "Hot" }, count: HAND.top });
    assert.deepEqual(f.cost, {
      totalCents: HAND.totalCents,
      perLeadCents: HAND.perLeadCents,
      perTopLeadCents: HAND.perTopLeadCents,
    });
    for (const k of ["email", "doi", "intention", "promise", "crm"] as const) {
      assert.deepEqual(f.quality[k], { n: HAND.quality[k][0], of: HAND.leads }, k);
      assert.equal(Math.round((100 * f.quality[k].n) / f.quality[k].of), HAND.quality[k][1], `${k} %`);
    }
    assert.deepEqual(f.promises, HAND.promises);
    assert.deepEqual(
      f.top.map((x: any) => x.company),
      HAND.topCompanies,
    );
    assert.deepEqual(f.top[0], { name: "Anna Albers", company: "Albers GmbH" });
    assert.equal(r.json.crmConnected, true);
  });
  // @relation(US-352-AC3, scope=range_end)

  // @relation(US-352-AC3, scope=range_start)
  test("cost per lead is '—' (null) when the count is 0 or no cost is entered; never a division error", async () => {
    const ws = await h.workspace("Repzero");
    const none = await report(ws);
    assert.equal(none.status, 200, none.text);
    assert.equal(none.json.figures.leads, 0);
    assert.equal(none.json.figures.cost, null, "no cost entered");
    assert.equal((await putCost(ws, { total: 5000 })).status, 200);
    const zero = (await report(ws)).json.figures;
    assert.deepEqual(zero.cost, { totalCents: 500_000, perLeadCents: null, perTopLeadCents: null });
    for (const k of ["email", "doi", "intention", "promise"]) assert.deepEqual(zero.quality[k], { n: 0, of: 0 });
    const doc = await pdf(ws);
    assert.equal(doc.status, 200);
    const text = pdfTextRuns(doc.buf);
    assert.ok(text.includes("—"), "the PDF prints a dash, not NaN or Infinity");
    assert.ok(!text.some((s) => /NaN|Infinity/.test(s)), text.join("|"));
  });
  // @relation(US-352-AC3, scope=range_end)

  // @relation(US-352-AC4, scope=range_start)
  test("an event without CRM connection and without rating: score bands, top level = score 70-100, CRM share '—'", async () => {
    const rows: FixtureConversation[] = [
      { ...FIXTURE[0]!, rating: null, score: 85, crm: null },
      { ...FIXTURE[1]!, rating: null, score: 70, crm: null },
      { ...FIXTURE[3]!, rating: null, score: 69, crm: null },
      { ...FIXTURE[6]!, rating: null, score: 10, crm: null },
      { ...FIXTURE[8]!, rating: null, score: null, crm: null },
      { ...FIXTURE[10]!, rating: null, score: 90, crm: null }, // competitor: not a lead
    ];
    const { ws } = await fixtureWorkspace("Repnocrm", rows, {
      crm: false,
      rating: { enabled: false, scale: "hot_warm_cold" },
    });
    const r = await report(ws);
    assert.equal(r.status, 200, r.text);
    const f = r.json.figures;
    assert.equal(r.json.crmConnected, false);
    assert.equal(f.leads, 5);
    assert.equal(f.split.basis, "score");
    assert.deepEqual(Object.fromEntries(f.split.rows.map((x: any) => [x.key, x.count])), {
      score_high: 2,
      score_mid: 1,
      score_low: 1,
      none: 1,
    });
    assert.equal(f.topLevel.count, 2);
    assert.equal(f.quality.crm, null, "no CRM: no share, the page and PDF print '—'");
    const text = pdfTextRuns((await pdf(ws)).buf);
    assert.ok(text.includes("kein CRM verbunden"), text.join("|"));
    assert.ok(text.some((s) => s.startsWith("Leads nach Score")));
  });
  // @relation(US-352-AC4, scope=range_end)

  // @relation(US-352-AC4, US-356, scope=range_start)
  test("team totals only by default; per-person rows only when the switch is on (alphabetical, no ranking)", async () => {
    const { ws } = await fixtureWorkspace("Repteam");
    const off = await report(ws);
    assert.equal(off.json.perPerson, false);
    assert.equal(off.json.figures.perPerson, null);
    assert.ok(!JSON.stringify(off.json).includes("booth1"), "no capturer anywhere in the team view");
    assert.ok(pdfTextRuns((await pdf(ws)).buf).some((s) => s.startsWith("Teamzahlen.")));
    // the owner switches per-person numbers on (audited)
    const sw = await h.call("PUT", "/api/privacy/analytics-setting", {
      token: ws.ownerToken,
      body: { perPerson: true, note: "Betriebsvereinbarung 2026-11" },
    });
    assert.equal(sw.status, 200, sw.text);
    // a second capturer: a signed-in member
    const staff = await member(ws, "booth_staff", [ws.eventId]);
    const l = h.lead(ws.eventId, {
      contact: { firstName: "Zoe", lastName: "Zander", company: "Zander GmbH", email: "zoe@zander.example" },
    });
    const put = await h.call("PUT", `/api/leads/${l.id}`, {
      token: staff.token,
      headers: { "x-tenant-id": ws.tenantId },
      body: l,
    });
    assert.equal(put.status, 200, put.text);
    const on = (await report(ws)).json;
    assert.equal(on.perPerson, true);
    const pp = on.figures.perPerson as {
      kind: string;
      name: string;
      conversations: number;
      leads: number;
      topLeads: number;
    }[];
    assert.deepEqual(
      pp.map((x) => x.name),
      [...pp.map((x) => x.name)].sort((a, b) => a.localeCompare(b, "de")),
      "alphabetical",
    );
    assert.equal(
      pp.reduce((s, x) => s + x.conversations, 0),
      HAND.conversations + 1,
    );
    assert.ok(pp.some((x) => x.kind === "member" && x.name === staff.email && x.conversations === 1 && x.leads === 1));
    assert.ok(
      pp.some(
        (x) =>
          x.kind === "device" &&
          x.name === "device" &&
          x.conversations === HAND.conversations &&
          x.topLeads === HAND.top,
      ),
    );
    assert.ok(pdfTextRuns((await pdf(ws)).buf).some((s) => s.startsWith("Je Person")));
  });
  // @relation(US-352-AC4, US-356, scope=range_end)

  // @relation(US-352-AC2, scope=range_start)
  test("cost entry: total or lines (total = sum), mismatch refused, removal, audited; only owners, admins and the event manager see costs", async () => {
    const ws = await h.workspace("Repcost");
    const total = await putCost(ws, { total: 12345.67 });
    assert.equal(total.status, 200, total.text);
    assert.deepEqual([total.json.cost.totalCents, total.json.cost.lines], [1_234_567, null]);
    const lines = await putCost(ws, { lines: { standSpace: 1000, staff: 250.25 } });
    assert.equal(lines.json.cost.totalCents, 125_025);
    assert.deepEqual(lines.json.cost.lines, {
      standSpace: 100_000,
      standBuild: null,
      travel: null,
      staff: 25_025,
      other: null,
    });
    const same = await putCost(ws, { total: 1250.25, lines: { standSpace: 1000, staff: 250.25 } });
    assert.equal(same.status, 200, "a total equal to the sum is fine");
    const mismatch = await putCost(ws, { total: 2000, lines: { standSpace: 1000 } });
    assert.deepEqual([mismatch.status, mismatch.json.error], [422, "cost_total_mismatch"]);
    for (const bad of [{ total: -1 }, { total: 1.234 }, { total: "100" }, { lines: { food: 1 } }, { total: 1e12 }])
      assert.equal((await putCost(ws, bad)).status, 400, JSON.stringify(bad));
    // the database keeps "total = sum of the lines" true on its own
    await assert.rejects(
      sqlFor(ws.tenantId)("update event_cost set total_cents = 1 where event_id = $1", [ws.eventId]),
      /event_cost_lines_sum/,
    );
    const audit = (
      await h.call("GET", `/api/audit?entity=event&entityId=${ws.eventId}`, { token: ws.ownerToken })
    ).json.filter((a: any) => a.action === "event.cost_set");
    assert.equal(audit.length, 2, "the third save changed nothing: no audit row");
    assert.deepEqual(audit[0].diff.before, { totalCents: 1_234_567, lines: null });
    assert.deepEqual(audit[0].diff.after, {
      totalCents: 125_025,
      lines: { standSpace: 100_000, standBuild: null, travel: null, staff: 25_025, other: null },
    });
    // removal
    const del = await putCost(ws, {});
    assert.deepEqual([del.status, del.json.cost], [200, null]);
    assert.equal((await report(ws)).json.cost, null);
    await putCost(ws, { total: 900 });

    // who sees costs: owner, admin, the event manager of this event
    const admin = await member(ws, "admin");
    const mgr = await member(ws, "event_manager", [ws.eventId]);
    for (const m of [admin, mgr]) {
      const r = await report(ws, m.token);
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.costVisible, true);
      assert.equal(r.json.cost.totalCents, 90_000);
      assert.equal((await putCost(ws, { total: 900 }, m.token)).status, 200);
    }
    // an event manager of another event: no such event for them
    const other = await h.call("POST", "/api/events", {
      token: ws.ownerToken,
      body: { slug: "other", name: "Other fair", questionnaire: demoEvent.questionnaire },
    });
    assert.equal(other.status, 201, other.text);
    const mgr2 = await member(ws, "event_manager", [other.json.id]);
    assert.equal((await report(ws, mgr2.token)).status, 404);
    assert.equal((await putCost(ws, { total: 1 }, mgr2.token)).status, 404);
    assert.equal((await pdf(ws, undefined, mgr2.token)).status, 404);
    // booth staff and device keys: no report, no cost
    const staff = await member(ws, "booth_staff", [ws.eventId]);
    for (const token of [staff.token, ws.deviceKey]) {
      assert.equal((await report(ws, token)).status, 403);
      assert.equal((await putCost(ws, { total: 1 }, token)).status, 403);
      assert.equal((await pdf(ws, undefined, token)).status, 403);
    }
    // another workspace cannot see or change it
    const B = await h.workspace("Repcostb");
    assert.equal((await h.call("GET", `/api/events/${ws.eventId}/report`, { token: B.ownerToken })).status, 404);
    assert.equal(
      (await h.call("PUT", `/api/events/${ws.eventId}/report/cost`, { token: B.ownerToken, body: { total: 1 } }))
        .status,
      404,
    );
  });
  // @relation(US-352-AC2, scope=range_end)

  // @relation(US-352-AC1, US-352-AC5, US-124, scope=range_start)
  test("PDF: one A4 page, German by default, English on request, the hand-calculated figures, customer logo + 'via leadfair', audited", async () => {
    const { ws } = await fixtureWorkspace("Repdoc");
    await putCost(ws, FIXTURE_COST);
    // a customer logo
    const img: Image = {
      width: 400,
      height: 120,
      rgba: new Uint8Array(400 * 120 * 4).map((_, i) => (i % 4 === 3 ? 255 : i % 4 === 2 ? 71 : 30)),
    };
    const up = await h.call("POST", "/api/branding/logo", {
      token: ws.ownerToken,
      body: { light: { contentType: "image/png", dataBase64: encodePng(img).toString("base64") } },
    });
    assert.equal(up.status, 201, up.text);
    const de = await pdf(ws);
    assert.equal(de.status, 200, de.text);
    assert.equal(de.headers.get("content-type"), "application/pdf");
    assert.match(de.headers.get("content-disposition")!, /attachment; filename="messebericht-repdoc-messe\.pdf"/);
    assert.equal(de.buf.subarray(0, 8).toString("latin1"), "%PDF-1.7");
    const s = de.buf.toString("latin1");
    assert.equal((s.match(/\/Type \/Page /g) ?? []).length, 1, "one page");
    assert.match(s, /\/MediaBox \[0 0 595\.28 841\.89\]/);
    assert.match(s, /\/XObject << \/Logo \d+ 0 R >>/, "the customer logo is drawn");
    const t = pdfTextRuns(de.buf);
    for (const v of [
      "Messebericht",
      "via leadfair",
      HAND.de.perLead,
      HAND.de.perTop,
      HAND.de.total,
      HAND.de.email,
      HAND.de.doi,
      HAND.de.intention,
      HAND.de.promise,
      HAND.de.crm,
      "Top-Leads (Heiß)",
      "Anna Albers · Albers GmbH",
      "Jonas Jäger · Jäger Söhne",
    ])
      assert.ok(t.includes(v), `${v} in ${t.join("|")}`);
    assert.ok(t.includes("3 offen  ·  3 erledigt"));
    assert.ok(t.includes("10 von 11"));
    const en = pdfTextRuns((await pdf(ws, "en")).buf);
    for (const v of [
      "Fair report",
      "via leadfair",
      HAND.en.perLead,
      HAND.en.perTop,
      HAND.en.total,
      HAND.en.email,
      HAND.en.crm,
      "Top leads (Hot)",
      "10 of 11",
    ])
      assert.ok(en.includes(v), `${v} in ${en.join("|")}`);
    const audit = (
      await h.call("GET", `/api/audit?entity=event&entityId=${ws.eventId}`, { token: ws.ownerToken })
    ).json.filter((a: any) => a.action === "report.pdf");
    assert.equal(audit.length, 2);
    assert.deepEqual(audit[1].diff, {
      lang: "de",
      conversations: HAND.conversations,
      topNamed: HAND.top,
      perPerson: false,
      perPersonRows: 0,
    });
  });
  // @relation(US-352-AC1, US-352-AC5, US-124, scope=range_end)

  // @relation(US-352, scope=range_start)
  // ---------------- edge cases ----------------
  test("a 40,000-character visitor name: the PDF renders in well under a second, page and JSON carry at most 200 characters", async () => {
    const { ws, sql, ids } = await fixtureWorkspace("Replong", [FIXTURE[0]!]);
    // the capture paths refuse such a name now (global input limits); the report must still cope with
    // what older data or a direct write holds, so the name is stored behind the API's back
    const l = {
      ...h.lead(ws.eventId),
      contact: { firstName: "N".repeat(40_000), lastName: "Albers", company: "C".repeat(40_000) },
    };
    assert.equal(
      (await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status,
      400,
      "refused at capture",
    );
    await sql(
      "update lead set contact = contact || jsonb_build_object('firstName', $2::text, 'company', $3::text) where id = any($1)",
      [ids, "N".repeat(40_000), "C".repeat(40_000)],
    );
    const t0 = Date.now();
    const doc = await pdf(ws);
    assert.equal(doc.status, 200);
    assert.ok(Date.now() - t0 < 1500, `${Date.now() - t0} ms`);
    const r = (await report(ws)).json;
    assert.ok(
      r.figures.top[0].name.length <= 201 + "Albers".length && r.figures.top[0].company.length <= 200,
      `${r.figures.top[0].name.length}`,
    );
  });
  // @relation(US-352, scope=range_end)

  // @relation(US-352-AC2, scope=range_start)
  test("cost: sum above the maximum 422 (no 500), zero 422, a no-op removal writes no audit row, a stale version 409", async () => {
    const ws = await h.workspace("Repcost2");
    const big = await putCost(ws, { lines: { standSpace: 6e7, other: 6e7 } });
    assert.deepEqual([big.status, big.json.error], [422, "cost_too_large"]);
    const zero = await putCost(ws, { total: 0 });
    assert.deepEqual([zero.status, zero.json.error], [422, "cost_zero"]);
    const noop = await putCost(ws, {});
    assert.deepEqual([noop.status, noop.json.cost], [200, null]);
    const audits = async () =>
      (await h.call("GET", `/api/audit?entity=event&entityId=${ws.eventId}`, { token: ws.ownerToken })).json.filter(
        (a: any) => a.action === "event.cost_set",
      );
    assert.equal((await audits()).length, 0, "removing nothing is not audited");
    const first = await putCost(ws, { total: 1000 });
    assert.equal(first.json.cost.version, 1);
    assert.equal(
      (await putCost(ws, { total: 1000, version: 1 })).status,
      200,
      "the same value: fine, no new audit row",
    );
    assert.equal((await audits()).length, 1);
    assert.equal((await putCost(ws, { total: 1200, version: 1 })).status, 200);
    const stale = await putCost(ws, { total: 1300, version: 1 });
    assert.deepEqual([stale.status, stale.json.error], [409, "cost_conflict"]);
    assert.equal((await report(ws)).json.cost.totalCents, 120_000, "the stale save changed nothing");
  });
  // @relation(US-352-AC2, scope=range_end)

  // @relation(US-352-AC4, scope=range_start)
  test("per-person rows group by member (same display name = two rows); the PDF audit says per-person rows left", async () => {
    const ws = await h.workspace("Repdup");
    assert.equal(
      (
        await h.call("PUT", "/api/privacy/analytics-setting", {
          token: ws.ownerToken,
          body: { perPerson: true, note: "BV 2026" },
        })
      ).status,
      200,
    );
    const a = await member(ws, "booth_staff", [ws.eventId]);
    const b = await member(ws, "booth_staff", [ws.eventId]);
    const c = await h.owner.connect();
    try {
      await c.query("update app_user set display_name = 'Anna M.' where lower(email) = any($1)", [[a.email, b.email]]);
    } finally {
      c.release();
    }
    for (const m of [a, b]) {
      const l = h.lead(ws.eventId);
      assert.equal(
        (
          await h.call("PUT", `/api/leads/${l.id}`, {
            token: m.token,
            headers: { "x-tenant-id": ws.tenantId },
            body: l,
          })
        ).status,
        200,
      );
    }
    const pp = (await report(ws)).json.figures.perPerson as { kind: string; name: string; conversations: number }[];
    const anna = pp.filter((x) => x.name.startsWith("Anna M."));
    assert.equal(anna.length, 2, JSON.stringify(pp));
    assert.notEqual(anna[0]!.name, anna[1]!.name);
    assert.deepEqual(
      anna.map((x) => x.conversations),
      [1, 1],
    );
    assert.equal((await pdf(ws)).status, 200);
    const audit = (
      await h.call("GET", `/api/audit?entity=event&entityId=${ws.eventId}`, { token: ws.ownerToken })
    ).json.filter((x: any) => x.action === "report.pdf");
    assert.deepEqual([audit[0].diff.perPerson, audit[0].diff.perPersonRows], [true, 2]);
  });
  // @relation(US-352-AC4, scope=range_end)

  // @relation(US-352, scope=range_start)
  test("the read-only role reads the report (team figures, no cost); 'closed' falls back to the start date, no dates = null", async () => {
    const ws = await h.workspace("Repview");
    await putCost(ws, { total: 900 });
    const viewer = await member(ws, "viewer");
    const r = await report(ws, viewer.token);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(
      [r.json.costVisible, r.json.cost, r.json.figures.cost, r.json.previous],
      [false, null, null, null],
    );
    assert.equal((await pdf(ws, undefined, viewer.token)).status, 200);
    assert.equal((await putCost(ws, { total: 1 }, viewer.token)).status, 403, "reading is not managing the cost");
    const sql = sqlFor(ws.tenantId);
    await sql("update event set starts_on = '2026-01-10', ends_on = null where id = $1", [ws.eventId]);
    assert.equal((await report(ws)).json.event.closed, true);
    await sql("update event set starts_on = null, ends_on = null where id = $1", [ws.eventId]);
    assert.equal((await report(ws)).json.event.closed, null);
    assert.ok(!pdfTextRuns((await pdf(ws)).buf).some((s) => s.includes("vorläufig")));
  });
  // @relation(US-352, scope=range_end)

  // @relation(US-352, scope=range_start)
  test("'was it worth it': the previous closed event with a cost (cost per lead / per top lead), only events the reader may see costs of", async () => {
    const { ws, sql } = await fixtureWorkspace("Repprev");
    await putCost(ws, FIXTURE_COST);
    assert.equal((await report(ws)).json.previous, null, "no earlier event yet");
    const mk = async (slug: string, ends: string, totalEur: number | null) => {
      const e = await h.call("POST", "/api/events", {
        token: ws.ownerToken,
        body: { slug, name: `Fair ${slug}`, questionnaire: demoEvent.questionnaire },
      });
      assert.equal(e.status, 201, e.text);
      await sql("update event set starts_on = $2::date - 2, ends_on = $2 where id = $1", [e.json.id, ends]);
      for (const x of FIXTURE.slice(0, 2)) {
        const l = { ...h.lead(e.json.id), contact: { firstName: x.first, lastName: x.last, company: x.company } };
        assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
      }
      await sql("update lead set rating = 'hot', contact_type = 'prospect' where event_id = $1", [e.json.id]);
      if (totalEur !== null)
        assert.equal(
          (
            await h.call("PUT", `/api/events/${e.json.id}/report/cost`, {
              token: ws.ownerToken,
              body: { total: totalEur },
            })
          ).status,
          200,
        );
      return e.json.id as string;
    };
    await mk("old", "2025-03-01", 1000);
    const prevId = await mk("prev", "2025-10-01", 4000);
    await mk("nocost", "2025-12-01", null); // later, but no cost entered: not a comparison
    const r = (await report(ws)).json;
    assert.deepEqual(r.previous, {
      name: "Fair prev",
      endsOn: "2025-10-01",
      perLeadCents: 200_000,
      perTopLeadCents: 200_000,
    });
    const t = pdfTextRuns((await pdf(ws)).buf);
    assert.ok(
      t.some((s) => s.endsWith("ggü. Fair prev")),
      t.join("|"),
    );
    // an event manager of this event only: the previous event is not theirs, no comparison
    const mgr = await member(ws, "event_manager", [ws.eventId]);
    assert.equal((await report(ws, mgr.token)).json.previous, null);
    const both = await member(ws, "event_manager", [ws.eventId, prevId]);
    assert.equal((await report(ws, both.token)).json.previous.name, "Fair prev");
  });
  // @relation(US-352, scope=range_end)
});
// @relation(US-352, scope=range_end)
