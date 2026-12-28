// Mail E2E helpers: a workspace that may send mail (paid pass, aged, verified domain through the DNS
// stub file of the E2E server), DOI confirmation shortcut, signed links computed like the server does.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { expect, type APIRequestContext } from "@playwright/test";
import { DNS_STUB_FILE, e2eEnv } from "./env.ts";
import { call, grantPass, uid, until, type workspace } from "./helpers.ts";
import { doiToken, unsubscribeToken } from "../../apps/api/src/mail/tokens.ts";
import { tenantHashKey } from "../../apps/api/src/repo.ts";
import { ServerKeys } from "../../apps/api/src/keys.ts";

type Ws = Awaited<ReturnType<typeof workspace>>;
const HASH_SECRET = () => ServerKeys.fromEnv(e2eEnv()).hashSecret;

let pool: pg.Pool | null = null;
/** owner connection to the E2E database, inside the tenant's RLS context */
export async function owner<T>(tenantId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  pool ??= new pg.Pool({ connectionString: e2eEnv().DATABASE_OWNER_URL, max: 2 });
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    const r = await fn(c);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
export const closeOwner = async () => {
  await pool?.end();
  pool = null;
};

/** writes DNS answers the E2E server's stub resolver reads on every lookup */
export function publishDns(records: { type: string; name: string; value: string }[]) {
  const zone = existsSync(DNS_STUB_FILE) ? JSON.parse(readFileSync(DNS_STUB_FILE, "utf8")) : { txt: {}, mx: {} };
  for (const r of records) {
    if (r.type === "MX") zone.mx[r.name] = [r.value];
    else zone.txt[r.name] = [r.value];
  }
  writeFileSync(DNS_STUB_FILE, JSON.stringify(zone));
}

export async function mailReady(request: APIRequestContext, ws: Ws, domain = `kessler-${uid()}.example`) {
  await grantPass(request, ws);
  await owner(ws.tenantId, (c) =>
    c.query("update tenant set created_at = now() - interval '10 days' where id = $1", [ws.tenantId]),
  );
  const add = await call(request, "POST", "/api/mail/domain", { token: ws.token, body: { domain } });
  expect(add.status, add.text).toBe(201);
  publishDns(add.json.domain.records);
  expect(
    (
      await call(request, "PUT", "/api/mail/policy", {
        token: ws.token,
        body: {
          doiTiming: "on_sync",
          doiReminderDays: 3,
          doiExpiryDays: 14,
          noticeMail: false,
          privacyUrl: "https://kessler.example/datenschutz",
          contactEmail: "datenschutz@kessler.example",
        },
      })
    ).status,
  ).toBe(200);
  expect((await call(request, "POST", "/api/mail/domain/verify", { token: ws.token })).json.active).toBe(true);
  return domain;
}

const marketing = (tenantId: string, leadId: string) =>
  owner(
    tenantId,
    async (c) =>
      (await c.query("select * from consent_record where lead_id = $1 and purpose = 'marketing_email'", [leadId]))
        .rows[0],
  );

/** waits for the DOI mail of a lead, returns its record */
export const doiSent = (ws: Ws, leadId: string) =>
  until(async () => {
    const r = await marketing(ws.tenantId, leadId);
    return r?.doi_sent_at ? r : null;
  });

/** the confirm link path as the DOI mail carries it */
export async function doiPath(ws: Ws, leadId: string) {
  const r = await doiSent(ws, leadId);
  return `/doi/${doiToken(tenantHashKey(HASH_SECRET(), ws.tenantId), ws.tenantId, r.id, new Date(r.doi_expires_at), r.doi_cycle)}`;
}

/** the unsubscribe link path of the lead's DOI mail */
export async function unsubscribePath(ws: Ws, leadId: string) {
  await doiSent(ws, leadId);
  const m = await owner(
    ws.tenantId,
    async (c) => (await c.query("select id from email_message where lead_id = $1 and kind = 'doi'", [leadId])).rows[0],
  );
  return `/u/${unsubscribeToken(tenantHashKey(HASH_SECRET(), ws.tenantId), ws.tenantId, m.id)}`;
}

/** test shortcut for flows after the visitor's DOI click */
export async function confirmDoi(ws: Ws, leadId: string) {
  await doiSent(ws, leadId);
  await owner(ws.tenantId, (c) =>
    c.query(
      "update consent_record set doi_status = 'confirmed', doi_confirmed_at = now() where lead_id = $1 and purpose = 'marketing_email'",
      [leadId],
    ),
  );
}

export const marketingRecord = marketing;
