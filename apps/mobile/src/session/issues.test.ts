// Changes the phone parked by itself (the session was gone: 401; or no connection) were
// never judged by the server and must not read "Server refused this change". They say the real reason, count as
// "on this phone", and go out again after the sign-in / reconnect. Only a real server rejection keeps "refused".
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildList } from "@leadfair/capture-core";
import { translate } from "../i18n/catalogue.ts";
import { boothState, verdict } from "../reminders/day.ts";
import { NOW, Q, row } from "../reminders/fixtures.ts";
import { issueOrigin, issueReason, parkedCauses, syncSetsOf } from "./issues.ts";

const say = (r: ReturnType<typeof issueReason>, lang: "en" | "de" = "en") => translate(lang, r.key as never, r.params);

// @relation(US-242, scope=range_start)
test("a change held because the session ended (401) is 'Not sent yet — sign in again', never 'Server refused'", () => {
  const held = { lead_id: "l1", code: "held", reason: "nora@leadfair.test" };
  assert.equal(issueOrigin(held.code, held.reason), "signin");
  assert.equal(say(issueReason(held, "nora@leadfair.test")), "Not sent yet — sign in again.");
  assert.equal(say(issueReason(held, "")), "Not sent yet — sign in again.");
  assert.equal(
    say(issueReason(held, "jonas@leadfair.test")),
    "Not sent yet — nora@leadfair.test must sign in again to send it.",
  );
  assert.doesNotMatch(say(issueReason(held, "x"), "de"), /abgelehnt/);
  // older app versions parked a signed-out person's 401 as a 403 of their own making
  assert.equal(issueOrigin("http_403", "session of the signed-out person ended"), "signin");
  assert.equal(issueOrigin("http_403", "no session for the signed-out person"), "signin");
});
// @relation(US-242, scope=range_end)

// @relation(US-242, scope=range_start)
test("a change parked for lack of connection says 'Waiting for connection'; a real server rejection keeps 'refused'", () => {
  assert.equal(issueOrigin("network", "upload failed"), "network");
  assert.equal(say(issueReason({ lead_id: "l", code: "network", reason: "x" }, "me")), "Waiting for connection.");
  for (const [code, reason] of [
    ["event_scope", "event not in your scope"],
    ["http_403", "forbidden"],
    ["http_400", "bad request"],
    ["dropped:readonly", "x"],
  ] as const) {
    assert.equal(issueOrigin(code, reason), "server", code);
    assert.equal(say(issueReason({ lead_id: "l", code, reason }, "me")), `Server refused this change: ${reason}`);
  }
});
// @relation(US-242, scope=range_end)

// @relation(US-242, scope=range_start)
test("a held lead counts as 'on this phone' in the row and the verdict, not as refused by the server", () => {
  const mine = row({ completed_at: new Date(NOW - 60_000).toISOString(), crm_status: null });
  const refused = row({ crm_status: null });
  const sets = syncSetsOf(
    [],
    [
      { lead_id: mine.id, code: "held", reason: "me" },
      { lead_id: refused.id, code: "event_scope", reason: "out of scope" },
    ],
    new Set(),
  );
  const items = buildList([mine, refused], Q, sets);
  const byId = new Map(items.map((i) => [i.row.id, i]));
  assert.equal(boothState(byId.get(mine.id)!), "local");
  assert.equal(boothState(byId.get(refused.id)!), "refused");
  assert.deepEqual(
    sets.issueRows.map((r) => r.lead_id),
    [refused.id],
    "only the server's rejection is an issue row",
  );
  assert.deepEqual([...sets.parkedHere.keys()], [mine.id]);
  const v = verdict(
    buildList([mine], Q, syncSetsOf([], [{ lead_id: mine.id, code: "held", reason: "me" }], new Set())),
    { now: NOW, online: true },
  );
  assert.notEqual(v.kind, "refused");
});
// @relation(US-242, scope=range_end)

// @relation(US-331-AC3, scope=range_start)
test("the verdict (list and Settings) names the cause of changes the server never received, never 'refused'", () => {
  const held = row({ completed_at: new Date(NOW - 60_000).toISOString(), crm_status: null });
  const waiting = row({ completed_at: new Date(NOW - 60_000).toISOString(), crm_status: null });
  const issues = [
    { lead_id: held.id, code: "held", reason: "a@x" },
    { lead_id: waiting.id, code: "network", reason: "x" },
  ];
  const sets = syncSetsOf([], issues, new Set());
  const say = (v: ReturnType<typeof verdict>) => translate("en", v.key as never, v.params);
  const both = verdict(buildList([held, waiting], Q, sets), { now: NOW, online: true, parked: parkedCauses(issues) });
  assert.equal(both.kind, "signin");
  assert.equal(say(both), "1 lead not sent yet: sign in again to send it.");
  const net = verdict(buildList([waiting], Q, syncSetsOf([], [issues[1]!], new Set())), {
    now: NOW,
    online: true,
    parked: parkedCauses([issues[1]!]),
  });
  assert.equal(net.kind, "waiting");
  assert.equal(say(net), "1 lead is waiting for a connection. It goes out by itself.");
  assert.doesNotMatch(translate("de", both.key as never, both.params), /abgelehnt/);
});
// @relation(US-331-AC3, scope=range_end)
