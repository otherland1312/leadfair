// @relation(US-343, scope=file)
// Mail test helpers: a DNS stub for sending-domain verification and a workspace that may send mail
// (paid licence, older than the new-workspace period, verified sending domain).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { StubDns, setDnsResolver } from "../../apps/api/src/mail/dns.ts";
import type { Harness } from "./harness.ts";

export const dnsStub = new StubDns();
setDnsResolver(dnsStub);

type Ws = Awaited<ReturnType<Harness["workspace"]>>;

export const grantPass = (h: Harness, ws: Ws) =>
  h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q(
      "insert into licence (tenant_id, kind, plan_key, status, event_id, staff_limit, device_limit, grace_days, amount_cents, currency, created_by, activated_at, valid_from, valid_until) values ($1, 'event_pass', 'event_s', 'active', $2, 5, 5, 14, 49000, 'eur', 'test', now(), now(), now() + interval '20 days')",
      [ws.tenantId, ws.eventId],
    ),
  );

// @relation(US-343, scope=range_start)
/** The workspace is older than the new-workspace period */
export async function ageWorkspace(h: Harness, ws: Ws, days = 10) {
  const c = await h.owner.connect();
  try {
    await c.query("begin");
    await c.query("select set_config('app.tenant_id', $1, true)", [ws.tenantId]);
    const r = await c.query("update tenant set created_at = now() - make_interval(days => $2) where id = $1", [
      ws.tenantId,
      days,
    ]);
    await c.query("commit");
    assert.equal(r.rowCount, 1);
  } finally {
    c.release();
  }
}
// @relation(US-343, scope=range_end)

/** Publishes the shown records in the DNS stub (all, or all but `skip`) */
export function publish(records: { key: string; type: string; name: string; value: string }[], skip: string[] = []) {
  for (const r of records) {
    if (skip.includes(r.key)) continue;
    if (r.type === "MX") dnsStub.set("mx", r.name, [r.value]);
    else
      dnsStub.set("txt", r.name, [
        ...(dnsStub.zone.txt?.[r.name] ?? []).filter((v) => !v.startsWith(r.value.slice(0, 8))),
        r.value,
      ]);
  }
}

export async function verifiedDomain(h: Harness, ws: Ws, domain = `kessler-${randomUUID().slice(0, 6)}.example`) {
  const add = await h.call("POST", "/api/mail/domain", { token: ws.ownerToken, body: { domain } });
  assert.equal(add.status, 201, add.text);
  publish(add.json.domain.records);
  const v = await h.call("POST", "/api/mail/domain/verify", { token: ws.ownerToken });
  assert.equal(v.json.active, true, v.text);
  return { domain, records: add.json.domain.records as { key: string; type: string; name: string; value: string }[] };
}

/** paid + aged + verified domain */
export const POLICY = {
  doiTiming: "on_sync",
  doiReminderDays: 3,
  doiExpiryDays: 14,
  noticeMail: false,
  privacyUrl: "https://kessler.example/datenschutz",
  contactEmail: "datenschutz@kessler.example",
};
/** DOI mails need the privacy notice link; the contact is the Reply-To */
export const setPolicy = async (h: Harness, ws: Ws, over: Record<string, unknown> = {}) => {
  const r = await h.call("PUT", "/api/mail/policy", { token: ws.ownerToken, body: { ...POLICY, ...over } });
  assert.equal(r.status, 200, r.text);
};

export async function readyToSend(h: Harness, ws: Ws) {
  await grantPass(h, ws);
  await ageWorkspace(h, ws);
  await setPolicy(h, ws);
  return verifiedDomain(h, ws);
}

/** booth consent (spoken by default; signature optional) */
export const boothConsent = (over: Record<string, unknown> = {}) => ({
  marketingEmail: true,
  capturedAt: new Date().toISOString(),
  noticeVersion: "default-v1",
  language: "en",
  method: "spoken",
  ...over,
});

/** DOI links in a mail text */
export function doiLinks(text: string) {
  const confirm = /https?:\/\/[^\s]+\/doi\/([^\s/?]+)\?lang=(de|en)/.exec(text);
  const decline = /https?:\/\/[^\s]+\/doi\/([^\s/?]+)\/no\?lang=(de|en)/.exec(text);
  const unsub = /https?:\/\/[^\s]+\/u\/([^\s]+)/.exec(text);
  return {
    confirm: confirm ? `/doi/${confirm[1]}` : null,
    decline: decline ? `/doi/${decline[1]}/no` : null,
    unsubscribe: unsub ? `/u/${unsub[1]}` : null,
    confirmCount: (text.match(/\/doi\/[^\s/?]+\?lang=/g) ?? []).length,
    declineCount: (text.match(/\/doi\/[^\s/?]+\/no\?lang=/g) ?? []).length,
  };
}

/** Public form post (the DOI page button) */
export const formPost = (h: Harness, path: string, fields: Record<string, string>, ip = "203.0.113.7") =>
  h.app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": ip },
    body: new URLSearchParams(fields).toString(),
  });

/**
 * Test shortcut for flows that start after the visitor's DOI click: waits until the DOI mail went
 * out (so mail counters of the caller are stable), then marks the record confirmed.
 */
export async function confirmDoi(h: Harness, ws: Ws, leadId: string) {
  const q = (sql: string) => h.db.read(ws.tenantId, (x) => x.query(sql, [ws.tenantId, leadId]));
  await h.until(async () =>
    (
      await q(
        "select 1 from consent_record where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email' and (doi_sent_at is not null or doi_status <> 'pending')",
      )
    ).rowCount
      ? true
      : null,
  );
  await h.until(async () =>
    (
      await q(
        "select 1 from email_message where tenant_id = $1 and lead_id = $2 and kind = 'doi' and status = 'sending'",
      )
    ).rowCount
      ? null
      : true,
  );
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q(
      "update consent_record set doi_status = 'confirmed', doi_confirmed_at = now() where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email' and doi_status = 'pending'",
      [ws.tenantId, leadId],
    ),
  );
}
