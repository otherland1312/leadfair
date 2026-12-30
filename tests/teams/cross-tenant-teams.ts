// @relation(TST-070, US-261, US-248-AC4, scope=file)
// Part for Teams (Teams channels, Teams addresses): a channel, a queued card and a Teams
// address per tenant (so the RLS sweep of teams_channel / teams_post is not vacuous) and a cross-tenant probe per
// route: A's credentials never list, change, rotate, test or delete B's channel, nor read or set B's addresses.
import assert from "node:assert/strict";
import type { Harness } from "../helpers/harness.ts";

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Probe = (ctx: { route: string }) => Promise<void>;
export interface TeamsFixture {
  channelId: string;
  tail: string;
  name: string;
  ownerUserId: string;
  markers: string[];
}

export async function teamsFixture(h: Harness, ws: Ws, who: "Alpha" | "Beta"): Promise<TeamsFixture> {
  const tail = who === "Beta" ? "BtTl42" : "AlTl17";
  const name = `${who} Teams-Kanal`;
  const url = `https://prod-07.westeurope.logic.azure.com:443/workflows/${who.toLowerCase()}1234/triggers/manual/paths/invoke?api-version=2016-06-01&sv=1.0&sig=${who}Sig${tail}`;
  const c = await h.call("POST", "/api/teams/channels", {
    token: ws.ownerToken,
    body: { name, eventId: ws.eventId, url, cardTypes: ["top_lead", "digest"], language: "de" },
  });
  assert.equal(c.status, 201, c.text);
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q(
      "insert into teams_post (tenant_id, channel_id, kind, event_id, day, dedupe_key, status) values ($1, $2, 'digest', $3, '2026-12-01', 'digest:probe', 'skipped')",
      [ws.tenantId, c.json.id, ws.eventId],
    ),
  );
  // an address outside the sign-in domain: set through the admin route (not self-service)
  const uid = (await h.call("GET", "/api/teams/address/me", { token: ws.ownerToken })).json.userId as string;
  const me = await h.call("PUT", `/api/teams/addresses/${uid}`, {
    token: ws.ownerToken,
    body: { teamsAddress: `${who.toLowerCase()}.owner@${who.toLowerCase()}teams.onmicrosoft.com` },
  });
  assert.equal(me.status, 200, me.text);
  return {
    channelId: c.json.id,
    tail,
    name,
    ownerUserId: me.json.userId,
    markers: [c.json.id, tail, name, `${who.toLowerCase()}teams.onmicrosoft.com`],
  };
}

export function teamsProbes(
  getH: () => Harness,
  get: () => { A: Ws & { teams: TeamsFixture }; B: Ws & { teams: TeamsFixture } },
  noMarkers: (label: string, text: string) => void,
): Record<string, Probe> {
  const h = new Proxy({}, { get: (_t, k) => (getH() as any)[k] }) as Harness;
  const asA = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    h.call(method, path, {
      token: get().A.ownerToken,
      ...(body !== undefined ? { body } : {}),
      ...(headers ? { headers } : {}),
    });
  const bCh = () => `/api/teams/channels/${get().B.teams.channelId}`;
  /** B's channel as B sees it: unchanged by anything A did */
  const bIntact = async () => {
    const r = (await h.call("GET", "/api/teams/channels", { token: get().B.ownerToken })).json.channels.find(
      (c: any) => c.id === get().B.teams.channelId,
    );
    assert.ok(r, "B's channel still there");
    assert.deepEqual(
      [r.name, r.urlTail, r.status, r.cardTypes],
      [get().B.teams.name, get().B.teams.tail, "working", ["top_lead", "digest"]],
    );
  };
  const bAddress = async () => {
    const r = await h.call("GET", "/api/teams/address/me", { token: get().B.ownerToken });
    assert.equal(r.json.teamsAddress, "beta.owner@betateams.onmicrosoft.com");
  };
  const url = "https://prod-07.westeurope.logic.azure.com:443/workflows/evil1/triggers/manual/paths/invoke?sig=Evil";
  return {
    "GET /api/teams/channels": async () => {
      const r = await asA("GET", "/api/teams/channels");
      assert.equal(r.status, 200);
      assert.ok(r.json.channels.some((c: any) => c.id === get().A.teams.channelId));
      noMarkers("teams/channels", r.text);
      assert.equal(
        (await asA("GET", "/api/teams/channels", undefined, { "x-tenant-id": get().B.tenantId })).status,
        403,
      );
    },
    "POST /api/teams/channels": async () => {
      const r = await asA("POST", "/api/teams/channels", {
        name: "x",
        eventId: get().B.eventId,
        url,
        cardTypes: ["top_lead"],
        language: "de",
      });
      assert.equal(r.status, 404, r.text);
      assert.equal(
        (
          await asA(
            "POST",
            "/api/teams/channels",
            { name: "x", eventId: null, url, cardTypes: ["top_lead"], language: "de" },
            { "x-tenant-id": get().B.tenantId },
          )
        ).status,
        403,
      );
      await bIntact();
    },
    "PATCH /api/teams/channels/:id": async () => {
      assert.equal((await asA("PATCH", bCh(), { name: "taken", cardTypes: ["help"] })).status, 404);
      await bIntact();
    },
    "PUT /api/teams/channels/:id/url": async () => {
      assert.equal((await asA("PUT", `${bCh()}/url`, { url })).status, 404);
      await bIntact();
    },
    "DELETE /api/teams/channels/:id": async () => {
      assert.equal((await asA("DELETE", bCh())).status, 404);
      await bIntact();
    },
    "POST /api/teams/channels/:id/test": async () => {
      assert.equal((await asA("POST", `${bCh()}/test`)).status, 404);
      await bIntact();
    },
    "POST /api/teams/channels/:id/confirm": async () => {
      assert.equal((await asA("POST", `${bCh()}/confirm`, { visible: true })).status, 404);
      await bIntact();
    },
    "POST /api/teams/addresses/replace-domain": async () => {
      const r = await asA("POST", "/api/teams/addresses/replace-domain", {
        from: get().B.ownerEmail.split("@")[1],
        to: "taken.example",
      });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.changed, 0, "B's members are not A's");
      await bAddress();
    },
    "GET /api/teams/addresses": async () => {
      const r = await asA("GET", "/api/teams/addresses");
      assert.equal(r.status, 200);
      noMarkers("teams/addresses", r.text);
    },
    "PUT /api/teams/addresses/:userId": async () => {
      assert.equal(
        (await asA("PUT", `/api/teams/addresses/${get().B.teams.ownerUserId}`, { teamsAddress: false })).status,
        404,
      );
      await bAddress();
    },
    "GET /api/teams/address/me": async () => {
      const r = await asA("GET", "/api/teams/address/me");
      assert.equal(r.status, 200);
      noMarkers("teams/address/me", r.text);
      assert.equal(
        (await asA("GET", "/api/teams/address/me", undefined, { "x-tenant-id": get().B.tenantId })).status,
        403,
      );
    },
    "PUT /api/teams/address/me": async () => {
      // the own address within a sign-in domain of the workspace
      assert.equal(
        (await asA("PUT", "/api/teams/address/me", { teamsAddress: `alpha.owner@${get().A.ownerEmail.split("@")[1]}` }))
          .status,
        200,
      );
      assert.equal(
        (await asA("PUT", "/api/teams/address/me", { teamsAddress: null }, { "x-tenant-id": get().B.tenantId })).status,
        403,
      );
      await bAddress();
    },
  };
}
