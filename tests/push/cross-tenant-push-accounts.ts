// @relation(TST-070, scope=file)
// Part for push and accounts: rows in every push / account table for each tenant
// (so the RLS table sweep of push_token,
// push_pref, push_send, booth_signal_open_count, lead_account, account_owner and key_account_rule is not vacuous) and a
// cross-tenant probe per push / account route: A's credentials never read, change, delete or open B's tokens, switches,
// signals, account rows or key-account rule.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Harness } from "../helpers/harness.ts";
import { signalLinkRef } from "../../apps/api/src/push/routes.ts";
import { TEST_HASH_SECRET } from "../helpers/harness.ts";

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Probe = (ctx: { route: string }) => Promise<void>;
export interface PushAccountsFixture {
  deviceId: string;
  pushToken: string;
  signalId: string;
  leadId: string;
  marker: string;
}

/** push and account rows for one tenant; `leadId` = one of its conversations */
export async function pushAccountsFixture(
  h: Harness,
  ws: Ws,
  leadId: string,
  who: "Alpha" | "Beta",
): Promise<PushAccountsFixture> {
  const deviceId = `d${who}${randomBytes(4).toString("hex")}`;
  const pushToken = `fcm-${who}-${randomBytes(16).toString("hex")}`;
  const r = await h.call("POST", "/api/push/token", {
    token: ws.ownerToken,
    body: { deviceId, platform: "android", token: pushToken },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(
    (
      await h.call("PUT", "/api/push/prefs", {
        token: ws.ownerToken,
        body: { handover: true, mention: false, help: true, key_account: true },
      })
    ).status,
    200,
  );
  const marker = `${who} Account Marker`;
  const signalId = await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
    const s = (
      await tx.q(
        "insert into booth_signal (tenant_id, event_id, kind, lead_id, source_id, dedupe_key, actor_label) values ($1, $2, 'key_account', $3, 'acc-probe', $4, 'Probe') returning id",
        [ws.tenantId, ws.eventId, leadId, `key_account:acc-probe:${ws.eventId}:2026-12-01`],
      )
    ).rows[0].id as string;
    await tx.q(
      "insert into push_send (tenant_id, signal_id, device_id, status, attempts, provider, last_error) values ($1, $2, $3, 'failed', 1, 'mock', 'probe')",
      [ws.tenantId, s, deviceId],
    );
    await tx.q(
      "insert into booth_signal_open_count (tenant_id, event_id, kind, day, opened) values ($1, $2, 'key_account', current_date, 1)",
      [ws.tenantId, ws.eventId],
    );
    await tx.q(
      "insert into lead_account (tenant_id, lead_id, event_id, status, crm_key, account_ref, account_name, account_domain, owner_ref, key_account, signal_id) values ($1, $2, $3, 'matched', 'fake', 'acc-probe', $4, 'probe.example', 'o-probe', true, $5)",
      [ws.tenantId, leadId, ws.eventId, marker, s],
    );
    await tx.q(
      "insert into account_owner (tenant_id, event_id, crm_key, owner_ref, display_name, email) values ($1, $2, 'fake', 'o-probe', $3, $4)",
      [ws.tenantId, ws.eventId, `${who} Owner Marker`, `owner.${who.toLowerCase()}@probe.example`],
    );
    await tx.q(
      "insert into key_account_rule (tenant_id, event_id, mode, list_names, alerts_enabled) values ($1, $2, 'list', $3, true)",
      [ws.tenantId, ws.eventId, [`${who.toLowerCase()} list marker`]],
    );
    return s;
  });
  return { deviceId, pushToken, signalId, leadId, marker };
}

export function pushAccountsProbes(
  getH: () => Harness,
  get: () => { A: Ws & { pa: PushAccountsFixture }; B: Ws & { pa: PushAccountsFixture } },
  noMarkers: (label: string, text: string) => void,
): Record<string, Probe> {
  const h = new Proxy({}, { get: (_t, k) => (getH() as any)[k] }) as Harness;
  const asA = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    h.call(method, path, {
      token: get().A.ownerToken,
      ...(body !== undefined ? { body } : {}),
      ...(headers ? { headers } : {}),
    });
  const asB = (method: string, path: string) => h.call(method, path, { token: get().B.ownerToken });
  const B = () => get().B;
  const clean = (label: string, text: string) => {
    noMarkers(label, text);
    for (const m of [
      B().pa.marker,
      B().pa.pushToken,
      "Beta Owner Marker",
      "owner.beta@probe.example",
      "beta list marker",
    ])
      assert.ok(!text.includes(m), `${label}: ${m}`);
  };
  /** B's token row and switches as B sees them: unchanged by anything A did */
  const bIntact = async () => {
    const n = (
      await h.db.read(B().tenantId, (q) =>
        q.query("select count(*)::int as n from push_token where token = $1", [B().pa.pushToken]),
      )
    ).rows[0].n;
    assert.equal(n, 1, "B's push token untouched");
    assert.equal((await asB("GET", "/api/push/prefs")).json.mention, false, "B's switches untouched");
  };
  return {
    "POST /api/push/token": async () => {
      // the same device id in A is A's own device row; B's token stays B's
      const r = await asA("POST", "/api/push/token", {
        deviceId: B().pa.deviceId,
        platform: "android",
        token: `fcm-A-${randomBytes(16).toString("hex")}`,
      });
      assert.equal(r.status, 200, r.text);
      assert.equal(
        (
          await asA(
            "POST",
            "/api/push/token",
            { deviceId: "dx", platform: "android", token: `fcm-A-${randomBytes(16).toString("hex")}` },
            { "x-tenant-id": B().tenantId },
          )
        ).status,
        403,
      );
      await bIntact();
    },
    "DELETE /api/push/token/:deviceId": async () => {
      await asA("DELETE", `/api/push/token/${B().pa.deviceId}`);
      assert.equal(
        (await asA("DELETE", `/api/push/token/${B().pa.deviceId}`, undefined, { "x-tenant-id": B().tenantId })).status,
        403,
      );
      await bIntact();
    },
    "GET /api/push/prefs": async () => {
      clean("push prefs", (await asA("GET", "/api/push/prefs")).text);
      assert.equal((await asA("GET", "/api/push/prefs", undefined, { "x-tenant-id": B().tenantId })).status, 403);
    },
    "PUT /api/push/prefs": async () => {
      assert.equal(
        (await asA("PUT", "/api/push/prefs", { handover: true, mention: true, help: true, key_account: true })).status,
        200,
      );
      assert.equal(
        (
          await asA(
            "PUT",
            "/api/push/prefs",
            { handover: true, mention: true, help: true, key_account: true },
            { "x-tenant-id": B().tenantId },
          )
        ).status,
        403,
      );
      await bIntact();
    },
    "POST /api/signals/:id/opened": async () => {
      assert.equal((await asA("POST", `/api/signals/${B().pa.signalId}/opened`)).status, 404);
    },
    "POST /api/signals/:id/coming": async () => {
      assert.equal((await asA("POST", `/api/signals/${B().pa.signalId}/coming`, {})).status, 404);
      const n = (
        await h.db.read(B().tenantId, (q) =>
          q.query("select count(*)::int as n from note_entry where lead_id = $1", [B().pa.leadId]),
        )
      ).rows[0].n;
      assert.equal(n, 0, "no note in B's conversation");
    },
    "GET /s/:ref": async () => {
      // a correctly signed link for A's tenant does not find B's signal; B's tenant with A's signature is refused
      const ref = signalLinkRef(TEST_HASH_SECRET, get().A.tenantId, B().pa.signalId);
      assert.equal((await h.call("GET", `/s/${ref}`)).status, 404);
      const forged = `${B().tenantId}.${B().pa.signalId}.${ref.slice(-22)}`;
      assert.equal((await h.call("GET", `/s/${forged}`)).status, 404);
    },
    "GET /api/signals/dead-letters": async () => {
      const r = await asA("GET", "/api/signals/dead-letters");
      assert.equal(r.status, 200);
      clean("dead letters", r.text);
      assert.ok(!r.text.includes(B().pa.signalId) && !r.text.includes(B().pa.deviceId));
    },
    "GET /api/signals/stats": async () => {
      const r = await asA("GET", `/api/signals/stats?event=${B().eventId}`);
      assert.ok(r.status === 200 || r.status === 404);
      if (r.status === 200) assert.deepEqual(r.json, []);
      clean("stats", r.text);
    },
    "GET /api/accounts/match": async () => {
      assert.equal((await asA("GET", `/api/accounts/match?event=${B().eventId}&company=Probe`)).status, 404);
      clean(
        "match",
        (await asA("GET", `/api/accounts/match?event=${get().A.eventId}&company=${encodeURIComponent(B().pa.marker)}`))
          .text,
      );
    },
    "GET /api/accounts/lead/:leadId": async () => {
      const r = await asA("GET", `/api/accounts/lead/${B().pa.leadId}`);
      assert.equal(r.status, 404);
      clean("lead account", r.text);
    },
    "POST /api/accounts/lead/:leadId/confirm": async () => {
      assert.equal(
        (await asA("POST", `/api/accounts/lead/${B().pa.leadId}/confirm`, { accountRef: "acc-probe" })).status,
        404,
      );
    },
    "GET /api/key-accounts/fields": async () => {
      assert.equal((await asA("GET", `/api/key-accounts/fields?event=${B().eventId}`)).status, 404);
    },
    "GET /api/accounts/top": async () => {
      assert.equal((await asA("GET", `/api/accounts/top?event=${B().eventId}`)).status, 404);
      clean("top", (await asA("GET", `/api/accounts/top?event=${get().A.eventId}`)).text);
    },
    "GET /api/accounts/status": async () => {
      clean("status", (await asA("GET", "/api/accounts/status")).text);
    },
    "GET /api/key-accounts/rule": async () => {
      assert.equal((await asA("GET", `/api/key-accounts/rule?event=${B().eventId}`)).status, 404);
    },
    "PUT /api/key-accounts/rule": async () => {
      assert.equal(
        (await asA("PUT", `/api/key-accounts/rule?event=${B().eventId}`, { mode: "owned", alertsEnabled: false }))
          .status,
        404,
      );
      const r = (
        await h.db.read(B().tenantId, (q) =>
          q.query("select mode, alerts_enabled from key_account_rule where event_id = $1", [B().eventId]),
        )
      ).rows[0];
      assert.deepEqual([r.mode, r.alerts_enabled], ["list", true], "B's rule untouched");
    },
    "POST /api/dev/fake-crm/accounts": async () => {
      assert.equal(
        (
          await asA("POST", "/api/dev/fake-crm/accounts", {
            accounts: [{ id: "x1", name: "Alpha Seed AG", ownerId: "o1" }],
          })
        ).status,
        200,
      );
      const b = await h.call(
        "GET",
        `/api/accounts/match?event=${B().eventId}&company=${encodeURIComponent("Alpha Seed AG")}`,
        { token: B().ownerToken },
      );
      assert.equal(b.json.status, "none", "A's seed is not in B's demo CRM");
    },
  };
}
