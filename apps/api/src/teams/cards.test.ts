// @relation(US-261, scope=file)
// Adaptive Card renderer, text escaping, size cap, HTTP outcome classes, egress policy from env.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cardMessage, MAX_CARD_BYTES, plain, renderCard, CardTooLarge } from "./cards.ts";
import { classifyStatus, teamsEgressFromEnv, DEFAULT_TEAMS_POLICY, TEAMS_SIGNAL_KINDS } from "./delivery.ts";
import { firstNameOf, TEAMS_ADDRESS_RE } from "./address.ts";

const content = (m: any) => m.attachments[0].content;

// @relation(US-261-AC3, scope=range_start)
test("card text is plain: Markdown, <at> tags, template functions and control characters are neutralised; values cut to length", () => {
  assert.equal(plain("Müller *Hydraulik* [GmbH](http://evil)"), "Müller \\*Hydraulik\\* \\[GmbH\\](http://evil)");
  assert.equal(plain("<at>CEO</at> & Co"), "‹at›CEO‹/at› & Co");
  assert.equal(plain("{{DATE(2026-01-01T00:00:00Z)}} ${x}"), "{ {DATE(2026-01-01T00:00:00Z)}} $ {x}");
  assert.equal(plain("Line1\nLine2‮evil\u0000"), "Line1 Line2 evil");
  assert.equal(plain("- list"), "\\- list");
  assert.equal(plain("1. AG"), "1\\. AG");
  assert.equal(plain("x".repeat(300)).length, 120);
  assert.equal(plain(null), "");
});
// @relation(US-261-AC3, scope=range_end)

// @relation(US-261-AC3, scope=range_start)
test("top-lead card: Workflows message with an Adaptive Card 1.4, company, rating level, first name, event, 'Open in leadfair'", () => {
  const m: any = cardMessage(
    {
      kind: "top_lead",
      company: "Müller GmbH",
      rating: "Hot",
      capturedBy: "Lisa",
      event: "Hannover Messe",
      url: "https://app.leadfair.example/console/leads/1",
    },
    "en",
  );
  assert.equal(m.type, "message");
  assert.equal(m.attachments[0].contentType, "application/vnd.microsoft.card.adaptive");
  const c = content(m);
  assert.equal(c.type, "AdaptiveCard");
  assert.equal(c.version, "1.4");
  assert.equal(c.body[0].text, "Top lead: Müller GmbH");
  assert.deepEqual(c.body[1].facts, [
    { title: "Rating", value: "Hot" },
    { title: "Captured by", value: "Lisa" },
    { title: "Event", value: "Hannover Messe" },
  ]);
  assert.deepEqual(c.actions, [
    { type: "Action.OpenUrl", title: "Open in leadfair", url: "https://app.leadfair.example/console/leads/1" },
  ]);
  const de: any = cardMessage(
    { kind: "top_lead", company: null, rating: null, capturedBy: null, event: "Messe", url: null },
    "de",
  );
  assert.equal(content(de).body[0].text, "Top-Lead: (Firma nicht angegeben)");
  assert.equal(content(de).actions, undefined);
});
// @relation(US-261-AC3, scope=range_end)

// @relation(US-261-AC5, scope=range_start)
test("key-account card: mention entity with the Teams address; plain name without an address or with mentions off", () => {
  const base = {
    kind: "key_account" as const,
    company: "Key AG",
    capturedBy: "Lisa",
    booth: "B12",
    event: "Messe",
    url: null,
  };
  const m: any = content(
    cardMessage(
      { ...base, owner: { name: "Jonas *Weber*", teamsAddress: "jonas@kessler.example" }, mention: true },
      "en",
    ),
  );
  assert.deepEqual(m.msteams.entities, [
    {
      type: "mention",
      text: "<at>Jonas *Weber*</at>",
      mentioned: { id: "jonas@kessler.example", name: "Jonas *Weber*" },
    },
  ]);
  assert.equal(m.body[1].text, "<at>Jonas *Weber*</at>, your account is at booth B12 now, with Lisa.");
  const off: any = content(
    cardMessage(
      { ...base, owner: { name: "Jonas Weber", teamsAddress: "jonas@kessler.example" }, mention: false },
      "en",
    ),
  );
  assert.equal(off.msteams.entities, undefined);
  assert.equal(off.body[1].text, "Jonas Weber, your account is at booth B12 now, with Lisa.");
  const none: any = content(cardMessage({ ...base, owner: null, mention: true }, "de"));
  assert.equal(none.body[1].text, "Ihr Kunde ist jetzt am Stand B12, bei Lisa.");
});
// @relation(US-261-AC5, scope=range_end)

// @relation(US-261-AC7, scope=range_start)
test("cards <= 28 KB: a long merged card is cut (title keeps the real count), an oversize single card is refused", () => {
  const items = Array.from({ length: 400 }, (_, i) => ({
    company: `Company ${i} ${"x".repeat(100)}`,
    rating: "Hot",
    capturedBy: "Lisa",
    url: `https://app.leadfair.example/console/leads/${"0".repeat(36)}`,
  }));
  const r = renderCard({ kind: "top_lead_merged", items, event: "Messe" }, "en");
  assert.ok(r.bytes <= MAX_CARD_BYTES, `${r.bytes}`);
  assert.equal(content(JSON.parse(r.body)).body[0].text, "400 more top leads");
  assert.throws(
    () =>
      renderCard({ kind: "top_lead", company: "x", rating: null, capturedBy: null, event: "e", url: null }, "en", 100),
    CardTooLarge,
  );
});
// @relation(US-261-AC7, scope=range_end)

// @relation(US-261-AC6, scope=range_start)
test("evening summary card: team totals by level; per-person block only when given", () => {
  const c: any = content(
    cardMessage(
      {
        kind: "digest",
        event: "Messe",
        day: "2026-12-01",
        conversations: 7,
        byRating: [{ label: "Hot", n: 2 }],
        help: 1,
        handovers: 2,
        keyAccounts: 0,
        perPerson: null,
        url: null,
      },
      "en",
    ),
  );
  assert.deepEqual(
    c.body[1].facts.map((f: any) => `${f.title}=${f.value}`),
    ["Conversations=7", "· Hot=2", "Help requests=1", "Hand-overs=2", "Key-account arrivals=0"],
  );
  assert.ok(!JSON.stringify(c).includes("Per person"));
  const p: any = content(
    cardMessage(
      {
        kind: "digest",
        event: "Messe",
        day: "2026-12-01",
        conversations: 7,
        byRating: null,
        help: 0,
        handovers: 0,
        keyAccounts: 0,
        perPerson: [{ name: "Lisa", n: 4 }],
        url: null,
      },
      "de",
    ),
  );
  assert.ok(JSON.stringify(p).includes("Pro Person"));
});
// @relation(US-261-AC6, scope=range_end)

// @relation(US-261-AC8, scope=range_start)
test("flow answers: 401/403/404/410 break the channel, 429 waits (Retry-After), 400/413 dead letter, 5xx and redirects retry", () => {
  const p = DEFAULT_TEAMS_POLICY;
  assert.equal(classifyStatus(202, null, p).kind, "ok");
  for (const s of [401, 403, 404, 410])
    assert.deepEqual(classifyStatus(s, null, p), { kind: "broken", status: s, code: `http_${s}` });
  assert.deepEqual(classifyStatus(429, "7", p), { kind: "rate", status: 429, retryAfterMs: 7000 });
  assert.deepEqual(classifyStatus(429, null, p), { kind: "rate", status: 429, retryAfterMs: p.retryAfterMs });
  assert.equal(classifyStatus(413, null, p).kind, "refused");
  assert.equal(classifyStatus(400, null, p).kind, "refused");
  assert.deepEqual(classifyStatus(302, null, p), { kind: "failed", status: 302, error: "redirect_not_followed" });
  assert.deepEqual(classifyStatus(503, null, p), { kind: "failed", status: 503, error: "http_503" });
  assert.equal(p.windowPosts, 25);
  assert.equal(p.windowMs, 300_000);
  assert.equal(p.failuresToBreak, 5);
  assert.ok(!TEAMS_SIGNAL_KINDS.includes("mention"), "mentions are personal (push), never a channel card");
});
// @relation(US-261-AC8, scope=range_end)

// @relation(US-261-AC2, scope=range_start)
test("egress from env: https 443 to Workflows hosts in production; dev overrides refused in production", () => {
  assert.deepEqual(teamsEgressFromEnv({}), {
    allowHttp: false,
    allowPrivate: false,
    allowPorts: [443],
    timeoutMs: 8000,
  });
  assert.deepEqual(
    teamsEgressFromEnv({ WEBHOOK_EGRESS_ALLOW_HTTP: "true", WEBHOOK_EGRESS_ALLOW_PRIVATE: "true" }).extraHosts,
    ["127.0.0.1", "localhost"],
  );
  assert.throws(
    () => teamsEgressFromEnv({ NODE_ENV: "production", WEBHOOK_EGRESS_ALLOW_PRIVATE: "true" }),
    /production/,
  );
});
// @relation(US-261-AC2, scope=range_end)

// @relation(US-248-AC4, scope=range_start)
test("Teams address form and first names", () => {
  for (const ok of ["jonas@kessler.example", "jonas.weber@kessler.onmicrosoft.com", "j-w_1+x@sub.kessler.co.uk"])
    assert.ok(TEAMS_ADDRESS_RE.test(ok), ok);
  for (const bad of [
    "jonas",
    "jonas@",
    "@kessler.example",
    "a b@kessler.example",
    "jonas@kessler",
    "<a@b.de>",
    "a@b.de;c@d.de",
  ])
    assert.ok(!TEAMS_ADDRESS_RE.test(bad), bad);
  assert.equal(firstNameOf("Jonas Weber"), "Jonas");
  assert.equal(firstNameOf(null, "lisa.schmidt@kessler.example"), "Lisa");
  assert.equal(firstNameOf("anna-maria.x@kessler.example"), "Anna");
  assert.equal(firstNameOf(null, null), null);
});
// @relation(US-248-AC4, scope=range_end)

// @relation(US-261-AC3, scope=range_start)
// ---------------------------------------------------------------- links, next steps, chat buttons, dates, mentions
test("visitor-typed company names never become links: URLs and bare host names are broken for Teams' auto-linking", () => {
  const c: any = content(
    cardMessage(
      {
        kind: "top_lead",
        company: "Login-Portal https://kessler-sso.example/reset www.evil.example",
        rating: null,
        capturedBy: null,
        event: "Messe",
        url: null,
      },
      "en",
    ),
  );
  const title = c.body[0].text as string;
  assert.ok(!title.includes("://"), title);
  assert.ok(!/kessler-sso\.example|www\.evil\.example/.test(title), title);
  assert.match(title, /Login-Portal https:⁄⁄kessler-sso․example/);
  // ordinary company names stay as they are
  assert.equal(
    content(
      cardMessage(
        {
          kind: "top_lead",
          company: "Müller GmbH & Co. KG",
          rating: null,
          capturedBy: null,
          event: "Messe",
          url: null,
        },
        "en",
      ),
    ).body[0].text,
    "Top lead: Müller GmbH & Co. KG",
  );
});
// @relation(US-261-AC3, scope=range_end)

// @relation(US-261-AC3, scope=range_start)
test("top-lead next line says where the contact is; without the capturer (hidden) no name", () => {
  const base = { kind: "top_lead" as const, company: "Müller GmbH", rating: "Hot", event: "Messe", url: null };
  assert.equal(
    content(cardMessage({ ...base, capturedBy: "Lisa" }, "en")).body.at(-1).text,
    "Open in leadfair for the contact and call today. Lisa spoke with them.",
  );
  const hidden: any = content(cardMessage({ ...base, capturedBy: null }, "de"));
  assert.equal(hidden.body.at(-1).text, "Kontakt in leadfair öffnen und heute anrufen.");
  assert.ok(!JSON.stringify(hidden).includes("Erfasst von"), "no 'captured by' fact when hidden");
});
// @relation(US-261-AC3, scope=range_end)

// @relation(US-261-AC4, scope=range_start)
test("help card: the request time and how long it stays open, the requester's name in the next step, and a Teams chat button", () => {
  const c: any = content(
    cardMessage(
      {
        kind: "help",
        booth: "7-410",
        topic: "Hydraulik",
        requester: "Mia",
        requesterTeams: "mia.schulz@weber.example",
        at: "14:05",
        openMin: 15,
        event: "SPS",
      },
      "de",
    ),
  );
  assert.equal(c.body.at(-1).text, "Zum Stand 7-410 kommen oder Mia anrufen.");
  assert.ok(c.body.some((b: any) => b.text === "14:05 · 15 Min. offen"));
  assert.deepEqual(c.actions, [
    {
      type: "Action.OpenUrl",
      title: "Chat mit Mia",
      url: "https://teams.microsoft.com/l/chat/0/0?users=mia.schulz%40weber.example",
    },
  ]);
  const en: any = content(
    cardMessage(
      {
        kind: "help",
        booth: null,
        topic: null,
        requester: null,
        requesterTeams: null,
        at: null,
        openMin: null,
        event: "SPS",
      },
      "en",
    ),
  );
  assert.equal(en.actions, undefined, "no Teams address: no button");
  assert.equal(en.body.at(-1).text, "Go to the booth or call your colleague.");
});
// @relation(US-261-AC4, scope=range_end)

// @relation(US-261-AC5, scope=range_start)
test("key-account card: German 'Ihr Kunde', and a Teams chat button to the colleague at the booth", () => {
  const base = {
    kind: "key_account" as const,
    company: "Key AG",
    capturedBy: "Lisa",
    capturedByTeams: "lisa@weber.example",
    booth: "B12",
    event: "Messe",
    url: "https://x/console/leads/1",
    mention: false,
    owner: { name: "Jonas Weber", teamsAddress: null },
  };
  const de: any = content(cardMessage(base, "de"));
  assert.equal(de.body[1].text, "Jonas Weber, Ihr Kunde ist jetzt am Stand B12, bei Lisa.");
  assert.deepEqual(
    de.actions.map((a: any) => a.title),
    ["In leadfair öffnen", "Chat mit Lisa"],
  );
  assert.equal(de.actions[1].url, "https://teams.microsoft.com/l/chat/0/0?users=lisa%40weber.example");
  const none: any = content(cardMessage({ ...base, owner: null }, "de"));
  assert.equal(none.body[1].text, "Ihr Kunde ist jetzt am Stand B12, bei Lisa.");
});
// @relation(US-261-AC5, scope=range_end)

// @relation(US-261-AC6, scope=range_start)
test("evening summary title with a localised date, not ISO", () => {
  const card = (lang: "de" | "en") =>
    content(
      cardMessage(
        {
          kind: "digest",
          event: "SPS",
          day: "2026-12-01",
          conversations: 1,
          byRating: null,
          help: 0,
          handovers: 0,
          keyAccounts: 0,
          perPerson: null,
          url: null,
        },
        lang,
      ),
    ).body[0].text;
  assert.equal(card("en"), "Booth summary: SPS, Tue 1 Dec");
  assert.equal(card("de"), "Standbilanz: SPS, Di., 1. Dez.");
});
// @relation(US-261-AC6, scope=range_end)

// @relation(US-261-AC1, scope=range_start)
test("the test card can carry a sample @mention of the sender, so the admin sees whether mentions resolve", () => {
  const c: any = content(
    cardMessage(
      {
        kind: "test",
        channel: "Vertrieb",
        cardTypes: ["key_account"],
        url: null,
        mention: { name: "Sara Yılmaz", teamsAddress: "sara@weber.example" },
      },
      "en",
    ),
  );
  assert.deepEqual(c.msteams.entities, [
    { type: "mention", text: "<at>Sara Yılmaz</at>", mentioned: { id: "sara@weber.example", name: "Sara Yılmaz" } },
  ]);
  assert.ok(
    c.body.some(
      (b: any) =>
        b.text ===
        "<at>Sara Yılmaz</at>: is your name highlighted? Then key-account cards can @mention account owners.",
    ),
  );
});
// @relation(US-261-AC1, scope=range_end)
