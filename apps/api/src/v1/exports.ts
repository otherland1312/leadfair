// @relation(REQ-F-066, scope=file)
// /v1 exports (through the API, SPEC-18 export.ready): asynchronous CSV / XLSX / vCard.
// POST queues a job; the job renders the same rows as the /api downloads (export.ts), seals the file
// with the tenant data key, stores which reports it holds (erasure drops the file), and emits
// export.ready. The file can be fetched for 24 h, then it is purged. Only the requester (or an
// owner/admin) sees an export; the requester's event scope at request time bounds its rows.
import type { Context } from "hono";
import { exportView } from "../privacy/works-council.ts";
import { z } from "zod";
import type { Db, Tx } from "@leadfair/db";
import * as api from "@leadfair/domain/api";
import type { JobRunner } from "@leadfair/jobs";
import { inEventScope, visibleEvents } from "@leadfair/policy";
import type { Principal } from "../auth/principal.ts";
import type { Keyring } from "../crm/secrets.ts";
import { exportTable, toCsv, toVcf, toXlsx, withConversation, type ExportEvent } from "../export.ts";
import { log } from "../obs/log.ts";
import * as repo from "../repo.ts";
import { claimIdempotency, completeIdempotency, IdempotencyKey, requestHash } from "./idempotency.ts";
import { problem } from "./problem.ts";
import { defineOp, type AnyOp } from "./registry.ts";
import { decodeCursor, encodeCursor, type V1Deps } from "./shared.ts";

export const JOB_API_EXPORT = "api.export";
export const EXPORT_TTL_MS = 24 * 3600_000;
/** rows per export file (mutable for tests) */
export const exportLimits = { maxRows: 10_000 };
const PURPOSE = "api_export";
const CONTENT_TYPES = {
  csv: "text/csv; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  vcf: "text/vcard; charset=utf-8",
} as const;

const ExportParams = z.object({ exportId: api.ApiId }).strict();
const ListQuery = z.object({ limit: api.Limit, cursor: api.Cursor.optional() }).strict();

const tenantWide = (p: Principal) => p.role === "owner" || p.role === "admin";

function toExport(r: any): api.ExportResource {
  const expired =
    r.status === "expired" || (r.status === "ready" && r.expires_at && new Date(r.expires_at).getTime() <= Date.now());
  const status = expired ? "expired" : r.status;
  return {
    id: r.id,
    format: r.format,
    eventId: r.event_id ?? null,
    status,
    rowCount: r.row_count ?? null,
    createdAt: new Date(r.created_at).toISOString(),
    readyAt: r.ready_at ? new Date(r.ready_at).toISOString() : null,
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    fileUrl: status === "ready" ? `/v1/exports/${r.id}/file` : null,
  };
}

const COLS =
  "id, format, event_id, status, row_count, created_at, created_at::text as ck, ready_at, expires_at, created_by";

async function purgeExpired(tx: Tx) {
  await tx.q(
    "update api_export set status = 'expired', content = null where tenant_id = $1 and status = 'ready' and expires_at <= now()",
    [tx.ctx.tenantId],
  );
}

export function exportOps(d: V1Deps): AnyOp[] {
  const { db, jobs, keyring } = d;
  const ctx = (c: Context, p: Principal, requestId: string) => ({ tenantId: p.tenantId, actor: p.actor, requestId });
  const visibleTo = (p: Principal, r: any) => tenantWide(p) || r.created_by === p.ref;

  return [
    defineOp({
      method: "post",
      path: "/v1/exports",
      operationId: "createExport",
      summary: "Request an export (CSV, Excel or vCard)",
      description:
        "Asynchronous: answers 202 with the export; poll it or subscribe to `export.ready`. The file stays available for 24 h. An optional `Idempotency-Key` makes retries safe.",
      tags: ["exports"],
      action: "lead.export",
      body: api.ExportCreate,
      headers: [
        {
          name: "Idempotency-Key",
          required: false,
          description: "makes a retried request return the same export",
          schema: IdempotencyKey,
        },
      ],
      responses: {
        202: {
          description: "the queued export",
          schema: api.ExportResource,
          headers: ["Location", "Idempotent-Replayed"],
        },
        409: { description: "a request with this Idempotency-Key is in progress" },
        422: { description: "unknown event or reused Idempotency-Key" },
      },
      links: { 202: { getExport: { operationId: "getExport", parameters: { exportId: "$response.body#/id" } } } },
      async handler({ c, p, body, json, requestId }) {
        const rawKey = c.req.header("idempotency-key");
        const key =
          rawKey === undefined
            ? null
            : IdempotencyKey.safeParse(rawKey).success
              ? rawKey
              : problem(400, "validation_failed", "invalid Idempotency-Key header");
        const scope = key ? { principal: p.ref, operation: "createExport", key, requestHash: requestHash(body) } : null;
        const out = await db.command(ctx(c, p, requestId), async (tx) => {
          if (scope) {
            const claim = await claimIdempotency(tx, scope);
            if (claim.kind === "replay") return { id: claim.resourceId, replayed: true };
          }
          if (body.eventId) {
            const ev = inEventScope(p, body.eventId) ? await repo.getEvent(tx.client, p.tenantId, body.eventId) : null;
            if (!ev)
              problem(422, "unknown_event", "no such event for this caller", {
                errors: [{ path: "body.eventId", message: "unknown event" }],
              });
          }
          const id = (
            await tx.q(
              "insert into api_export (tenant_id, format, event_id, visible_events, created_by) values ($1, $2, $3, $4, $5) returning id",
              [p.tenantId, body.format, body.eventId ?? null, visibleEvents(p), p.ref],
            )
          ).rows[0].id as string;
          await tx.audit("export.requested", "api_export", id, { format: body.format, eventId: body.eventId ?? null });
          await jobs.enqueue(
            tx.client,
            JOB_API_EXPORT,
            { tenantId: p.tenantId, exportId: id },
            { jobKey: `export.${id}` },
          );
          if (scope) await completeIdempotency(tx, scope, id, 202);
          return { id, replayed: false };
        });
        const row = (
          await db.read(p.tenantId, (q) =>
            q.query(`select ${COLS} from api_export where tenant_id = $1 and id = $2`, [p.tenantId, out.id]),
          )
        ).rows[0];
        if (!row || !visibleTo(p, row)) problem(404, "not_found", "no such export");
        return json(202, api.ExportResource, toExport(row), {
          location: `/v1/exports/${out.id}`,
          ...(out.replayed ? { "idempotent-replayed": "true" } : {}),
        });
      },
    }),

    defineOp({
      method: "get",
      path: "/v1/exports",
      operationId: "listExports",
      summary: "List exports (own; owners and admins see all)",
      tags: ["exports"],
      action: "lead.export",
      query: ListQuery,
      responses: { 200: { description: "a page of exports, newest first", schema: api.ExportPage } },
      async handler({ c, p, query, json, requestId }) {
        const cur = query.cursor ? decodeCursor(query.cursor, "exports") : null;
        const rows = await db.command(ctx(c, p, requestId), async (tx) => {
          await purgeExpired(tx);
          return tx.q(
            `select ${COLS} from api_export where tenant_id = $1 and ($2::text is null or created_by = $2)
               and ($3::timestamptz is null or (created_at, id) < ($3::timestamptz, $4::uuid))
             order by created_at desc, id desc limit $5`,
            [p.tenantId, tenantWide(p) ? null : p.ref, cur?.k ?? null, cur?.id ?? null, query.limit + 1],
          );
        });
        const more = rows.rows.length > query.limit;
        const page = rows.rows.slice(0, query.limit);
        const last = page[page.length - 1];
        return json(200, api.ExportPage, {
          data: page.map(toExport),
          nextCursor: more && last ? encodeCursor("exports", last.ck, last.id) : null,
        });
      },
    }),

    defineOp({
      method: "get",
      path: "/v1/exports/{exportId}",
      operationId: "getExport",
      summary: "Get an export",
      tags: ["exports"],
      action: "lead.export",
      params: ExportParams,
      responses: {
        200: { description: "the export", schema: api.ExportResource },
        404: { description: "no such export" },
      },
      async handler({ c, p, params, json, requestId }) {
        const row = await db.command(ctx(c, p, requestId), async (tx) => {
          await purgeExpired(tx);
          return (
            await tx.q(`select ${COLS} from api_export where tenant_id = $1 and id = $2`, [p.tenantId, params.exportId])
          ).rows[0];
        });
        if (!row || !visibleTo(p, row)) problem(404, "not_found", "no such export");
        return json(200, api.ExportResource, toExport(row));
      },
    }),

    defineOp({
      method: "get",
      path: "/v1/exports/{exportId}/file",
      operationId: "getExportFile",
      summary: "Download an export file",
      tags: ["exports"],
      action: "lead.export",
      params: ExportParams,
      responses: {
        200: {
          description: "the file in the export's format",
          contentTypes: ["text/csv", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "text/vcard"],
          headers: ["Content-Disposition"],
        },
        404: { description: "no such export" },
        409: { description: "not ready yet (or failed)" },
        410: { description: "expired (files are kept 24 h)" },
      },
      async handler({ c, p, params, requestId }) {
        await db.command(ctx(c, p, requestId), purgeExpired);
        const out = await db.command(ctx(c, p, requestId), async (tx) => {
          const r = (
            await tx.q(`select ${COLS}, content from api_export where tenant_id = $1 and id = $2`, [
              p.tenantId,
              params.exportId,
            ])
          ).rows[0];
          if (!r || !visibleTo(p, r)) problem(404, "not_found", "no such export");
          if (r.status === "expired") problem(410, "export_expired", "the export expired; request a new one");
          if (r.status !== "ready" || !r.content)
            problem(
              409,
              "export_not_ready",
              r.status === "failed" ? "the export failed; request a new one" : "the export is not ready yet",
            );
          await tx.audit("export.downloaded", "api_export", r.id, { format: r.format, rows: r.row_count });
          return {
            format: r.format as keyof typeof CONTENT_TYPES,
            b64: await keyring.open<string>(p.tenantId, PURPOSE, r.id, r.content, tx.client),
          };
        });
        const ext = out.format;
        return new Response(new Uint8Array(Buffer.from(out.b64, "base64")), {
          status: 200,
          headers: {
            "content-type": CONTENT_TYPES[ext],
            "content-disposition": `attachment; filename="leads-${params.exportId}.${ext}"`,
            "cache-control": "no-store",
          },
        });
      },
    }),
  ];
}

/** The export job: render, seal, store, emit export.ready. Idempotent (only a pending export runs). */
export function registerExportJob(d: { db: Db; jobs: JobRunner; keyring: Keyring }) {
  d.jobs.register(JOB_API_EXPORT, async (payload, jctx) => {
    const tenantId = payload.tenantId;
    const id = payload.exportId;
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return;
    const sys = { tenantId, actor: { type: "system" as const, id: "api-export" } };
    try {
      await d.db.command(sys, async (tx) => {
        const r = (await tx.q("select * from api_export where tenant_id = $1 and id = $2 for update", [tenantId, id]))
          .rows[0];
        if (!r || r.status !== "pending") return;
        const leads = await repo.listLeads(tx.client, tenantId, {
          visible: r.visible_events,
          eventId: r.event_id ?? undefined,
          limit: exportLimits.maxRows + 1,
        });
        // never a silently truncated file
        if (leads.length > exportLimits.maxRows) {
          await tx.q("update api_export set status = 'failed', error = $3 where tenant_id = $1 and id = $2", [
            tenantId,
            id,
            `more than ${exportLimits.maxRows} leads: export one event at a time`,
          ]);
          return;
        }
        const events = new Map<string, ExportEvent>(
          (await repo.listEvents(tx.client, tenantId, r.visible_events)).map((e) => [e.id, e]),
        );
        // @relation(US-335, scope=range_start)
        // derived marketing permission; no capturer while per-person statistics are off
        const rows = await withConversation(
          tx.client,
          tenantId,
          await exportView(
            tx.client,
            tenantId,
            leads.map((l) => ({ lead: l.lead, eventId: l.eventId, sync: l.sync })),
          ),
        );
        // @relation(US-335, scope=range_end)
        const buf =
          r.format === "xlsx"
            ? toXlsx(exportTable(rows, events))
            : Buffer.from(r.format === "vcf" ? toVcf(rows, events) : `﻿${toCsv(exportTable(rows, events))}`, "utf8");
        const sealed = await d.keyring.seal(tenantId, PURPOSE, id, buf.toString("base64"), tx.client);
        const fin = (
          await tx.q(
            "update api_export set status = 'ready', row_count = $3, lead_ids = $4, content = $5, ready_at = now(), expires_at = now() + ($6 || ' milliseconds')::interval where tenant_id = $1 and id = $2 returning event_id",
            [tenantId, id, rows.length, rows.map((x) => x.lead.id), sealed, String(EXPORT_TTL_MS)],
          )
        ).rows[0];
        await tx.audit("lead.exported", "lead", r.event_id ?? "*", {
          format: r.format,
          count: rows.length,
          via: "api",
          exportId: id,
        });
        await tx.q("select webhook_emit('export.ready', $1, $2, $3)", [
          id,
          fin.event_id,
          {
            exportId: id,
            format: r.format,
            eventId: fin.event_id ?? null,
            rowCount: rows.length,
            url: `/v1/exports/${id}/file`,
          },
        ]);
      });
    } catch (e) {
      log(jctx.lastAttempt ? "error" : "warn", "export failed", {
        exportId: id,
        attempt: jctx.attempt,
        err: (e as Error).message,
      });
      if (!jctx.lastAttempt) throw e;
      await d.db.command(sys, (tx) =>
        tx.q(
          "update api_export set status = 'failed', error = 'export failed' where tenant_id = $1 and id = $2 and status = 'pending'",
          [tenantId, id],
        ),
      );
    }
  });
}

/**
 * GDPR erasure: exports that hold the lead are deleted (the file is a copy of personal data).
 * an export that is rendering right now holds its row lock (the job locks it before
 * it reads the leads). Locking every pending export first waits for such a job to commit, so the
 * delete below (a new statement, a new snapshot) sees its lead_ids; a job that starts later waits
 * for this transaction and reads the leads without the erased one.
 */
export async function eraseLeadExports(tx: Tx, leadId: string) {
  await tx.q("select id from api_export where tenant_id = $1 and status = 'pending' order by id for update", [
    tx.ctx.tenantId,
  ]);
  return (
    (await tx.q("delete from api_export where tenant_id = $1 and $2 = any(lead_ids)", [tx.ctx.tenantId, leadId]))
      .rowCount ?? 0
  );
}
