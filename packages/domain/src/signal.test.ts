// Booth signal contract (packages/domain/src/signal.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { SIGNAL_CHANNEL_ID, SIGNAL_KINDS, SignalInput, signalCollapseKey, signalDedupeKey } from "./index.ts";

const ev = "0194f6c2-0000-7000-8000-000000000001";
const user = "0194f6c2-0000-7000-8000-0000000000aa";

test("signal kinds are the five booth signal kinds", () => {
  assert.deepEqual([...SIGNAL_KINDS], ["handover", "mention", "help", "key_account", "top_lead"]);
});

test("SignalInput: defaults, strict (no extra fields such as visitor data), id-like source and dedupe keys", () => {
  const i = SignalInput.parse({ kind: "help", eventId: ev, leadId: null, sourceId: "0194f6c2-help" });
  assert.deepEqual(i.recipients, []);
  assert.equal(i.actorUserId, null);
  assert.equal(i.expiresAt, null);
  assert.throws(
    () => SignalInput.parse({ kind: "help", eventId: ev, leadId: null, sourceId: "x", email: "max@muster.de" }),
    "unknown keys are refused",
  );
  assert.throws(
    () => SignalInput.parse({ kind: "help", eventId: ev, leadId: null, sourceId: "Muster AG" }),
    "source id is not free text",
  );
  assert.throws(() => SignalInput.parse({ kind: "visit", eventId: ev, leadId: null, sourceId: "x" }), "unknown kind");
  assert.throws(
    () => SignalInput.parse({ kind: "mention", eventId: ev, leadId: null, sourceId: "x", recipients: ["jonas"] }),
    "recipients are member ids",
  );
  assert.equal(
    SignalInput.parse({
      kind: "mention",
      eventId: ev,
      leadId: null,
      sourceId: "n1",
      recipients: [user],
      expiresAt: "2026-12-01T18:00:00+01:00",
    }).recipients[0],
    user,
  );
});

test("dedupe key defaults to kind:source; key-account passes its per-day key; collapse key is kind:source", () => {
  assert.equal(signalDedupeKey({ kind: "handover", sourceId: "h1" }), "handover:h1");
  const day = `key_account:hs-company-42:${ev}:2026-12-01`;
  assert.equal(signalDedupeKey({ kind: "key_account", sourceId: "hs-company-42", dedupeKey: day }), day);
  assert.equal(signalCollapseKey({ kind: "help", sourceId: "r9" }), "help:r9");
  assert.ok(
    SIGNAL_CHANNEL_ID.test("push") &&
      SIGNAL_CHANNEL_ID.test("teams") &&
      !SIGNAL_CHANNEL_ID.test("Teams") &&
      !SIGNAL_CHANNEL_ID.test(""),
  );
});
