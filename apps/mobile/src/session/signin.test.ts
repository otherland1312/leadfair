// @relation(US-122, scope=file)
// Every failed sign-in names its reason on the login screen; the server's error codes map onto those reasons.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpError } from "@leadfair/capture-core";
import { Unreachable } from "./client.ts";
import { SignInError, redeemToken, signInReason } from "./signin.ts";

const http = (status: number, body: unknown) => Object.assign(new HttpError(status, "x"), { body });

// @relation(US-122, scope=range_start)
test("server error codes map onto the reasons the login screen names", () => {
  assert.equal(signInReason(http(410, { error: "invite_expired", inviter: "Lisa" })).reason, "expired");
  assert.equal(signInReason(http(410, { error: "invite_expired", inviter: "Lisa" })).inviter, "Lisa");
  assert.equal(signInReason(http(410, { error: "link_used" })).reason, "used");
  assert.equal(signInReason(http(409, { error: "join_full" })).reason, "full");
  assert.equal(signInReason(http(403, { error: "no_membership" })).reason, "noMembership");
  assert.equal(signInReason(http(400, {})).reason, "invalid");
  assert.equal(signInReason(http(429, {})).reason, "busy");
  assert.equal(signInReason(http(500, {})).reason, "failed");
  const choose = signInReason(http(409, { error: "choose_workspace", workspaces: [{ tenantId: "t1", name: "Demo" }] }));
  assert.equal(choose.reason, "chooseWorkspace");
  assert.deepEqual(choose.workspaces, [{ tenantId: "t1", name: "Demo" }]);
});
// @relation(US-122, scope=range_end)

// @relation(US-122, scope=range_start)
test("no connection and a deadline are named apart; a SignInError passes through", () => {
  assert.equal(signInReason(new Unreachable("sign-in", true)).reason, "offline");
  assert.equal(signInReason(new Unreachable("sign-in", false)).reason, "timeout");
  const e = new SignInError("busy", "x");
  assert.equal(signInReason(e), e);
});
// @relation(US-122, scope=range_end)

test("redeemToken calls the endpoint of the token kind with this phone's device id", async () => {
  const calls: [string, unknown][] = [];
  const pub = { post: async (p: string, b: unknown) => (calls.push([p, b]), { token: "t" }) } as never;
  await redeemToken(pub, { invite: "i1" }, "d1");
  await redeemToken(pub, { join: "j1", name: " Sam " }, "d1");
  await redeemToken(pub, { link: "l1", tenantId: "t9" }, "d1");
  assert.deepEqual(calls, [
    ["/api/auth/invite/redeem", { token: "i1", device: "d1" }],
    ["/api/auth/join/redeem", { token: "j1", device: "d1", name: "Sam" }],
    ["/api/auth/link/redeem", { token: "l1", device: "d1", tenantId: "t9" }],
  ]);
});
