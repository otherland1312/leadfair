// @relation(TST-070, scope=file)
// Part for the console office: a cross-tenant probe per office route (nav counts, office grid, lead page
// extras, card image, delete preview + delete, review queues). The office adds no table, so no fixture rows.
import assert from "node:assert/strict";
import type { Harness } from "../helpers/harness.ts";

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Probe = (ctx: { route: string }) => Promise<void>;
type B = Ws & { leadSynced: string; leadDraft: string; leadCollide: string };

export function officeProbes(
  getH: () => Harness,
  get: () => { A: Ws; B: B },
  noMarkers: (label: string, text: string) => void,
): Record<string, Probe> {
  const h = new Proxy({}, { get: (_t, k) => (getH() as any)[k] }) as Harness;
  const own = (method: string, path: string, body?: unknown) =>
    h.call(method, path, { token: get().A.ownerToken, ...(body !== undefined ? { body } : {}) });
  const bLeadAlive = async () =>
    assert.equal(
      (
        await h.db.read(get().B.tenantId, (q) =>
          q.query("select count(*)::int as n from lead where id = $1 and deleted_at is null", [get().B.leadSynced]),
        )
      ).rows[0].n,
      1,
      "B's lead untouched",
    );
  return {
    "GET /api/console/counts": async () => {
      assert.equal((await own("GET", `/api/console/counts?eventId=${get().B.eventId}`)).status, 404);
      const r = await own("GET", "/api/console/counts");
      assert.equal(r.status, 200);
      noMarkers("counts", r.text.replaceAll(get().B.leadCollide, ""));
    },
    "GET /api/office/leads": async () => {
      const r = await own("GET", "/api/office/leads?limit=200");
      assert.equal(r.status, 200);
      // the collision probe created an A lead with B's id on purpose
      noMarkers("office grid", r.text.replaceAll(get().B.leadCollide, ""));
      assert.equal((await own("GET", `/api/office/leads?event=${get().B.eventId}`)).json.total, 0);
    },
    "GET /api/office/leads/delete-preview": async () => {
      const r = await own("GET", `/api/office/leads/delete-preview?ids=${get().B.leadSynced},${get().B.leadDraft}`);
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.items, []);
      assert.equal(r.json.missing, 2);
    },
    "GET /api/office/leads/:id": async () =>
      assert.equal((await own("GET", `/api/office/leads/${get().B.leadSynced}`)).status, 404),
    "GET /api/office/leads/:id/card": async () =>
      assert.equal((await own("GET", `/api/office/leads/${get().B.leadSynced}/card`)).status, 404),
    "POST /api/office/leads/delete": async () => {
      assert.equal(
        (await own("POST", "/api/office/leads/delete", { ids: [get().B.leadSynced], crm: "delete_written" })).status,
        404,
      );
      await bLeadAlive();
    },
    "GET /api/office/review/low-confidence": async () => {
      const r = await own("GET", "/api/office/review/low-confidence");
      assert.equal(r.status, 200);
      noMarkers("low confidence", r.text.replaceAll(get().B.leadCollide, ""));
      assert.deepEqual((await own("GET", `/api/office/review/low-confidence?event=${get().B.eventId}`)).json.items, []);
    },
    "GET /api/office/review/same-person": async () => {
      const r = await own("GET", "/api/office/review/same-person");
      assert.equal(r.status, 200);
      noMarkers("same person", r.text.replaceAll(get().B.leadCollide, ""));
    },
    "POST /api/office/review/same-person/decide": async () => {
      assert.equal(
        (
          await own("POST", "/api/office/review/same-person/decide", {
            key: `${get().B.leadSynced}|contact:x`,
            decision: "link",
          })
        ).status,
        404,
      );
      await bLeadAlive();
    },
  };
}
