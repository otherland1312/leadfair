// Channel list and the test channel; dispatcher construction rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import type { Signal, SignalDelivery } from "@leadfair/domain";
import { TestSignalChannel, signalChannels } from "./channels.ts";
import { SignalDispatcher } from "./dispatcher.ts";

const signal: Signal = {
  id: "s1",
  tenantId: "t1",
  eventId: "e1",
  kind: "help",
  leadId: null,
  sourceId: "r1",
  dedupeKey: "help:r1",
  recipients: [],
  actorUserId: null,
  actorLabel: "Lisa",
  createdAt: new Date(0).toISOString(),
  expiresAt: null,
};
const delivery = (attempt = 1): SignalDelivery => ({
  signal,
  view: { company: null, actorFirstName: "Lisa" },
  attempt,
  collapseKey: "help:r1",
});

test("signalChannels: none by default; the log test channel only on request and never in production", () => {
  assert.deepEqual(
    signalChannels({}).map((c) => c.id),
    ["teams"],
    "the Teams channel is always listed (it posts only where a workspace set up a channel)",
  );
  const c = signalChannels({ SIGNAL_TEST_CHANNEL: "log" }).find((x) => x.id === "test");
  assert.equal(c?.id, "test");
  assert.throws(() => signalChannels({ SIGNAL_TEST_CHANNEL: "log", NODE_ENV: "production" }), /production/);
});

test("signalChannels with the process deps: push (mock provider in dev), the owner e-mail channel and Teams", () => {
  const deps = {
    db: {} as Db,
    mail: { name: "memory", send: async () => ({ providerMessageId: "x" }) },
    mailFrom: "a@b.test",
    publicUrl: "https://x.test",
    hashSecret: "s",
  };
  const ids = signalChannels({}, deps).map((c) => c.id);
  assert.deepEqual(ids, ["push", "mail", "teams"], "all three channels");
  assert.throws(() => signalChannels({ NODE_ENV: "production", PUSH_PROVIDER: "mock" }, deps), /production/);
});

test("TestSignalChannel records deliveries and plays its script, then the fallback", async () => {
  const c = new TestSignalChannel({ kinds: ["help"] });
  c.script.push({ status: "retry", error: "503" }, new Error("boom"));
  assert.deepEqual(await c.deliver(delivery(1)), { status: "retry", error: "503" });
  await assert.rejects(c.deliver(delivery(2)), /boom/);
  assert.deepEqual(await c.deliver(delivery(3)), { status: "sent" });
  assert.deepEqual(
    c.delivered.map((d) => d.attempt),
    [1, 2, 3],
  );
});

test("SignalDispatcher refuses bad or duplicate channel ids", () => {
  const deps = { db: {} as Db, jobs: {} as JobRunner };
  assert.throws(
    () => new SignalDispatcher({ ...deps, channels: [new TestSignalChannel({ id: "Teams" })] }),
    /channel id/,
  );
  assert.throws(
    () => new SignalDispatcher({ ...deps, channels: [new TestSignalChannel(), new TestSignalChannel()] }),
    /twice/,
  );
  assert.deepEqual(
    new SignalDispatcher({
      ...deps,
      channels: [new TestSignalChannel({ id: "push" }), new TestSignalChannel({ id: "teams" })],
    }).channels.map((c) => c.id),
    ["push", "teams"],
  );
});
