// @relation(US-249, scope=file)
// D36: the phone's remote-push rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ACTION_CALL,
  ACTION_COMING,
  actionUrl,
  handoverCollapseKey,
  helpCollapseKey,
  isMuted,
  launchDecision,
  localText,
  mentionCollapseKey,
  needsReRegister,
  parsePrefs,
  parsePushData,
  presentInForeground,
  PUSH_CHANNELS,
  safeUrl,
  tokenBody,
} from "./model.ts";

const lead = "0193a3c4-1111-7000-8000-000000000001";
const sig = "0193a3c4-2222-7000-8000-000000000002";
const base = {
  kind: "handover",
  signalId: sig,
  leadId: lead,
  sourceId: `${lead}.1764600000000`,
  collapseKey: `handover:${lead}.1764600000000`,
  url: `/conversation/${lead}?entry=handover`,
};

// @relation(US-249-AC6, scope=range_start)
test("a push's data is checked before the app routes on it: only in-app conversation / tab targets", () => {
  assert.deepEqual(parsePushData(base), base);
  assert.equal(parsePushData({ ...base, url: "https://evil.example" }), null);
  assert.equal(parsePushData({ ...base, url: `/conversation/${lead}/../../settings` }), null);
  assert.equal(parsePushData({ ...base, kind: "top_lead" }), null);
  assert.equal(parsePushData({ ...base, signalId: "x" }), null);
  assert.equal(
    parsePushData({ url: "/conversation/x", kind: "handover" }),
    null,
    "a live-sync local notification is not a push",
  );
  assert.ok(safeUrl(`/conversation/${lead}?note=0193a3c4-3333-7000-8000-000000000003`));
  assert.ok(safeUrl(`/conversation/${lead}?help=0193a3c4-3333-7000-8000-000000000003`));
  assert.ok(safeUrl("/(tabs)/team?help=0193a3c4-3333-7000-8000-000000000003"));
  assert.ok(!safeUrl("/lead/abc"));
});
// @relation(US-249-AC6, scope=range_end)

// @relation(US-249-AC6, scope=range_start)
test("with the app running the live-sync notification shows and the push is suppressed; the key-account push has no twin and shows", () => {
  for (const kind of ["handover", "mention", "help"])
    assert.equal(presentInForeground(parsePushData({ ...base, kind })!), false, kind);
  assert.equal(
    presentInForeground(parsePushData({ ...base, kind: "key_account", url: `/conversation/${lead}?entry=account` })!),
    true,
  );
});
// @relation(US-249-AC6, scope=range_end)

// @relation(US-249, scope=range_start)
test("the live-sync notification's identifier equals the server's collapse key (one notification per item)", () => {
  assert.equal(handoverCollapseKey(lead, 1764600000000), base.collapseKey);
  assert.equal(mentionCollapseKey("n1"), "mention:n1");
  assert.equal(helpCollapseKey("h1"), "help:h1");
});
// @relation(US-249, scope=range_end)

// @relation(US-249-AC1, scope=range_start)
test("the phone registers its native FCM / APNs token with platform, app version and language", () => {
  const tok = "f".repeat(40);
  assert.deepEqual(tokenBody({ type: "android", data: tok }, { deviceId: "d1", appVersion: "1.4.0", language: "en" }), {
    deviceId: "d1",
    platform: "android",
    token: tok,
    appVersion: "1.4.0",
    language: "en",
  });
  assert.equal(tokenBody({ type: "web", data: tok }, { deviceId: "d1", language: "de" }), null);
  assert.equal(tokenBody({ type: "ios", data: { x: 1 } }, { deviceId: "d1", language: "de" }), null);
});
// @relation(US-249-AC1, scope=range_end)

// @relation(US-249-AC6, scope=range_start)
test("a tap that started the app is handled once per process and never for a session that began after it (no replay after sign-in)", () => {
  const handled = new Set<string>();
  const r = { id: "n1:default", at: 1_000 };
  assert.equal(launchDecision(r, { handled, sessionSince: 500 }), true);
  handled.add(r.id);
  assert.equal(launchDecision(r, { handled, sessionSince: 500 }), false, "the same response on a remount");
  assert.equal(
    launchDecision({ id: "n2:default", at: 1_000 }, { handled, sessionSince: 2_000 }),
    false,
    "tapped before this person signed in",
  );
  assert.equal(launchDecision(null, { handled, sessionSince: 0 }), false);
});
// @relation(US-249-AC6, scope=range_end)

// @relation(US-249-AC7, scope=range_start)
test("the phone honours the switches for its own live-sync notifications too", () => {
  const p = parsePrefs(JSON.stringify({ handover: true, mention: false, help: true, key_account: true }));
  assert.equal(isMuted(p, "mention"), true);
  assert.equal(isMuted(p, "handover"), false);
  assert.equal(isMuted(parsePrefs("{broken"), "mention"), false, "unknown = all on");
});
// @relation(US-249-AC7, scope=range_end)

// @relation(US-249, scope=range_start)
test("the phone re-registers its token at most once a day when it comes to the foreground", () => {
  assert.equal(needsReRegister(null, 1_000), true);
  assert.equal(needsReRegister(1_000, 1_000 + 3_600_000), false);
  assert.equal(needsReRegister(1_000, 1_000 + 25 * 3_600_000), true);
});
// @relation(US-249, scope=range_end)

// @relation(US-249, scope=range_start)
test("one Android channel per kind, help loudest", () => {
  assert.deepEqual(
    PUSH_CHANNELS.map((c) => c.id),
    ["help", "key_account", "handover", "mention"],
  );
  assert.ok(PUSH_CHANNELS[0]!.importance >= PUSH_CHANNELS[3]!.importance);
});
// @relation(US-249, scope=range_end)

// @relation(US-229, scope=range_start)
test("the key-account actions: Call opens the conversation's call card, I'm coming answers and opens it; urls stay in-app", () => {
  const ka = parsePushData({ ...base, kind: "key_account", url: `/conversation/${lead}?entry=account` })!;
  assert.equal(actionUrl(ka, ACTION_CALL), `/conversation/${lead}?entry=account&act=call`);
  assert.equal(actionUrl(ka, ACTION_COMING), `/conversation/${lead}?entry=account&act=coming`);
  assert.equal(actionUrl(ka, "expo.modules.notifications.actions.DEFAULT"), `/conversation/${lead}?entry=account`);
  assert.ok(safeUrl(`/conversation/${lead}?entry=account&act=call`));
  assert.ok(!safeUrl(`/conversation/${lead}?entry=account&act=rm`));
});
// @relation(US-229, scope=range_end)

// @relation(US-249, scope=range_start)
test("live-sync texts are the server's: company first, the colleague's first name, never the visitor or a note", () => {
  const tr = (k: string, p?: Record<string, string | number>) => `${k}${p ? JSON.stringify(p) : ""}`;
  assert.deepEqual(localText("handover", { company: "Neumann Pumpen GmbH", name: "Jonas" }, tr), {
    title: "Neumann Pumpen GmbH",
    body: 'push.local.handover{"name":"Jonas"}',
  });
  assert.deepEqual(localText("mention", { company: null, name: null }, tr), {
    title: "push.local.mention.title",
    body: 'push.local.mention{"name":"push.local.someone"}',
  });
  assert.deepEqual(localText("help", { company: "Visit AG", name: "Anna" }, tr), {
    title: "Visit AG",
    body: 'push.local.help{"name":"Anna"}',
  });
});
// @relation(US-249, scope=range_end)
