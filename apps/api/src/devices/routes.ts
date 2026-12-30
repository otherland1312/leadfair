// @relation(US-411, US-122-AC3, scope=file)
// Devices. The routes in sync/routes.ts stay (GET /api/devices, POST /api/devices/:id/wipe);
// these add what the console's device list and the lost-phone notice need:
//   POST /api/devices/:id/status     the phone reports its unsent count + app version (own device only)
//   GET  /api/devices/overview       device, person, last seen, app version, unsent; sorted by unsent desc (owner/admin)
import { z } from "zod";
import type { Db } from "@leadfair/db";
import type { App, RouteHelpers } from "../http/index.ts";
import { fail } from "../http/index.ts";

const DeviceId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export function registerDeviceRoutes(app: App, d: { db: Db }, h: RouteHelpers) {
  const { db } = d;

  app.post("/api/devices/:id/status", async (c) => {
    // an ending membership still reports while it drains (lead.capture is its only scope)
    const p = h.need(c, "lead.capture");
    const id = c.req.param("id");
    if (!DeviceId.safeParse(id).success || id === "server") fail(404, "not found");
    const b = await h.body(
      c,
      z.object({ pending: z.number().int().min(0).max(1_000_000), appVersion: z.string().max(40).optional() }).strict(),
    );
    const out = await db.command(h.ctxOf(c, p), async (tx) => {
      await tx.q(
        "insert into device (tenant_id, id, principal, app_version) values ($1, $2, $3, $4) on conflict do nothing",
        [p.tenantId, id, p.ref, b.appVersion ?? null],
      );
      const row = (
        await tx.q("select principal, wipe_requested_at from device where tenant_id = $1 and id = $2 for update", [
          p.tenantId,
          id,
        ])
      ).rows[0];
      if (row.principal !== p.ref) return "foreign" as const;
      if (row.wipe_requested_at) return "wiped" as const;
      await tx.q(
        "update device set pending_count = $3, pending_reported_at = now(), last_seen = now(), app_version = coalesce($4, app_version) where tenant_id = $1 and id = $2",
        [p.tenantId, id, b.pending, b.appVersion ?? null],
      );
      return "ok" as const;
    });
    if (out === "foreign") fail(403, "device belongs to another login");
    if (out === "wiped") fail(410, "wiped", { wipe: true });
    return c.json({ ok: true });
  });

  app.get("/api/devices/overview", async (c) => {
    const p = h.need(c, "member.manage");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        `select d.id, d.principal, d.app_version, d.first_seen, d.last_seen, d.pending_count, d.pending_reported_at, d.wipe_requested_at, d.wiped_at,
                u.email, u.display_name, k.name as key_name,
                (m.user_id is null and k.id is null) as removed
         from device d
         left join app_user u on d.principal like 'user:%' and u.id::text = substr(d.principal, 6)
         left join membership m on m.tenant_id = d.tenant_id and m.user_id = u.id
         -- compared as text: Postgres may evaluate a uuid cast for rows of the other principal kind
         left join api_key k on d.principal like 'apikey:%' and k.tenant_id = d.tenant_id and k.id::text = substr(d.principal, 8)
         where d.tenant_id = $1
         order by coalesce(d.pending_count, 0) desc, d.last_seen desc
         limit 2000`,
        [p.tenantId],
      ),
    );
    return c.json(
      r.rows.map((x) => ({
        id: x.id,
        person: x.display_name ?? x.email ?? (x.key_name ? `device key: ${x.key_name}` : null),
        email: x.email ?? null,
        kind: String(x.principal).startsWith("apikey:") ? "device_key" : "member",
        appVersion: x.app_version,
        firstSeen: x.first_seen,
        lastSeen: x.last_seen,
        pending: x.pending_count === null ? null : Number(x.pending_count),
        pendingReportedAt: x.pending_reported_at,
        wipeRequestedAt: x.wipe_requested_at,
        wipedAt: x.wiped_at,
        memberRemoved: x.removed === true,
      })),
    );
  });
}
