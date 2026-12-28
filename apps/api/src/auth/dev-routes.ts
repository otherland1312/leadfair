// Dev and test sign-in (AUTH_MODE=dev only; refused in production). Production sign-in goes through the
// OIDC provider (ADR-013). Registered only when the server runs with a DevAuthProvider.
import { z } from "zod";
import type { CrmResolver } from "../crm/resolver.ts";
import type { App, RouteHelpers } from "../http/index.ts";
import { DEV_ISSUER, type DevAuthProvider } from "./providers.ts";

export function registerDevRoutes(app: App, d: { devAuth: DevAuthProvider; crm: CrmResolver }, h: RouteHelpers) {
  const { need, body, fail } = h;
  const { crm } = d;
  const dev = d.devAuth;
  app.post("/api/dev/login", async (c) => {
    const b = await body(c, z.object({ email: z.email(), mfa: z.boolean().optional() }));
    return c.json({ token: await dev.issue(b.email, { mfa: b.mfa }), issuer: DEV_ISSUER });
  });
  // Put the workspace's demo (fake) CRM into an outage from a test, so the booth's "CRM paused" state is
  // proven end to end. Only the fake CRM; owner or admin of the workspace.
  app.post("/api/dev/fake-crm/outage", async (c) => {
    const p = need(c, "integration.manage");
    const b = await body(c, z.object({ down: z.union([z.literal(503), z.literal(401), z.null()]) }));
    if (crm.cfg.fallback !== "fake") fail(409, "no demo CRM in this environment");
    crm.forTenant(p.tenantId).down = b.down === null ? null : { status: b.down };
    return c.json({ down: b.down });
  });
}
