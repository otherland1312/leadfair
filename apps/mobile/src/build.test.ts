// The build kind decides where the app talks to and what it logs. A release build gets its server only from
// EXPO_PUBLIC_API_URL: without it the app shows a setup notice instead of calling the emulator's host address.
import { test } from "node:test";
import assert from "node:assert/strict";
import { apiBaseFor, captureLogEnabled } from "./build.ts";

const release = { dev: false, fixture: false, apiUrl: undefined, android: true };

test("a configured server address wins in every build, without a trailing slash", () => {
  assert.equal(apiBaseFor({ ...release, apiUrl: "https://leads.example.com/" }), "https://leads.example.com");
  assert.equal(
    apiBaseFor({ ...release, dev: true, apiUrl: " https://leads.example.com " }),
    "https://leads.example.com",
  );
});

test("a release build without EXPO_PUBLIC_API_URL has no server (setup notice), never the emulator host", () => {
  assert.equal(apiBaseFor(release), null);
  assert.equal(apiBaseFor({ ...release, apiUrl: "  " }), null);
});

test("a dev build without a configured address uses the local dev API (10.0.2.2 on the Android emulator)", () => {
  assert.equal(apiBaseFor({ ...release, dev: true }), "http://10.0.2.2:8787");
  assert.equal(apiBaseFor({ ...release, dev: true, android: false }), "http://localhost:8787");
});

test("capture timing lines go to the device log only in dev and fixture builds", () => {
  assert.equal(captureLogEnabled(release), false);
  assert.equal(captureLogEnabled({ ...release, dev: true }), true);
  assert.equal(captureLogEnabled({ ...release, fixture: true }), true);
});
