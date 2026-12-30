// @relation(US-248, scope=file)
// Contact buttons and the call note.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  callNoteBody,
  contactLinks,
  shouldAskNote,
  noteTitleKey,
  teamsAddressPayload,
  teamsOpensInBrowser,
} from "./contact.ts";

// @relation(US-248-AC1, scope=range_start)
test("Call (dialer), WhatsApp and Teams only with the colleague's own profile data, the workspace's buttons and installed apps", () => {
  const jonas = { phone: "+4915112345678", label: "jonas@kessler.de" };
  const all = { buttons: ["phone", "teams", "whatsapp"] as const, installed: { teams: true, whatsapp: true } };
  assert.deepEqual(contactLinks(jonas, all), [
    { kind: "phone", url: "tel:+4915112345678" },
    { kind: "teams", url: "https://teams.microsoft.com/l/call/0/0?users=jonas%40kessler.de" },
    { kind: "teams_chat", url: "https://teams.microsoft.com/l/chat/0/0?users=jonas%40kessler.de" },
    { kind: "whatsapp", url: "https://wa.me/4915112345678" },
  ]);
  assert.deepEqual(
    contactLinks(jonas, { buttons: ["phone", "whatsapp"], installed: { teams: true, whatsapp: false } }).map(
      (l) => l.kind,
    ),
    ["phone"],
    "WhatsApp not installed: hidden; Teams not chosen by the workspace",
  );
  assert.deepEqual(
    contactLinks({ phone: null, label: "mia@kessler.de" }, all).map((l) => l.kind),
    ["teams", "teams_chat"],
    "no own number: no Call, no WhatsApp",
  );
  assert.deepEqual(
    contactLinks({ phone: "0151 123", label: "not-an-email" }, all),
    [],
    "only E.164 numbers and work e-mails",
  );
});
// @relation(US-248-AC1, scope=range_end)

// @relation(US-248-AC5, scope=range_start)
test("the Teams links use the member's Teams address from the server, not the sign-in label; no Teams address = no Teams button", () => {
  const all = { buttons: ["phone", "teams"] as const, installed: { teams: false, whatsapp: false } };
  assert.deepEqual(
    contactLinks(
      { phone: null, label: "jonas@kessler.de", teamsAddress: "jonas.weber@kessler.onmicrosoft.com" },
      all,
    ).map((l) => l.url),
    [
      "https://teams.microsoft.com/l/call/0/0?users=jonas.weber%40kessler.onmicrosoft.com",
      "https://teams.microsoft.com/l/chat/0/0?users=jonas.weber%40kessler.onmicrosoft.com",
    ],
  );
  assert.deepEqual(
    contactLinks({ phone: "+4915112345678", label: "jonas@kessler.de", teamsAddress: null }, all).map((l) => l.kind),
    ["phone"],
    "Teams address switched off",
  );
});
// @relation(US-248-AC5, scope=range_end)

// @relation(US-248-AC6, scope=range_start)
test("'Teams chat' next to 'Teams call'; https links that open the Teams app when installed, otherwise the browser (shown without the installed check)", () => {
  const links = contactLinks(
    { label: "x@kessler.de", teamsAddress: "jonas@kessler.de" },
    { buttons: ["teams"], installed: { teams: false, whatsapp: false } },
  );
  assert.deepEqual(
    links.map((l) => l.kind),
    ["teams", "teams_chat"],
  );
  for (const l of links)
    assert.match(l.url, /^https:\/\/teams\.microsoft\.com\/l\/(call|chat)\/0\/0\?users=jonas%40kessler\.de$/);
});
// @relation(US-248-AC6, scope=range_end)

// @relation(US-248-AC2, scope=range_start)
test("back in the app after a contact from a conversation: a note sheet (call with X, start, approx. duration); no sheet for a short glance", () => {
  const p = { leadId: "l", name: "Jonas", kind: "phone" as const, startedAt: Date.parse("2026-11-30T14:05:00Z") };
  assert.equal(shouldAskNote(p, p.startedAt + 1_000), false);
  assert.equal(shouldAskNote(p, p.startedAt + 190_000), true);
  assert.equal(shouldAskNote(null, p.startedAt + 190_000), false);
  const body = callNoteBody(p, p.startedAt + 190_000, " He sends the datasheet by Friday ", {
    head: (k, v) => `${k === "phone" ? "Call" : k} with ${v.name} · ${v.time} · approx. ${v.min} min`,
    time: () => "14:05",
  });
  assert.equal(body, "Call with Jonas · 14:05 · approx. 3 min\nHe sends the datasheet by Friday");
});
// @relation(US-248-AC2, scope=range_end)

// @relation(US-248-AC2, scope=range_start)
test("A2U-17 the note sheet after a Teams chat asks about the chat, not a call; Teams links without the app say they open in the browser", () => {
  assert.equal(noteTitleKey("teams_chat"), "teams.chatTitle");
  assert.equal(noteTitleKey("teams"), "call.title");
  assert.equal(noteTitleKey("phone"), "call.title");
  const links = contactLinks(
    { label: "x@kessler.de", teamsAddress: "jonas@kessler.de" },
    { buttons: ["teams"], installed: { teams: false, whatsapp: false } },
  );
  assert.equal(teamsOpensInBrowser(links, { teams: false }), true);
  assert.equal(teamsOpensInBrowser(links, { teams: true }), false);
  assert.equal(teamsOpensInBrowser([{ kind: "phone", url: "tel:+49" }], { teams: false }), false);
});
// @relation(US-248-AC2, scope=range_end)

// @relation(US-248-AC4, scope=range_start)
test("A2U-04 own Teams address on the phone: sign-in e-mail, another address (validated) or none", () => {
  assert.deepEqual(teamsAddressPayload("default", ""), { teamsAddress: null });
  assert.deepEqual(teamsAddressPayload("off", "x"), { teamsAddress: false });
  assert.deepEqual(teamsAddressPayload("custom", " Lisa.Schmidt@Weber.de "), { teamsAddress: "lisa.schmidt@weber.de" });
  assert.equal(teamsAddressPayload("custom", "Lisa Schmidt"), null, "invalid: the app's own message");
});
// @relation(US-248-AC4, scope=range_end)
