// Console routes as data: the shell (app.tsx) renders the page for a resolved route. Pure, so it is unit-tested.

/** Every console page path. ":id" is a parameter segment. */
export const ROUTES = [
  "/setup",
  "/leads",
  "/leads/:id",
  "/review",
  "/sync-errors",
  "/analytics",
  "/report",
  "/exports",
  "/owners",
  "/webhooks",
  "/teams",
  "/events",
  "/import",
  "/team",
  "/billing",
  "/privacy",
  "/branding",
  "/key-accounts",
  "/profile",
  "/integrations/callback",
] as const;
export type Route = (typeof ROUTES)[number];

/** selfhosted (the default) or hosted, from GET /api/auth/config */
export type Edition = "selfhosted" | "hosted";

/** Pages of the hosted edition only: the self-hosted edition has no billing (its billing API answers 404). */
const HOSTED_ONLY: readonly Route[] = ["/billing"];

export const availableIn = (route: string, edition: Edition) =>
  edition === "hosted" || !HOSTED_ONLY.includes(route as Route);

export type Resolved =
  { kind: "page"; route: Route; params: Record<string, string> } | { kind: "start" } | { kind: "notFound" };

/** "/leads/:id" against a path -> params or null */
export function match(pattern: string, path: string): Record<string, string> | null {
  const a = pattern.split("/").filter(Boolean);
  const b = path.split("/").filter(Boolean);
  if (a.length !== b.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) {
    const pa = a[i]!;
    const pb = b[i]!;
    if (pa.startsWith(":")) out[pa.slice(1)] = decodeURIComponent(pb);
    else if (pa !== pb) return null;
  }
  return out;
}

/** The start path ("/") redirects to the role's start page; an unknown path, or a page the edition lacks, is "not found". */
export function resolveRoute(path: string, edition: Edition = "hosted"): Resolved {
  if (path === "/" || path === "") return { kind: "start" };
  for (const route of ROUTES) {
    const params = match(route, path);
    if (params) return availableIn(route, edition) ? { kind: "page", route, params } : { kind: "notFound" };
  }
  return { kind: "notFound" };
}
