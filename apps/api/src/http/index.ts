// Shared HTTP plumbing for every route module: the typed Hono context, the JSON error helper, UUID
// checks and the helper bag (`need`, `body`, `ctxOf`) that app.ts builds once. Authorization works the
// same on every route: authenticate -> principal -> can(role, action, event scope) -> RLS.
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import type { Action } from "@leadfair/policy";
import type { Membership, Principal } from "../auth/principal.ts";
import type { Identity } from "../auth/providers.ts";

export type Env = {
  Variables: {
    requestId: string;
    traceId: string;
    principal?: Principal;
    identity?: Identity;
    memberships?: Membership[];
  };
};

export type App = Hono<Env>;
export type Ctx = Context<Env>;

export type Status = 400 | 401 | 402 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 500 | 502 | 503;

/**
 * Stop the request with a JSON error `{ error, ...extra }`. A function declaration (not an arrow in a
 * const), so TypeScript narrows after `if (!x) fail(...)` and callers need no `!`.
 */
export function fail(status: Status, error: string, extra: Record<string, unknown> = {}): never {
  throw new HTTPException(status, { res: Response.json({ error, ...extra }, { status }) });
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string | undefined | null): s is string => typeof s === "string" && UUID.test(s);

/** A UUID path parameter, lower-cased; anything else is a 404 (no hint whether the id exists). */
export function uuidParam(c: Ctx, name: string): string {
  const v = c.req.param(name);
  if (!isUuid(v)) fail(404, "not found");
  return v.toLowerCase();
}

export interface CommandCtx {
  tenantId: string;
  actor: Principal["actor"];
  requestId: string;
}

/** Built once in app.ts and handed to every route module. */
export interface RouteHelpers {
  // @relation(REQ-F-097, scope=range_start)
  /** policy gate; returns the principal */
  need: (c: Ctx, action: Action, resource?: { eventId?: string }) => Principal;
  // @relation(REQ-F-097, scope=range_end)
  /** parse and validate the JSON body; 400 on failure */
  body: <T extends z.ZodType>(c: Ctx, schema: T) => Promise<z.infer<T>>;
  /** the command context of a tenant-scoped write */
  ctxOf: (c: Ctx, p: Principal) => CommandCtx;
  fail: typeof fail;
}
