// The console SPA (apps/console/dist) under /console with a strict CSP; unknown paths get index.html.
import { existsSync, readFileSync } from "node:fs";
import { join, normalize, relative } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { log } from "../obs/log.ts";
import type { ServiceConfig } from "../config/service.ts";
import type { App } from "./index.ts";

export const CONSOLE_DIST = join(import.meta.dirname, "../../../console/dist");

export function serveConsole(app: App, login: ServiceConfig["login"], dist = CONSOLE_DIST) {
  // OIDC sign-in: the console fetches the issuer's discovery document and token endpoint directly
  let idp = "";
  try {
    if (login.mode === "oidc" && login.issuer) idp = ` ${new URL(login.issuer).origin}`;
  } catch {
    idp = "";
  }
  if (!existsSync(join(dist, "index.html"))) {
    log("warn", "console not built: /console is not served (pnpm build:console)", { dist });
    return;
  }
  const index = readFileSync(join(dist, "index.html"), "utf8");
  app.use("/console/*", async (c, next) => {
    // OAuth callback (HubSpot has no PKCE): no referrer leaves the page; the page strips code/state at once
    c.header("referrer-policy", "no-referrer");
    c.header("x-content-type-options", "nosniff");
    c.header("x-frame-options", "DENY");
    c.header(
      "content-security-policy",
      `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'${idp}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
    await next();
  });
  const root = relative(process.cwd(), dist);
  app.use("/console/*", serveStatic({ root, rewriteRequestPath: (p) => p.replace(/^\/console/, "") }));
  app.get("/console/*", (c) => {
    // client-side routes; a missing asset stays a 404
    if (/\.[a-z0-9]{2,12}$/i.test(normalize(c.req.path))) return c.notFound();
    return c.html(index);
  });
  app.get("/console", (c) => c.redirect("/console/"));
}
