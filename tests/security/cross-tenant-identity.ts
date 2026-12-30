// @relation(TST-070, scope=file)
// Part for identity: fixture rows in the 0730 tenant tables for both tenants (invite, join_code,
// member_offboarding; device pending counts) and a cross-tenant probe per identity route. The identity-level tables
// (auth_session, sign_in_link, user_mfa) carry no tenant and are reachable only through SECURITY DEFINER lookups.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Harness } from "../helpers/harness.ts";

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Probe = (ctx: { route: string }) => Promise<void>;
export type IdentityFixture = {
  member: string;
  memberUserId: string;
  session: string;
  device: string;
  joinToken: string;
  inviteToken: string;
  markers: string[];
};

const lastInvite = (h: Harness, email: string) => {
  const m = [...h.mail.sent].reverse().find((x) => x.to === email);
  return /lfi_[0-9a-f]{32}_[A-Za-z0-9_-]{43}/.exec(m?.text ?? "")?.[0] ?? assert.fail(`no invite to ${email}`);
};

export async function identityFixture(h: Harness, ws: Ws, who: string): Promise<IdentityFixture> {
  const member = `staff-${who.toLowerCase()}-${randomBytes(3).toString("hex")}@staff.test`;
  const gone = `gone-${who.toLowerCase()}-${randomBytes(3).toString("hex")}@staff.test`;
  const r = await h.call("POST", "/api/auth/invites", {
    token: ws.ownerToken,
    body: { invitees: [{ email: member }, { email: gone }], role: "booth_staff", eventId: ws.eventId },
  });
  assert.equal(r.status, 201, r.text);
  const inviteToken = lastInvite(h, member);
  const device = `d${randomBytes(7).toString("hex")}`;
  const s = await h.call("POST", "/api/auth/invite/redeem", { body: { token: inviteToken, device } });
  assert.equal(s.status, 200, s.text);
  assert.equal(
    (
      await h.call("POST", `/api/devices/${device}/status`, {
        token: s.json.token,
        body: { pending: 3, appVersion: `${who}-0.2` },
      })
    ).status,
    200,
  );
  const q = await h.call("POST", "/api/auth/join-codes", { token: ws.ownerToken, body: { eventId: ws.eventId } });
  assert.equal(q.status, 201, q.text);
  const joinToken = String(q.json.url).split("/j/")[1]!;
  assert.equal(
    (
      await h.call("POST", "/api/auth/join/redeem", {
        body: { token: joinToken, device: `d${randomBytes(7).toString("hex")}`, name: `${who} Aushilfe` },
      })
    ).status,
    200,
  );
  const members = (await h.call("GET", "/api/members", { token: ws.ownerToken })).json as {
    userId: string;
    email: string;
  }[];
  const goneId = members.find((m) => m.email === gone)!.userId;
  assert.equal((await h.call("DELETE", `/api/members/${goneId}`, { token: ws.ownerToken })).status, 200);
  return {
    member,
    memberUserId: members.find((m) => m.email === member)!.userId,
    session: s.json.token,
    device,
    joinToken,
    inviteToken,
    markers: [member, gone, device, `${who} Aushilfe`, `${who}-0.2`],
  };
}

export function identityProbes(
  getH: () => Harness,
  get: () => { A: Ws & { identity: IdentityFixture }; B: Ws & { identity: IdentityFixture } },
  noMarkers: (label: string, text: string) => void,
): Record<string, Probe> {
  const h = new Proxy({}, { get: (_t, k) => (getH() as any)[k] }) as Harness;
  const forged = (t: string) => t.replace(/_[A-Za-z0-9_-]{43}$/, `_${"A".repeat(43)}`);
  const bStillIn = async () => {
    const { B } = get();
    assert.equal(
      (await h.call("GET", "/api/auth/session", { token: B.identity.session })).json.ending,
      null,
      "B's phone session is untouched",
    );
  };
  return {
    "GET /api/auth/readiness": async () => {
      const { A, B } = get();
      noMarkers("readiness", (await h.call("GET", "/api/auth/readiness", { token: A.ownerToken })).text);
      noMarkers(
        "readiness by B event",
        (await h.call("GET", `/api/auth/readiness?event=${B.eventId}`, { token: A.ownerToken })).text,
      );
    },
    "GET /api/auth/session": async () =>
      noMarkers("session", (await h.call("GET", "/api/auth/session", { token: get().A.identity.session })).text),
    "GET /api/devices/overview": async () =>
      noMarkers("devices", (await h.call("GET", "/api/devices/overview", { token: get().A.ownerToken })).text),
    "POST /api/devices/:id/status": async () => {
      const { A, B } = get();
      // B's device id in A's tenant is a different device (tenant-scoped primary key); B's row is unchanged
      await h.call("POST", `/api/devices/${B.identity.device}/status`, {
        token: A.identity.session,
        body: { pending: 0 },
      });
      const row = (
        await h.db.read(B.tenantId, (q) =>
          q.query("select pending_count from device where tenant_id = $1 and id = $2", [B.tenantId, B.identity.device]),
        )
      ).rows[0];
      assert.equal(row.pending_count, 3);
    },
    "POST /api/auth/invites": async () => {
      const { A, B } = get();
      const r = await h.call("POST", "/api/auth/invites", {
        token: A.ownerToken,
        body: { invitees: [{ email: "intruder@alpha.test" }], eventId: B.eventId },
      });
      assert.equal(r.status, 400, "B's event is unknown to A");
      noMarkers("invite", r.text);
    },
    "POST /api/auth/invites/:userId/resend": async () => {
      const { A, B } = get();
      assert.equal(
        (await h.call("POST", `/api/auth/invites/${B.identity.memberUserId}/resend`, { token: A.ownerToken, body: {} }))
          .status,
        404,
      );
    },
    "POST /api/auth/invite/redeem": async () => {
      const { B } = get();
      const r = await h.call("POST", "/api/auth/invite/redeem", {
        body: { token: forged(B.identity.inviteToken), device: "dforged000000001" },
      });
      assert.deepEqual(
        [r.status, r.json.error],
        [410, "invite_invalid"],
        "B's invite id without its secret yields nothing",
      );
      noMarkers("invite redeem", r.text);
    },
    "POST /api/auth/join-codes": async () => {
      const { A, B } = get();
      assert.equal(
        (await h.call("POST", "/api/auth/join-codes", { token: A.ownerToken, body: { eventId: B.eventId } })).status,
        404,
      );
    },
    "POST /api/auth/join-codes/revoke": async () => {
      const { A, B } = get();
      assert.equal(
        (await h.call("POST", "/api/auth/join-codes/revoke", { token: A.ownerToken, body: { eventId: B.eventId } }))
          .json.revoked,
        0,
      );
      const live = (
        await h.db.read(B.tenantId, (q) =>
          q.query("select count(*)::int as n from join_code where tenant_id = $1 and revoked_at is null", [B.tenantId]),
        )
      ).rows[0].n;
      assert.equal(live, 1, "B's join QR still works");
    },
    "POST /api/auth/join/redeem": async () => {
      const { B } = get();
      const r = await h.call("POST", "/api/auth/join/redeem", {
        body: { token: forged(B.identity.joinToken), device: "dforged000000002", name: "Intruder" },
      });
      assert.deepEqual([r.status, r.json.error], [410, "join_invalid"]);
    },
    "POST /api/auth/link": async () =>
      noMarkers("link", (await h.call("POST", "/api/auth/link", { body: { email: get().B.identity.member } })).text),
    "POST /api/auth/link/redeem": async () => {
      const r = await h.call("POST", "/api/auth/link/redeem", {
        body: { token: `lfl_${"0".repeat(32)}_${"A".repeat(43)}` },
      });
      assert.equal(r.status, 410);
      noMarkers("link redeem", r.text);
    },
    "POST /api/auth/mfa/enrol": async () =>
      noMarkers("mfa enrol", (await h.call("POST", "/api/auth/mfa/enrol", { token: get().A.identity.session })).text),
    "POST /api/auth/mfa/verify": async () =>
      noMarkers(
        "mfa verify",
        (await h.call("POST", "/api/auth/mfa/verify", { token: get().A.identity.session, body: { code: "000000" } }))
          .text,
      ),
    "POST /api/auth/session/refresh": async () => {
      noMarkers(
        "refresh",
        (await h.call("POST", "/api/auth/session/refresh", { token: get().A.identity.session })).text,
      );
      await bStillIn();
    },
    "POST /api/auth/sign-out": async () => {
      // a sign-out acts on the presented session only
      await h.call("POST", "/api/auth/sign-out", { token: get().A.ownerToken, body: {} });
      await bStillIn();
    },
    "GET /i/:token": async () =>
      noMarkers("invite page", (await h.call("GET", `/i/lfi_${"0".repeat(32)}_${"A".repeat(43)}`)).text),
    "GET /j/:token": async () =>
      noMarkers("join page", (await h.call("GET", `/j/lfj_${"0".repeat(32)}_${"A".repeat(43)}`)).text),
    "GET /l/:token": async () =>
      noMarkers("link page", (await h.call("GET", `/l/lfl_${"0".repeat(32)}_${"A".repeat(43)}`)).text),
    "POST /api/auth/members/:userId/approve": async () => {
      const { A, B } = get();
      assert.equal(
        (
          await h.call("POST", `/api/auth/members/${B.identity.memberUserId}/approve`, {
            token: A.ownerToken,
            body: {},
          })
        ).status,
        404,
      );
    },
    "POST /api/auth/members/:userId/mfa-reset": async () => {
      const { A, B } = get();
      assert.equal(
        (
          await h.call("POST", `/api/auth/members/${B.identity.memberUserId}/mfa-reset`, {
            token: A.ownerToken,
            body: {},
          })
        ).status,
        404,
      );
    },
    "POST /api/auth/preview": async () => {
      const { B } = get();
      const r = await h.call("POST", "/api/auth/preview", { body: { token: forged(B.identity.inviteToken) } });
      assert.equal(r.status, 410, "B's invite id without its secret names nothing");
      noMarkers("preview", r.text);
    },
    "GET /.well-known/assetlinks.json": async () =>
      noMarkers("assetlinks", (await h.call("GET", "/.well-known/assetlinks.json")).text),
    // dev only (AUTH_MODE=dev, never in production): the last link mailed to an address, the same trust as
    // POST /api/dev/login (any identity); nothing for an address that got no mail
    "GET /api/dev/last-link": async () =>
      assert.equal((await h.call("GET", "/api/dev/last-link?email=nobody@alpha.test")).status, 404),
  };
}
