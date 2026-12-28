// Shared pieces of the /v1 routes: dependencies, opaque keyset cursors.
import type { Edition } from "../config/index.ts";
import type { Db } from "@leadfair/db";
import type { EgressPolicy } from "@leadfair/egress";
import type { JobRunner } from "@leadfair/jobs";
import type { Keyring } from "../crm/secrets.ts";
import type { WebhookDeliverer } from "../webhooks/deliver.ts";
import type { OAuthIssuer } from "./auth.ts";
import { problem } from "./problem.ts";
import { UUID } from "../http/index.ts";

export interface V1Deps {
  db: Db;
  jobs: JobRunner;
  keyring: Keyring;
  oauth: OAuthIssuer;
  /** webhook URL checks at create/update (same rules as delivery) */
  egress: EgressPolicy;
  deliverer: WebhookDeliverer;
  production: boolean;
  /** the whole app: the console bridges (console.ts) call the console's /api routes in-process */
  app?: { request(input: string, init: RequestInit, env?: unknown): Response | Promise<Response> };
  /** the running edition; absent (the offline document): every operation. Billing exists only when hosted */
  edition?: Edition;
  /** endpoint verification fetch (tests); default egressFetch(egress) */
  verifyFetch?: import("@leadfair/egress").EgressFetch;
}

// Cursor = base64url(JSON [scope, sort key as Postgres text, id]). The sort key is the exact
// timestamptz text (microseconds), so keyset paging never skips or repeats rows; the scope binds a
// cursor to its list (and sort order).
const TS = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:\d{2})?)?$/;

export const encodeCursor = (scope: string, k: string, id: string) =>
  Buffer.from(JSON.stringify([scope, k, id])).toString("base64url");

export function decodeCursor(c: string, scope: string): { k: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    if (
      Array.isArray(v) &&
      v.length === 3 &&
      v[0] === scope &&
      typeof v[1] === "string" &&
      TS.test(v[1]) &&
      typeof v[2] === "string" &&
      UUID.test(v[2])
    )
      return { k: v[1], id: v[2] };
  } catch {
    /* fall through */
  }
  return problem(422, "invalid_cursor", "the cursor is not valid for this list (or for these filters)");
}

/** Integer-keyed cursor (sequence columns). */
export function decodeSeqCursor(c: string, scope: string): bigint {
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    if (Array.isArray(v) && v.length === 2 && v[0] === scope && typeof v[1] === "string" && /^\d{1,18}$/.test(v[1]))
      return BigInt(v[1]);
  } catch {
    /* fall through */
  }
  return problem(422, "invalid_cursor", "the cursor is not valid for this list (or for these filters)");
}
export const encodeSeqCursor = (scope: string, seq: string | number | bigint) =>
  Buffer.from(JSON.stringify([scope, String(seq)])).toString("base64url");
