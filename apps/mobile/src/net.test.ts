// @relation(US-203-AC2, scope=file)
// Seen in a nightly CI run: the capture flow sends the OCR text to the server whenever the phone has
// a network. Android's NET_CAPABILITY_VALIDATED (NetInfo's isInternetReachable) only says whether Google's
// connectivity check answered: a hall Wi-Fi that blocks it, or a slow probe after reconnecting, still reaches our API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { canTryNetwork } from "./net.ts";

// @relation(US-203-AC2, scope=range_start)
test("the capture flow tries the server on any connected network, also when Google's reachability check says no", () => {
  assert.equal(
    canTryNetwork({ isConnected: true, isInternetReachable: false }),
    true,
    "validation failed or pending: still try (a failed call retries)",
  );
  assert.equal(canTryNetwork({ isConnected: true, isInternetReachable: null }), true);
  assert.equal(canTryNetwork({ isConnected: true, isInternetReachable: true }), true);
  assert.equal(canTryNetwork({ isConnected: null, isInternetReachable: null }), true, "not measured yet");
  assert.equal(canTryNetwork({ isConnected: false, isInternetReachable: false }), false, "airplane mode / no network");
});
// @relation(US-203-AC2, scope=range_end)
