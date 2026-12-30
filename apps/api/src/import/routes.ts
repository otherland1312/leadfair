// @relation(US-316, scope=file)
// Organiser export import: upload in parts -> parse -> column mapping (remembered per
// organiser) -> dry-run summary -> import -> per-row result (table + CSV download) -> undo.
//   POST /api/events/:id/imports            start an upload {fileName, bytes, parts, organiser?}
//   PUT  /api/imports/:id/parts/:n          one part {data: base64} (<= 640 KB, under the 1 MB body cap); the last
//                                           part parses the file (rows stored, the bytes dropped)
//   GET  /api/imports/:id                   state, headers, 5 preview rows, mapping (remembered / guessed), summary
//   POST /api/imports/:id/dry-run           {organiser, mapping, options} -> summary + the rows that need a look
//   POST /api/imports/:id/import            same body; saves the mapping for the organiser, applies, -> summary
//   GET  /api/imports/:id/rows              per-row result (?outcome=, offset, limit)
//   GET  /api/imports/:id/result.csv        per-row result as CSV (formula-safe cells)
//   POST /api/imports/:id/undo              within the undo window
//   GET  /api/events/:id/imports            imports of an event;  GET /api/import-mappings  remembered mappings
// Authorisation: lead.capture + lead.update on the event (event managers and admins; never booth staff).
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { inEventScope } from "@leadfair/policy";
import { validate } from "@leadfair/questionnaire-engine";
import { fail, uuidParam, type App, type RouteHelpers, type Ctx } from "../http/index.ts";
import { toCsv } from "../export.ts";
import * as repo from "../repo.ts";
import {
  applicableMapping,
  detectOrganiser,
  guessMapping,
  organiserKey,
  ORGANISERS,
  rowValues,
  TARGETS,
  type Mapping,
  type RowValues,
} from "./columns.ts";
import { ImportFileError, LIMITS, detectKind, parseFile } from "./parse.ts";
import { applyImport, planRows, summarise, undoImport, type PlannedRow } from "./plan.ts";

export const PART_BYTES = 640 * 1024;
const MappingBody = z
  .partialRecord(z.enum(TARGETS), z.string().min(1).max(200))
  .refine((m) => new Set(Object.values(m)).size === Object.values(m).length, "a column can feed one field only");
export const RunBody = z
  .object({
    organiser: z.string().max(80).trim().min(1),
    mapping: MappingBody,
    // off by default: only visitors our team scanned unless the CRM admin decides otherwise (Art. 25)
    options: z
      .object({ createUnmatched: z.boolean().default(false) })
      .strict()
      .default({ createUnmatched: false }),
    /** save the column mapping for this organiser (the console asks first when the mapping loses data) */
    remember: z.boolean().default(false),
  })
  .strict();

/** Reason codes in words (CSV download; the console has its own DE/EN texts). */
export function reasonText(reason: string | null): string {
  if (!reason) return "";
  if (reason.includes("|")) return reason.split("|").map(reasonText).join(" ");
  const [code, param] = reason.split(":", 2);
  switch (code) {
    case "no_identity":
      return "No badge ID, name or e-mail: nothing to match or create.";
    case "bad_email_only":
      return "Only an e-mail that is not a valid address: nothing to match or create.";
    case "bad_email":
      return "The e-mail is not a valid address and was left out.";
    case "same_badge_as_row":
      return `Same badge ID as row ${param}.`;
    case "same_email_as_row":
      return `Same e-mail as row ${param}.`;
    case "nothing_new":
      return "Already complete: nothing to fill.";
    case "not_scanned":
      return "Not scanned by your team; adding unscanned visitors is switched off.";
    case "changed_since":
      return "Changed after the import; kept.";
    case "in_crm":
      return "Already in the CRM; kept.";
    case "without_answers":
      return "Imported without answers to the required questions (organiser export).";
    case "by_email":
      return "Matched by e-mail only: check that it is the same person.";
    case "earlier_import":
      return "Same visitor as in an earlier import of this event.";
    case "name_conflict":
      return `The scanned badge belongs to ${param || "someone else"}: a conversation of its own, sent to duplicate review.`;
    case "kept_changed":
      return "Worked on after the import; kept at undo.";
    default:
      return code ?? "";
  }
}

const FORMULA = /^(?:[=@\t\r]|[+-](?![\d ()./-]*$))/;
export function semicolonCsv(t: { header: (string | number)[]; rows: (string | number)[][] }): string {
  const cell = (v: string | number) => {
    const x = String(v ?? "");
    return `"${(FORMULA.test(x) ? `'${x}` : x).replace(/"/g, '""')}"`;
  };
  return [t.header, ...t.rows].map((r) => r.map(cell).join(";")).join("\r\n");
}

/** A deadlock or serialization failure against a concurrent CRM push is retried (twice), never a 500. */
async function retryOnConflict<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i < 2 && ["40P01", "40001"].includes((e as { code?: string }).code ?? "")) continue;
      throw e;
    }
  }
}

export function registerImportRoutes(app: App, d: { db: Db; jobs: JobRunner }, h: RouteHelpers) {
  const { db, jobs } = d;
  const { need, body, ctxOf } = h;

  async function eventFor(c: Ctx, eventId: string) {
    const p = need(c, "lead.update", { eventId });
    need(c, "lead.capture", { eventId });
    if (!inEventScope(p, eventId)) fail(404, "not found");
    const ev = await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, eventId));
    if (!ev) fail(404, "not found");
    return { p, ev: ev! };
  }

  async function jobFor(c: Ctx) {
    const id = uuidParam(c, "id");
    const p0 = need(c, "lead.update");
    const job = (
      await db.read(p0.tenantId, (q) =>
        q.query("select * from import_job where tenant_id = $1 and id = $2", [p0.tenantId, id]),
      )
    ).rows[0];
    if (!job || !inEventScope(p0, job.event_id)) fail(404, "not found");
    const { p, ev } = await eventFor(c, job.event_id);
    return { p, ev, job };
  }

  const view = (job: any) => ({
    id: job.id,
    eventId: job.event_id,
    organiser: job.organiser,
    fileName: job.file_name,
    fileKind: job.file_kind,
    status: job.status,
    headers: job.headers ?? [],
    rowCount: job.row_count,
    mapping: job.mapping,
    options: job.options,
    summary: job.summary,
    error: job.error,
    createdAt: job.created_at,
    importedAt: job.imported_at,
    undoUntil: job.undo_until,
    undoneAt: job.undone_at,
    canUndo: job.status === "imported" && job.undo_until && new Date(job.undo_until).getTime() > Date.now(),
  });

  app.post("/api/events/:id/imports", async (c) => {
    const { p, ev } = await eventFor(c, uuidParam(c, "id"));
    const b = await body(c, ImportCreateBody);
    if (b.parts !== Math.ceil(b.bytes / PART_BYTES))
      fail(400, "parts must be ceil(bytes / 655360)", { partBytes: PART_BYTES });
    const name = b.fileName.replace(/[\u0000-\u001f\u007f/\\]/g, "_");
    const kind = /\.xlsx$/i.test(name) ? "xlsx" : "csv";
    const org = b.organiser ?? "Organiser";
    const id = randomUUID();
    await db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        "insert into import_job (tenant_id, id, event_id, organiser, organiser_key, file_name, file_kind, bytes_expected, parts_expected, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        [p.tenantId, id, ev.id, org, organiserKey(org), name, kind, b.bytes, b.parts, p.ref],
      );
      await tx.audit("import.started", "import_job", id, { eventId: ev.id, bytes: b.bytes, kind });
    });
    return c.json({ id, partBytes: PART_BYTES }, 201);
  });

  app.put("/api/imports/:id/parts/:n", async (c) => {
    const { p, job } = await jobFor(c);
    const n = Number(c.req.param("n"));
    if (!Number.isInteger(n) || n < 0 || n >= job.parts_expected) fail(404, "not found");
    if (job.status !== "uploading") fail(409, "the file is already complete");
    const b = await body(c, ImportPartBody);
    const data = Buffer.from(b.data, "base64");
    const last = n === job.parts_expected - 1;
    if (data.length > PART_BYTES || (!last && data.length !== PART_BYTES))
      fail(400, "wrong part size", { partBytes: PART_BYTES });
    const done = await db.command(ctxOf(c, p), async (tx) => {
      const cur = (
        await tx.q("select status from import_job where tenant_id = $1 and id = $2 for update", [p.tenantId, job.id])
      ).rows[0];
      if (cur.status !== "uploading") fail(409, "the file is already complete");
      await tx.q(
        "insert into import_part (tenant_id, job_id, n, data) values ($1, $2, $3, $4) on conflict (tenant_id, job_id, n) do update set data = excluded.data",
        [p.tenantId, job.id, n, data],
      );
      const parts = (
        await tx.q("select n, data from import_part where tenant_id = $1 and job_id = $2 order by n", [
          p.tenantId,
          job.id,
        ])
      ).rows;
      await tx.q("update import_job set parts_received = $3 where tenant_id = $1 and id = $2", [
        p.tenantId,
        job.id,
        parts.length,
      ]);
      if (parts.length < job.parts_expected) return false;
      const bytes = Buffer.concat(parts.map((x) => x.data as Buffer));
      if (bytes.length !== job.bytes_expected) fail(400, "the parts do not add up to the announced size");
      let parsed;
      try {
        const kind = detectKind(job.file_name, bytes);
        parsed = { kind, ...parseFile(kind, bytes) };
      } catch (e) {
        if (!(e instanceof ImportFileError)) throw e;
        await tx.q("delete from import_part where tenant_id = $1 and job_id = $2", [p.tenantId, job.id]);
        await tx.q("update import_job set status = 'failed', error = $3 where tenant_id = $1 and id = $2", [
          p.tenantId,
          job.id,
          e.code,
        ]);
        await tx.audit("import.file_rejected", "import_job", job.id, { code: e.code });
        return "failed";
      }
      // remembered mapping of the organiser (or the one the headers look like), else a guess from the header names
      const detected = detectOrganiser(parsed.headers, job.file_name);
      const key = job.organiser === "Organiser" && detected ? detected : job.organiser_key;
      const remembered = (
        await tx.q("select organiser, mapping from import_mapping where tenant_id = $1 and organiser_key = $2", [
          p.tenantId,
          key,
        ])
      ).rows[0];
      const known = ORGANISERS.find((o) => o.key === key);
      const organiser = remembered?.organiser ?? (job.organiser === "Organiser" && known ? known.name : job.organiser);
      const mapping = remembered ? applicableMapping(remembered.mapping, parsed.headers) : guessMapping(parsed.headers);
      await tx.q("delete from import_part where tenant_id = $1 and job_id = $2", [p.tenantId, job.id]);
      await tx.q(
        `insert into import_row (tenant_id, job_id, n, cells) select $1, $2, r.n, array(select jsonb_array_elements_text(r.cells))
         from jsonb_to_recordset($3::jsonb) as r(n int, cells jsonb)`,
        [
          p.tenantId,
          job.id,
          JSON.stringify(parsed.rows.slice(0, LIMITS.rows).map((cells, i) => ({ n: i + 2, cells }))),
        ],
      );
      await tx.q(
        "update import_job set status = 'parsed', file_kind = $3, headers = $4, row_count = $5, organiser = $6, organiser_key = $7, mapping = $8, summary = $9 where tenant_id = $1 and id = $2",
        [
          p.tenantId,
          job.id,
          parsed.kind,
          parsed.headers,
          Math.min(parsed.rows.length, LIMITS.rows),
          organiser,
          organiserKey(organiser),
          mapping,
          { truncated: parsed.truncated || parsed.rows.length > LIMITS.rows, remembered: Boolean(remembered) },
        ],
      );
      await tx.audit("import.parsed", "import_job", job.id, {
        rows: Math.min(parsed.rows.length, LIMITS.rows),
        columns: parsed.headers.length,
        remembered: Boolean(remembered),
      });
      return true;
    });
    return c.json({ id: job.id, received: n, complete: done === true, failed: done === "failed" });
  });

  const preview = async (tenantId: string, jobId: string) =>
    (
      await db.read(tenantId, (q) =>
        q.query("select n, cells from import_row where tenant_id = $1 and job_id = $2 order by n limit 5", [
          tenantId,
          jobId,
        ]),
      )
    ).rows.map((r) => ({ n: r.n, cells: r.cells }));

  app.get("/api/imports/:id", async (c) => {
    const { p, job } = await jobFor(c);
    return c.json({
      ...view(job),
      preview: job.status === "parsed" || job.status === "imported" ? await preview(p.tenantId, job.id) : [],
      targets: TARGETS,
    });
  });

  const allRows = async (q: Parameters<Parameters<Db["read"]>[1]>[0], tenantId: string, jobId: string) =>
    (
      await q.query("select n, cells from import_row where tenant_id = $1 and job_id = $2 order by n", [
        tenantId,
        jobId,
      ])
    ).rows.map((r) => ({ n: r.n as number, cells: r.cells as string[] }));

  const checkMapping = (headers: string[], m: Mapping) => {
    for (const [, hname] of Object.entries(m))
      if (!headers.includes(hname!)) fail(400, "the mapping names a column that is not in the file", { column: hname });
    if (!m.badgeId && !m.email && !m.lastName && !m.fullName)
      fail(422, "map at least the badge ID, the e-mail or the name");
  };
  const needsLook = (plan: PlannedRow[]) =>
    plan
      .filter(
        (r) =>
          r.outcome === "error" ||
          r.outcome === "duplicate" ||
          r.via === "email" ||
          (r.reason ?? "").includes("name_conflict"),
      )
      .slice(0, 100);

  /** what the mapping loses or what the import will do that the CRM admin must know before importing */
  const warningsOf = (plan: PlannedRow[], values: Map<number, RowValues>, m: Mapping, answersMissing: boolean) => {
    const live = plan.filter((r) => r.outcome !== "error");
    const vs = live.map((r) => values.get(r.n)!);
    const w: { code: string; n: number; lossy: boolean }[] = [];
    const noLast = vs.filter((v) => !v.contact.lastName).length;
    if (noLast)
      w.push({
        code: m.lastName || m.fullName ? "rows_without_last_name" : "no_last_name_column",
        n: noLast,
        lossy: true,
      });
    const shortened = vs.filter((v) => v.badgeShortened).length;
    if (shortened) w.push({ code: "badge_shortened", n: shortened, lossy: true });
    const phones = vs.filter(
      (v) => /^[1-9]\d{6,}$/.test(v.contact.phone ?? "") || /^[1-9]\d{6,}$/.test(v.contact.mobile ?? ""),
    ).length;
    if (phones) w.push({ code: "phone_lost_zero", n: phones, lossy: false });
    const created = plan.filter((r) => r.outcome === "created").length;
    if (answersMissing && created) w.push({ code: "without_answers", n: created, lossy: false });
    return w;
  };

  app.post("/api/imports/:id/dry-run", async (c) => {
    const { p, ev, job } = await jobFor(c);
    if (job.status !== "parsed") fail(409, job.status === "imported" ? "already imported" : "the file is not ready");
    const b = await body(c, RunBody);
    checkMapping(job.headers, b.mapping);
    const { plan, values } = await db.read(p.tenantId, async (q) =>
      planRows(q, p.tenantId, job.event_id, job.headers, await allRows(q, p.tenantId, job.id), b.mapping, b.options),
    );
    const summary = summarise(plan);
    const warnings = warningsOf(plan, values, b.mapping, !validate(ev.questionnaire, {}).canComplete);
    return c.json({
      summary,
      warnings,
      lossy: warnings.some((w) => w.lossy),
      rows: needsLook(plan),
      sample: plan.slice(0, 5),
    });
  });

  app.post("/api/imports/:id/import", async (c) => {
    const { p, ev, job } = await jobFor(c);
    const b = await body(c, RunBody);
    checkMapping(job.headers, b.mapping);
    const traceId = (c.get("traceId") as string | undefined) ?? randomUUID();
    const out = await retryOnConflict(() =>
      db.command(ctxOf(c, p), async (tx) => {
        await tx.q("select set_config('statement_timeout', '30s', true)");
        const cur = (
          await tx.q("select status from import_job where tenant_id = $1 and id = $2 for update", [p.tenantId, job.id])
        ).rows[0];
        if (cur.status !== "parsed")
          fail(409, cur.status === "imported" ? "already imported" : "the file is not ready");
        const rows = await allRows(tx.client, p.tenantId, job.id);
        const { plan, undoUntil } = await applyImport(jobs, tx, {
          jobId: job.id,
          ev,
          organiser: b.organiser,
          headers: job.headers,
          rows,
          mapping: b.mapping,
          opts: b.options,
          principalRef: p.ref,
          traceId,
        });
        const summary = { ...summarise(plan), truncated: Boolean(job.summary?.truncated) };
        if (b.remember)
          await tx.q(
            `insert into import_mapping (tenant_id, organiser_key, organiser, mapping, headers, updated_by) values ($1, $2, $3, $4, $5, $6)
         on conflict (tenant_id, organiser_key) do update set organiser = excluded.organiser, mapping = excluded.mapping, headers = excluded.headers, updated_by = excluded.updated_by, updated_at = now()`,
            [p.tenantId, organiserKey(b.organiser), b.organiser, b.mapping, job.headers, p.ref],
          );
        await tx.q(
          "update import_job set status = 'imported', organiser = $3, organiser_key = $4, mapping = $5, options = $6, summary = $7, imported_at = now(), imported_by = $8, undo_until = $9, purge_after = now() + interval '30 days' where tenant_id = $1 and id = $2",
          [p.tenantId, job.id, b.organiser, organiserKey(b.organiser), b.mapping, b.options, summary, p.ref, undoUntil],
        );
        await tx.audit("import.applied", "import_job", job.id, {
          eventId: ev.id,
          organiser: organiserKey(b.organiser),
          ...summary,
        });
        return { summary, undoUntil };
      }),
    );
    return c.json({ id: job.id, status: "imported", ...out });
  });

  app.get("/api/imports/:id/rows", async (c) => {
    const { p, job } = await jobFor(c);
    const outcome = c.req.query("outcome");
    if (outcome && !["matched", "created", "duplicate", "error", "skipped"].includes(outcome))
      fail(400, "unknown outcome");
    const limit = Math.min(500, Math.max(1, Number(c.req.query("limit") ?? 100) || 100));
    const offset = Math.max(0, Number(c.req.query("offset") ?? 0) || 0);
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        `select r.n, r.outcome, r.reason, r.lead_id, r.undone, r.cells, l.contact, l.deleted_at is not null as removed
         from import_row r left join lead l on l.tenant_id = r.tenant_id and l.id = r.lead_id
         where r.tenant_id = $1 and r.job_id = $2 and ($3::text is null or r.outcome = $3) order by r.n limit $4 offset $5`,
        [p.tenantId, job.id, outcome ?? null, limit, offset],
      ),
    );
    // the conversation's current values; rows without one (duplicate, error, skipped) show the file's values
    const fromFile = (cells: string[]) => (job.mapping ? rowValues(job.headers ?? [], cells, job.mapping).contact : {});
    return c.json(
      r.rows.map((x) => {
        const ct =
          x.contact && !x.removed && (x.outcome === "matched" || x.outcome === "created")
            ? x.contact
            : fromFile(x.cells);
        return {
          n: x.n,
          outcome: x.outcome,
          reason: x.reason,
          leadId: x.removed ? null : x.lead_id,
          undone: x.undone,
          name: [ct.firstName, ct.lastName].filter(Boolean).join(" ") || null,
          company: ct.company ?? null,
        };
      }),
    );
  });

  app.get("/api/imports/:id/result.csv", async (c) => {
    const { p, job } = await jobFor(c);
    if (job.status !== "imported" && job.status !== "undone") fail(409, "not imported yet");
    const rows = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select n, cells, outcome, reason, undone from import_row where tenant_id = $1 and job_id = $2 order by n",
          [p.tenantId, job.id],
        ),
      )
    ).rows;
    const headers: string[] = job.headers ?? [];
    const table = {
      header: ["Row", "Result", "Reason", "Undone", ...headers],
      rows: rows.map((r) => [
        r.n,
        r.outcome ?? "",
        reasonText(r.reason),
        r.undone ? "yes" : "",
        ...headers.map((_, i) => (r.cells as string[])[i] ?? ""),
      ]),
    };
    // German Excel opens ";"-separated files; the same formula-safe cells as toCsv
    const csv = c.req.query("lang") === "de" ? semicolonCsv(table) : toCsv(table);
    await db.command(ctxOf(c, p), (tx) =>
      tx.audit("import.result_downloaded", "import_job", job.id, { rows: rows.length }),
    );
    c.header("content-type", "text/csv; charset=utf-8");
    c.header("content-disposition", `attachment; filename="import-result.csv"`);
    return c.body(`﻿${csv}`);
  });

  app.post("/api/imports/:id/undo", async (c) => {
    const { p, job } = await jobFor(c);
    const out = await retryOnConflict(() =>
      db.command(ctxOf(c, p), async (tx) => {
        const cur = (
          await tx.q("select status, undo_until from import_job where tenant_id = $1 and id = $2 for update", [
            p.tenantId,
            job.id,
          ])
        ).rows[0];
        if (cur.status === "undone") fail(409, "already undone");
        if (cur.status !== "imported") fail(409, "not imported");
        if (!cur.undo_until || new Date(cur.undo_until).getTime() <= Date.now())
          fail(409, "undo_expired", { message: "The undo window has passed: the conversations went to the CRM." });
        const r = await undoImport(jobs, tx, job.id);
        await tx.q(
          "update import_job set status = 'undone', undone_at = now(), undone_by = $3 where tenant_id = $1 and id = $2",
          [p.tenantId, job.id, p.ref],
        );
        await tx.audit("import.undone", "import_job", job.id, {
          removed: r.removed,
          restored: r.restored,
          kept: r.kept.length,
        });
        return r;
      }),
    );
    return c.json({ id: job.id, status: "undone", ...out });
  });

  app.get("/api/events/:id/imports", async (c) => {
    const { p, ev } = await eventFor(c, uuidParam(c, "id"));
    const r = await db.read(p.tenantId, (q) =>
      q.query("select * from import_job where tenant_id = $1 and event_id = $2 order by created_at desc limit 50", [
        p.tenantId,
        ev.id,
      ]),
    );
    return c.json(r.rows.map(view));
  });

  app.get("/api/import-mappings", async (c) => {
    const p = need(c, "lead.update");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select organiser_key, organiser, mapping, headers, updated_at from import_mapping where tenant_id = $1 order by updated_at desc limit 100",
        [p.tenantId],
      ),
    );
    const remembered = r.rows.map((x) => ({
      key: x.organiser_key,
      organiser: x.organiser,
      mapping: x.mapping,
      updatedAt: x.updated_at,
    }));
    return c.json({ remembered, known: ORGANISERS.map((o) => ({ key: o.key, organiser: o.name })) });
  });
}

/** Retention: jobs (with their file rows) are deleted after purge_after. Called by the setup sweep. */
export async function purgeImports(tx: {
  q: (s: string, p: unknown[]) => Promise<{ rowCount: number | null }>;
  ctx: { tenantId: string };
}) {
  const r = await tx.q(
    "delete from import_job where tenant_id = $1 and (purge_after < now() or (status in ('uploading', 'failed') and created_at < now() - interval '1 day'))",
    [tx.ctx.tenantId],
  );
  return r.rowCount ?? 0;
}

// Request bodies, named so the public API (/v1) validates and documents the same schema
/** POST /api/events/:id/imports */
export const ImportCreateBody = z
  .object({
    fileName: z.string().max(200).trim().min(1),
    bytes: z.number().int().min(1).max(LIMITS.fileBytes),
    parts: z.number().int().min(1).max(64),
    organiser: z.string().max(80).trim().min(1).optional(),
  })
  .strict();
/** PUT /api/imports/:id/parts/:n */
export const ImportPartBody = z
  .object({
    data: z
      .string()
      .regex(/^[A-Za-z0-9+/]+={0,2}$/)
      .max(Math.ceil(PART_BYTES / 3) * 4),
  })
  .strict();
