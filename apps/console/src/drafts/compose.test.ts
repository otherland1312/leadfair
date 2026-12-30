// @relation(US-346-AC4, scope=file)
// Compose links: encoding, the length fallback and the copy text (pure; the e2e drives the panel).
import { test } from "node:test";
import assert from "node:assert/strict";
import { composeLinks, copyText, LINK_MAX, LINK_MAX_BY_TARGET } from "./compose.ts";

// @relation(US-346-AC4, scope=range_start)
test("Outlook web, Gmail and mailto links carry recipient, subject and body, encoded (no header injection)", () => {
  const body = "Guten Tag Frau Ähm,\n\nanbei das Datenblatt DR-40 & mehr: 10 % ?\nViele Grüße";
  const links = composeLinks("vera.visitor@visit.test", "Datenblatt\r\nBcc: evil@x.example", body);
  assert.deepEqual(
    links.map((l) => l.target),
    ["outlook", "gmail", "mailto"],
  );
  for (const l of links) {
    assert.equal(l.bodyInLink, true);
    const u = new URL(l.href);
    const q = l.target === "mailto" ? new URLSearchParams(l.href.split("?")[1]) : u.searchParams;
    assert.equal(q.get(l.target === "gmail" ? "su" : "subject"), "Datenblatt Bcc: evil@x.example", "one subject line");
    assert.equal(q.get("body"), body.replace(/\n/g, "\r\n"));
    assert.ok(!q.has("bcc") && !q.has("cc"), "no extra header parameters");
  }
  assert.match(
    links[0]!.href,
    /^https:\/\/outlook\.office\.com\/mail\/deeplink\/compose\?to=vera\.visitor%40visit\.test&/,
  );
  assert.match(links[1]!.href, /^https:\/\/mail\.google\.com\/mail\/\?view=cm&fs=1&to=vera\.visitor%40visit\.test&su=/);
  assert.match(links[2]!.href, /^mailto:vera\.visitor@visit\.test\?subject=/);
});
// @relation(US-346-AC4, scope=range_end)

// @relation(US-346-AC4, scope=range_start)
test("a body too long for a link: the link carries recipient and subject only (the body goes to the clipboard)", () => {
  const long = "Lorem ipsum dolor sit amet. ".repeat(400);
  const links = composeLinks("a@b.de", "Hello", long);
  for (const l of links) {
    assert.equal(l.bodyInLink, false);
    assert.ok(l.href.length <= LINK_MAX_BY_TARGET[l.target]);
    assert.ok(!l.href.includes("body="));
    assert.ok(l.href.includes("a%40b.de") || l.href.includes("a@b.de"));
  }
});
// @relation(US-346-AC4, scope=range_end)

// @relation(US-346-AC7, scope=range_start)
test("no usable address: no compose link (copy only); a crafted address is not used", () => {
  assert.deepEqual(composeLinks(null, "s", "b"), []);
  assert.deepEqual(composeLinks("", "s", "b"), []);
  assert.deepEqual(composeLinks("a@b.de?bcc=evil@x.example", "s", "b"), []);
  assert.deepEqual(composeLinks("a@b.de&cc=x@y.de", "s", "b"), []);
  assert.equal(copyText(null, "Subj", "Body", { to: "To", subject: "Subject" }), "Subject: Subj\n\nBody");
});
// @relation(US-346-AC7, scope=range_end)

// @relation(US-346-AC4, scope=range_start)
test("with an address, Copy puts the body only on the clipboard (it goes into an open compose window)", () => {
  assert.equal(copyText("a@b.de", "Subj", "Body", { to: "An", subject: "Betreff" }), "Body");
});
// @relation(US-346-AC4, scope=range_end)

// @relation(US-346-AC4, scope=range_start)
test("Outlook web and Gmail carry bodies up to 8 000 characters; mailto stays at 2 000", () => {
  const mid = "Wir haben über Ihre Linie gesprochen. ".repeat(80);
  const [outlook, gmail, mailto] = composeLinks("a@b.de", "Hallo", mid);
  assert.equal(outlook!.bodyInLink, true);
  assert.equal(gmail!.bodyInLink, true);
  assert.equal(mailto!.bodyInLink, false);
  assert.equal(LINK_MAX, 2000);
  assert.ok(outlook!.href.length <= 8000 && mailto!.href.length <= 2000);
});
// @relation(US-346-AC4, scope=range_end)

// @relation(US-346-AC4, scope=range_start)
test("a subject that alone is too long for the link is cut until the link fits", () => {
  const cjk = "展会后续跟进资料".repeat(40);
  for (const l of composeLinks("a@b.de", cjk, "x".repeat(9000))) {
    assert.equal(l.bodyInLink, false);
    assert.ok(l.href.length <= LINK_MAX_BY_TARGET[l.target], `${l.target} ${l.href.length}`);
    const q = l.target === "mailto" ? new URLSearchParams(l.href.split("?")[1]) : new URL(l.href).searchParams;
    assert.ok((q.get(l.target === "gmail" ? "su" : "subject") ?? "").length > 0, "a shortened subject is still there");
  }
});
// @relation(US-346-AC4, scope=range_end)
