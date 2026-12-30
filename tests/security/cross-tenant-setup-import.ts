// @relation(TST-070, scope=file)
// Part for setup and import: fixture rows in the 0770/0771 tables for both tenants (badge_source,
// setup_notice, import_job, import_part, import_row, import_mapping) and a cross-tenant probe per new route.
import assert from "node:assert/strict";
import type { Harness } from "../helpers/harness.ts";
import { PART_BYTES } from "../../apps/api/src/import/routes.ts";

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Probe = (ctx: { route: string }) => Promise<void>;
export type SetupImportFixture = { importId: string; partialId: string; marker: string };

/** a finished import (job, rows, remembered mapping), a partial upload, the badge source and a notice row */
export async function setupImportFixture(h: Harness, ws: Ws, who: string): Promise<SetupImportFixture> {
  const marker = `Wp7a${who}Visitor`;
  assert.equal(
    (
      await h.call("PUT", `/api/events/${ws.eventId}/badge-setup`, {
        token: ws.ownerToken,
        body: { kind: "vcard", sample: { lastName: `${who}Sample` } },
      })
    ).status,
    200,
  );
  const file = Buffer.from(`Badge ID;Nachname;Firma\r\nLC-1001;${marker};${who} Import AG\r\n`);
  const start = await h.call("POST", `/api/events/${ws.eventId}/imports`, {
    token: ws.ownerToken,
    body: { fileName: `${who}.csv`, bytes: file.length, parts: 1, organiser: `${who} Leads` },
  });
  assert.equal(start.status, 201, start.text);
  assert.equal(
    (
      await h.call("PUT", `/api/imports/${start.json.id}/parts/0`, {
        token: ws.ownerToken,
        body: { data: file.toString("base64") },
      })
    ).status,
    200,
  );
  const run = await h.call("POST", `/api/imports/${start.json.id}/import`, {
    token: ws.ownerToken,
    body: {
      organiser: `${who} Leads`,
      mapping: { badgeId: "Badge ID", lastName: "Nachname", company: "Firma" },
      remember: true,
    },
  });
  assert.equal(run.status, 200, run.text);
  // an upload still in progress keeps its first part
  const partial = await h.call("POST", `/api/events/${ws.eventId}/imports`, {
    token: ws.ownerToken,
    body: { fileName: `${who}-2.csv`, bytes: PART_BYTES + 10, parts: 2 },
  });
  assert.equal(
    (
      await h.call("PUT", `/api/imports/${partial.json.id}/parts/0`, {
        token: ws.ownerToken,
        body: { data: Buffer.alloc(PART_BYTES, 65).toString("base64") },
      })
    ).status,
    200,
  );
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q(
      "insert into setup_notice (tenant_id, event_id, kind, recipients) values ($1, $2, 'consent_text_missing', 1) on conflict do nothing",
      [ws.tenantId, ws.eventId],
    ),
  );
  return { importId: start.json.id, partialId: partial.json.id, marker };
}

export function setupImportProbes(
  getH: () => Harness,
  get: () => {
    A: Ws & { integrationId: string };
    B: Ws & { integrationId: string };
    wa: SetupImportFixture;
    wb: SetupImportFixture;
  },
  noMarkers: (label: string, text: string) => void,
): Record<string, Probe> {
  const h = new Proxy({}, { get: (_t, k) => (getH() as any)[k] }) as Harness;
  const status = async (method: string, path: string, body?: unknown) =>
    (await h.call(method, path, { token: get().A.ownerToken, ...(body !== undefined ? { body } : {}) })).status;
  const foreignEvent = (method: string, suffix: string, body?: unknown) => async () =>
    assert.equal(await status(method, `/api/events/${get().B.eventId}${suffix}`, body), 404);
  const foreignImport = (method: string, suffix: string, body?: unknown) => async () => {
    assert.equal(await status(method, `/api/imports/${get().wb.importId}${suffix}`, body), 404);
    assert.equal(await status(method, `/api/imports/${get().wb.partialId}${suffix}`, body), 404);
  };
  const run = { organiser: "X", mapping: { badgeId: "Badge ID" } };
  return {
    "GET /api/events/:id/badge-setup": foreignEvent("GET", "/badge-setup"),
    "POST /api/events/:id/badge-setup/test": foreignEvent("POST", "/badge-setup/test", { payload: "LC-1001" }),
    "PUT /api/events/:id/badge-setup": async () => {
      await foreignEvent("PUT", "/badge-setup", { kind: "none" })();
      assert.equal(
        (await h.db.read(get().B.tenantId, (q) => q.query("select kind from badge_source"))).rows[0].kind,
        "vcard",
      );
    },
    "PUT /api/events/:id/badge-setup/pretix": foreignEvent("PUT", "/badge-setup/pretix", {
      baseUrl: "https://pretix.example",
      organizer: "o",
      event: "e",
      token: "stolen-token-123",
    }),
    "GET /api/events/:id/setup/checklist": foreignEvent("GET", "/setup/checklist"),
    "GET /api/events/:id/setup/test-lead": foreignEvent("GET", "/setup/test-lead"),
    "POST /api/integrations/:id/mappings/:version/check": async () =>
      assert.equal(await status("POST", `/api/integrations/${get().B.integrationId}/mappings/1/check`), 404),
    "POST /api/integrations/:id/mappings/:version/fix": async () =>
      assert.equal(
        await status("POST", `/api/integrations/${get().B.integrationId}/mappings/1/fix`, {
          object: "Lead",
          field: "Rating",
        }),
        404,
      ),
    "POST /api/events/:id/imports": foreignEvent("POST", "/imports", { fileName: "x.csv", bytes: 10, parts: 1 }),
    "GET /api/events/:id/imports": foreignEvent("GET", "/imports"),
    "PUT /api/imports/:id/parts/:n": async () =>
      assert.equal(await status("PUT", `/api/imports/${get().wb.partialId}/parts/1`, { data: "QQ==" }), 404),
    "GET /api/imports/:id": foreignImport("GET", ""),
    "POST /api/imports/:id/dry-run": foreignImport("POST", "/dry-run", run),
    "POST /api/imports/:id/import": foreignImport("POST", "/import", run),
    "GET /api/imports/:id/rows": foreignImport("GET", "/rows"),
    "GET /api/imports/:id/result.csv": foreignImport("GET", "/result.csv"),
    "POST /api/imports/:id/undo": async () => {
      await foreignImport("POST", "/undo")();
      assert.equal(
        (
          await h.db.read(get().B.tenantId, (q) =>
            q.query("select status from import_job where id = $1", [get().wb.importId]),
          )
        ).rows[0].status,
        "imported",
      );
    },
    "GET /api/import-mappings": async () => {
      const r = await h.call("GET", "/api/import-mappings", { token: get().A.ownerToken });
      noMarkers("import mappings", r.text);
      assert.ok(!r.text.includes("Beta Leads"));
      assert.ok(!r.text.includes(get().wb.marker));
    },
  };
}
