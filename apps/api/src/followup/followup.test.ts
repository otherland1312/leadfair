// @relation(TST-026, REQ-F-050, scope=file)
// SPEC-23 unit variant and conditional attachment chosen by answer and
// language; placeholder whitelist; MIME building is header-injection safe.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Questionnaire } from "@leadfair/domain";
import { FollowUpTemplate, leadLanguage, render, safeDisplayName, selectVariant } from "./template.ts";
import { redactMailError } from "./routes.ts";
import { buildMime } from "./mail.ts";

const q: Questionnaire = {
  id: "q",
  title: "Q",
  questions: [
    { id: "interest", label: "Interest", type: "multi", options: ["X", "Y"] },
    { id: "budget", label: "Budget", type: "boolean" },
    {
      id: "detail",
      label: "Detail",
      type: "single",
      options: ["A", "B"],
      showIf: [{ question: "budget", equals: true }],
    },
  ],
  scoreRules: [],
};
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const t = FollowUpTemplate.parse({
  defaultLanguage: "en",
  fromName: "Sales",
  variants: [
    {
      key: "x_en",
      language: "en",
      when: [{ question: "interest", includes: "X" }],
      subject: "X for {{contact.firstName}}",
      body: "x",
    },
    { key: "detail_b", language: "en", when: [{ question: "detail", equals: "B" }], subject: "B", body: "b" },
    {
      key: "en",
      language: "en",
      subject: "Hello",
      body: "Hi {{contact.firstName}} {{unknown.key}}from {{event.name}}",
    },
    { key: "de", language: "de", subject: "Hallo", body: "Hallo" },
  ],
  attachments: [
    { assetId: A, when: [{ question: "interest", includes: "X" }] },
    { assetId: B, when: [{ question: "interest", includes: "X" }], languages: ["de"] },
  ],
});

// @relation(TST-026, REQ-F-050, scope=range_start)
test("answer 'product X' preselects variant X and attaches brochure X", () => {
  const s = selectVariant(t, q, { answers: { interest: ["X"] } });
  assert.deepEqual([s.variant.key, s.language, s.attachments], ["x_en", "en", [A]]);
});
// @relation(TST-026, REQ-F-050, scope=range_end)

// @relation(TST-026, REQ-F-050, scope=range_start)
test("language picks the variant set; a German visitor gets the German fallback and the German brochure", () => {
  const s = selectVariant(t, q, {
    answers: { interest: ["X"] },
    consent: { marketingEmail: true, capturedAt: "x", noticeVersion: "v", language: "de" },
  });
  assert.deepEqual([s.variant.key, s.language, s.attachments], ["de", "de", [A, B]]);
  assert.equal(leadLanguage({ locale: "de-AT" }, t), "de");
  assert.equal(leadLanguage({ locale: "fr-FR" }, t), "en", "unsupported language -> template default");
});
// @relation(TST-026, REQ-F-050, scope=range_end)

// @relation(TST-026, REQ-F-050, scope=range_start)
test("answers of hidden questions are ignored (SPEC-07 semantics); no match -> fallback, no attachment", () => {
  assert.equal(selectVariant(t, q, { answers: { budget: true, detail: "B" } }).variant.key, "detail_b");
  assert.equal(
    selectVariant(t, q, { answers: { budget: false, detail: "B" } }).variant.key,
    "en",
    "detail is hidden when budget is false",
  );
  assert.deepEqual(selectVariant(t, q, { answers: { interest: ["Y"] } }).attachments, []);
});
// @relation(TST-026, REQ-F-050, scope=range_end)

test("SPEC-23 template rules: a default-language fallback is required; subjects cannot carry line breaks", () => {
  assert.equal(
    FollowUpTemplate.safeParse({
      defaultLanguage: "en",
      fromName: "S",
      variants: [{ key: "a", language: "de", subject: "s", body: "b" }],
    }).success,
    false,
  );
  assert.equal(
    FollowUpTemplate.safeParse({
      defaultLanguage: "en",
      fromName: "S",
      variants: [{ key: "a", language: "en", subject: "s\nBcc: x", body: "b" }],
    }).success,
    false,
  );
  assert.equal(
    FollowUpTemplate.safeParse({
      defaultLanguage: "en",
      fromName: "S",
      variants: [
        { key: "a", language: "en", subject: "s", body: "b" },
        { key: "a", language: "de", subject: "s", body: "b" },
      ],
    }).success,
    false,
    "unique keys",
  );
});

test("SPEC-23 rendering: whitelisted placeholders only; values never break the subject line", () => {
  const x = { contact: { firstName: "Ann\r\nBcc: evil@x.example" }, eventName: "Messe", senderName: "S" };
  assert.equal(
    render("Hi {{contact.firstName}} {{unknown.key}}from {{event.name}}", { ...x, contact: { firstName: "Ann" } }),
    "Hi Ann from Messe",
  );
  assert.equal(render("For {{contact.firstName}}", x, { subject: true }), "For Ann Bcc: evil@x.example");
  assert.equal(render("{{constructor}}{{__proto__}}", x), "", "no prototype lookups");
});

test("SPEC-23 MIME: headers cannot be injected; non-ASCII is encoded; attachments are base64 parts", () => {
  const m = buildMime(
    {
      from: { name: "Müller\r\nBcc: a@b.c", address: "f@l.local" },
      to: "v@x.example\r\nBcc: z@z.z",
      subject: "Grüße\nX-Evil: 1",
      text: "Hallo",
      attachments: [{ filename: 'a"b.pdf', contentType: "application/pdf", content: Buffer.from("%PDF-1") }],
      messageId: "m1@leadfair",
    },
    new Date(0),
  );
  const head = m.split("\r\n\r\n")[0]!;
  assert.ok(!/^Bcc:/im.test(head) && !/^X-Evil:/im.test(head), "no injected header lines");
  assert.match(head, /^Subject: =\?UTF-8\?B\?/m);
  assert.match(m, /Content-Disposition: attachment; filename="ab.pdf"/);
  assert.ok(m.includes(Buffer.from("%PDF-1").toString("base64")));
});

test("SPEC-23 the From display name is always an encoded-word; names with addresses, links or quotes are refused", () => {
  const head = buildMime(
    {
      from: { name: "PayPal Security <security@paypal.com>", address: "f@l.local" },
      to: "v@x.example",
      subject: "s",
      text: "t",
      attachments: [],
      messageId: "m@l",
      listUnsubscribe: "https://app.test/u/abc",
    },
    new Date(0),
  ).split("\r\n\r\n")[0]!;
  assert.match(
    head,
    /^From: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <f@l\.local>$/m,
    "the raw name never appears as an address",
  );
  assert.ok(!head.includes("<security@paypal.com>"));
  assert.match(head, /^List-Unsubscribe: <https:\/\/app\.test\/u\/abc>$/m);
  assert.match(head, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);
  for (const bad of ["A <a@b.c>", "x@y.z", 'Say "hi"', "www.bank.example", "see https://x.y", "paypal.com support"])
    assert.equal(safeDisplayName(bad), false, bad);
  for (const ok of ["Muster Sales", "Müller, Vertrieb", "ACME (Booth 4)"]) assert.equal(safeDisplayName(ok), true, ok);
});

test("SPEC-23 a fallback in the default language is recorded (and its attachments chosen) in that language", () => {
  const onlyConditionalDe = FollowUpTemplate.parse({
    defaultLanguage: "en",
    fromName: "S",
    variants: [
      { key: "de_x", language: "de", when: [{ question: "interest", includes: "X" }], subject: "X", body: "x" },
      { key: "en", language: "en", subject: "E", body: "e" },
    ],
    attachments: [{ assetId: A, languages: ["en"] }],
  });
  const sel = selectVariant(onlyConditionalDe, q, {
    answers: { interest: ["Y"] },
    consent: { marketingEmail: true, capturedAt: "", language: "de" } as any,
    locale: "de",
  });
  assert.deepEqual([sel.variant.key, sel.language, sel.attachments], ["en", "en", [A]]);
});

test("provider error texts lose every address before they are stored", () => {
  assert.equal(
    redactMailError("SMTP: expected 250, got 550 5.1.1 <max@muster.example>: Recipient rejected").includes("@"),
    false,
  );
});
