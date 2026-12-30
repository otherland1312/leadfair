// @relation(US-219, scope=file)
// The manual rating is optional and defined per event. The setting (on/off, preset
// Hot / Warm / Cold = default, A / B / C, or 2-5 custom levels) is validated by the API, stored with its levels
// (migration 0797), projected to the phones (sync contract 1.4: events.rating), resolved the same way in SQL and in
// TS (legacy A / B / C by position), and read by the grid (filter, "top level first"), the CRM push (the level's
// CRM value), the exports and the debrief.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ratingConfigOf, ratingIndex } from "../../apps/api/src/rating.ts";
import { harness, type Harness } from "../helpers/harness.ts";
import { allSynced, conversation } from "../crm/crm-helpers.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const CUSTOM = {
  enabled: true,
  scale: "custom",
  levels: [
    { key: "now", label_de: "Sofort anrufen", label_en: "Call now", crm_value: "Hot", tone: "strong" },
    { key: "soon", label_de: "Bald", label_en: "Soon", crm_value: "Warm", tone: "normal" },
    { key: "later", label_de: "Später", label_en: "Later", crm_value: "Warm", tone: "normal" },
    { key: "info", label_de: "Nur Info", label_en: "Info only", crm_value: "Cold", tone: "quiet" },
  ],
};
const patch = (ws: Ws, body: unknown, eventId = ws.eventId) =>
  h.call("PATCH", `/api/events/${eventId}`, { token: ws.ownerToken, body });
const stored = async (ws: Ws, eventId = ws.eventId) =>
  (await h.db.read(ws.tenantId, (q) => q.query("select rating from event where id = $1", [eventId]))).rows[0].rating;

// @relation(US-219-AC6, scope=range_start)
describe("the event's rating setting", () => {
  let ws: Ws;
  before(async () => {
    ws = await h.workspace("RatingSet");
  });

  // @relation(US-219-AC6, scope=range_start)
  test("a new event has the default: on, Hot / Warm / Cold with the Salesforce values", async () => {
    const r = await stored(ws);
    assert.equal(r.enabled, true);
    assert.equal(r.scale, "hot_warm_cold");
    assert.deepEqual(
      r.levels.map((l: any) => [l.key, l.label_en, l.label_de, l.crm_value]),
      [
        ["hot", "Hot", "Heiß", "Hot"],
        ["warm", "Warm", "Warm", "Warm"],
        ["cold", "Cold", "Kalt", "Cold"],
      ],
    );
    const ev = await h.call("GET", `/api/events/${ws.eventId}`, { token: ws.ownerToken });
    assert.equal(ev.json.rating.scale, "hot_warm_cold");
    assert.ok(
      (await h.call("GET", "/api/events", { token: ws.ownerToken })).json.every(
        (e: any) => e.rating?.levels?.length === 3,
      ),
      "the event list carries the scale too",
    );
  });
  // @relation(US-219-AC6, scope=range_end)

  // @relation(US-219-AC6, scope=range_start)
  test("presets are stored with their levels; a custom scale keeps its order, labels and CRM values; off is kept", async () => {
    let r = await patch(ws, { rating: { enabled: true, scale: "abc" } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(
      (await stored(ws)).levels.map((l: any) => l.key + "=" + l.crm_value),
      ["A=A", "B=B", "C=C"],
    );
    // a preset never takes levels from the body
    r = await patch(ws, { rating: { enabled: true, scale: "hot_warm_cold", levels: CUSTOM.levels } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(
      (await stored(ws)).levels.map((l: any) => l.key),
      ["hot", "warm", "cold"],
    );
    r = await patch(ws, { rating: CUSTOM });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.rating, CUSTOM, "the answer carries the stored setting");
    await patch(ws, { rating: { ...CUSTOM, enabled: false } });
    assert.equal((await stored(ws)).enabled, false);
    assert.equal((await stored(ws)).levels.length, 4, "switching off keeps the levels for later");
    const audit = (
      await h.db.read(ws.tenantId, (q) =>
        q.query(
          "select diff from audit_log where tenant_id = $1 and action = 'event.updated' order by ts desc limit 1",
          [ws.tenantId],
        ),
      )
    ).rows[0];
    assert.deepEqual(audit.diff.rating, { enabled: false, scale: "custom", levels: 4 });
  });
  // @relation(US-219-AC6, scope=range_end)

  // @relation(US-219-AC6, scope=range_start)
  test("validation: 2-5 levels, unique keys, labels and CRM value required, no unknown fields", async () => {
    const lv = (key: string) => ({ key, label_de: key, label_en: key, crm_value: key });
    const bad = [
      { enabled: true, scale: "custom" },
      { enabled: true, scale: "custom", levels: [lv("a")] },
      { enabled: true, scale: "custom", levels: ["a", "b", "c", "d", "e", "f"].map(lv) },
      { enabled: true, scale: "custom", levels: [lv("a"), lv("a")] },
      { enabled: true, scale: "custom", levels: [lv("a"), { ...lv("b"), crm_value: "" }] },
      { enabled: true, scale: "custom", levels: [lv("a"), { ...lv("b"), label_en: " " }] },
      { enabled: true, scale: "custom", levels: [lv("a"), lv("not a key!")] },
      { enabled: true, scale: "fancy" },
      { enabled: "yes" },
      { enabled: true, scale: "abc", extra: 1 },
    ];
    const before = await stored(ws);
    for (const b of bad) assert.equal((await patch(ws, { rating: b })).status, 400, JSON.stringify(b));
    assert.deepEqual(await stored(ws), before, "nothing changed");
    // defaults: an empty object = on, Hot / Warm / Cold
    assert.equal((await patch(ws, { rating: {} })).status, 200);
    assert.equal((await stored(ws)).scale, "hot_warm_cold");
  });
  // @relation(US-219-AC6, scope=range_end)

  // @relation(US-421-AC3, scope=range_start)
  test("/v1 parity: PATCH /v1/events/{eventId} takes the same rating setting", async () => {
    const r = await h.call("PATCH", `/v1/events/${ws.eventId}`, {
      token: ws.ownerToken,
      body: { rating: { enabled: true, scale: "abc" } },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal((await stored(ws)).scale, "abc");
    const bad = await h.call("PATCH", `/v1/events/${ws.eventId}`, {
      token: ws.ownerToken,
      body: { rating: { enabled: true, scale: "custom", levels: [] } },
    });
    assert.ok([400, 422].includes(bad.status), bad.text);
    assert.equal(bad.headers.get("content-type"), "application/problem+json");
    assert.equal((await patch(ws, { rating: {} })).status, 200);
  });
  // @relation(US-421-AC3, scope=range_end)

  // @relation(US-111-AC1, scope=range_start)
  test("a clone keeps the rating setting", async () => {
    assert.equal((await patch(ws, { rating: CUSTOM })).status, 200);
    const c = await h.call("POST", `/api/events/${ws.eventId}/clone`, {
      token: ws.ownerToken,
      body: { slug: `rated-${randomUUID().slice(0, 6)}`, name: "Rated clone" },
    });
    assert.equal(c.status, 201, c.text);
    assert.deepEqual(await stored(ws, c.json.id), CUSTOM);
    assert.equal((await patch(ws, { rating: {} })).status, 200);
  });
  // @relation(US-111-AC1, scope=range_end)

  test("sync contract 1.4: the setting reaches the phones in events.rating (projection and sync database)", async () => {
    assert.equal((await patch(ws, { rating: CUSTOM })).status, 200);
    const proj = async () =>
      (
        await h.owner.query("select rating from sync.event_v where tenant_id = $1 and id = $2", [
          ws.tenantId,
          ws.eventId,
        ])
      ).rows[0]?.rating;
    assert.deepEqual(await proj(), CUSTOM);
    assert.equal((await patch(ws, { rating: { enabled: false, scale: "abc" } })).status, 200);
    assert.equal((await proj()).enabled, false, "a change is projected at once");
    assert.equal((await patch(ws, { rating: {} })).status, 200);
  });
});
// @relation(US-219-AC6, scope=range_end)

// @relation(US-219-AC9, scope=range_start)
describe("resolution, grid, CRM and exports read the event's scale", () => {
  test("SQL lc_rating_index / lc_rating_level and the TS ratingIndex agree (keys, legacy letters by position, off, unknown)", async () => {
    const cfgs = [
      ratingConfigOf(null),
      ratingConfigOf({ enabled: true, scale: "abc" }),
      ratingConfigOf(CUSTOM),
      ratingConfigOf({ ...CUSTOM, levels: CUSTOM.levels.slice(0, 2) }),
      ratingConfigOf({ enabled: false, scale: "hot_warm_cold" }),
    ];
    const values = [null, "A", "B", "C", "hot", "warm", "cold", "now", "later", "info", "D", "x"];
    for (const cfg of cfgs) {
      for (const v of values) {
        const r = (
          await h.owner.query(
            "select lc_rating_index($1::jsonb, $2) as i, lc_rating_level($1::jsonb, $2) ->> 'key' as k",
            [JSON.stringify(cfg), v],
          )
        ).rows[0];
        const i = ratingIndex(cfg, v);
        assert.equal(r.i, i, `${cfg.scale}/${cfg.enabled} ${v}`);
        assert.equal(r.k, i === null ? null : cfg.levels[i]!.key, `${cfg.scale} ${v} key`);
      }
    }
  });

  // @relation(US-219-AC9, US-301-AC1, scope=range_start)
  test("the CRM field and the exports get the level's CRM value; the grid filters by level and puts the top level first", async () => {
    const ws = await h.workspace("RatingCrm");
    assert.equal((await patch(ws, { rating: CUSTOM })).status, 200);
    const legacy = await conversation(h, ws, {
      contact: { firstName: "Lea", lastName: "Legacy", email: "lea@legacy.test", company: "Legacy AG" },
      rating: "A",
    });
    const later = await conversation(h, ws, {
      contact: { firstName: "Lars", lastName: "Later", email: "lars@later.test", company: "Later AG" },
      rating: "later",
    });
    const info = await conversation(h, ws, {
      contact: { firstName: "Ines", lastName: "Info", email: "ines@info.test", company: "Info AG" },
      rating: "info",
    });
    const none = await conversation(h, ws, {
      contact: { firstName: "Nina", lastName: "None", email: "nina@none.test", company: "None AG" },
    });
    await allSynced(h, ws, [legacy.id, later.id, info.id, none.id]);
    const fake = h.fakeCrm(ws.tenantId);
    const crm = (email: string) => [...fake.contacts.values()].find((c) => c.email === email)?.rating;
    assert.deepEqual(
      [crm("lea@legacy.test"), crm("lars@later.test"), crm("ines@info.test"), crm("nina@none.test")],
      ["Hot", "Warm", "Cold", undefined],
      "a stored A = the first level (Call now -> Hot)",
    );
    assert.ok(
      fake.activities.some((a) => /Rating: Call now/.test(a.body)),
      "the activity names the level",
    );
    // grid: top level first, then by position; filter by key, by "top", by "none"
    const grid = async (qs: string) =>
      (await h.call("GET", `/api/office/leads?event=${ws.eventId}&${qs}`, { token: ws.ownerToken })).json;
    const sorted = await grid("sort=rating");
    assert.deepEqual(
      sorted.items.map((r: any) => r.id),
      [legacy.id, later.id, info.id, none.id],
    );
    assert.deepEqual(
      sorted.items.map((r: any) => r.ratingLevel?.key ?? null),
      ["now", "later", "info", null],
    );
    assert.deepEqual(
      sorted.scale.levels.map((l: any) => l.key),
      ["now", "soon", "later", "info"],
      "the grid names the scale for its filter chips",
    );
    assert.deepEqual(
      (await grid("rating=top")).items.map((r: any) => r.id),
      [legacy.id],
    );
    assert.deepEqual(
      (await grid("rating=now")).items.map((r: any) => r.id),
      [legacy.id],
      "a key matches the legacy A that resolves to it",
    );
    assert.deepEqual(
      (await grid("rating=later,none&sort=rating")).items.map((r: any) => r.id),
      [later.id, none.id],
    );
    // lead page: the level and the scale
    const page = (await h.call("GET", `/api/office/leads/${later.id}`, { token: ws.ownerToken })).json;
    assert.deepEqual(
      [page.ratingLevel.key, page.ratingLevel.label.de, page.ratingLevel.crmValue],
      ["later", "Später", "Warm"],
    );
    // exports: the CRM value
    const csv = (await h.call("GET", `/api/leads.csv?event=${ws.eventId}`, { token: ws.ownerToken })).text;
    const lines = csv.slice(1).split("\r\n");
    const header = lines[0]!.split(",").map((x) => JSON.parse(x));
    const rowOf = (id: string) =>
      Object.fromEntries(
        lines
          .find((l) => l.includes(id))!
          .split(/,(?=")/)
          .map((v, i) => [header[i], JSON.parse(v)]),
      );
    assert.deepEqual([rowOf(legacy.id).rating, rowOf(later.id).rating, rowOf(none.id).rating], ["Hot", "Warm", ""]);
    // debrief: "top-rated" = the top level; today by level with labels
    const an = (await h.call("GET", `/api/dashboard/analytics?event=${ws.eventId}`, { token: ws.ownerToken })).json;
    assert.equal(an.aLeads, 1);
    assert.deepEqual(
      an.todayByRating.find((r: any) => r.key === "later"),
      { key: "later", count: 1, label: { en: "Later", de: "Später" } },
    );
    // switched off: no level anywhere, nothing in the CRM rating of new pushes, chips without a scale
    assert.equal((await patch(ws, { rating: { ...CUSTOM, enabled: false } })).status, 200);
    const off = await grid("sort=rating");
    assert.ok(
      off.items.every((r: any) => r.ratingLevel === null),
      "rating off: no level shown",
    );
    assert.equal(off.scale.enabled, false);
    const offCsv = (await h.call("GET", `/api/leads.csv?event=${ws.eventId}`, { token: ws.ownerToken })).text;
    assert.ok(!offCsv.includes('"Hot"'), "exports carry no rating while it is switched off");
  });
  // @relation(US-219-AC9, US-301-AC1, scope=range_end)

  // @relation(US-219-AC9, scope=range_start)
  test("the default scale: a stored B is Warm in the CRM; HubSpot / fake picklists know both presets", async () => {
    const ws = await h.workspace("RatingDefault");
    const b = await conversation(h, ws, {
      contact: { firstName: "Bea", lastName: "Bee", email: "bea@bee.test", company: "Bee AG" },
      rating: "B",
    });
    const w = await conversation(h, ws, {
      contact: { firstName: "Wim", lastName: "Warm", email: "wim@warm.test", company: "Warm AG" },
      rating: "warm",
    });
    await allSynced(h, ws, [b.id, w.id]);
    const fake = h.fakeCrm(ws.tenantId);
    assert.deepEqual([...fake.contacts.values()].map((c) => c.rating).sort(), ["Warm", "Warm"]);
  });
  // @relation(US-219-AC9, scope=range_end)
});
// @relation(US-219-AC9, scope=range_end)
