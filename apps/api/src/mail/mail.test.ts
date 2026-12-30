// @relation(US-119, US-235-AC1, US-233-AC2, scope=file)
// unit tests: signed links (DOI, unsubscribe), DKIM canonicalization + signature, DNS record
// verification rules, relay host allow-list, DOI mail texts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, createVerify, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { doiToken, parseDoi, parseUnsubscribe, unsubscribeToken, esc } from "./tokens.ts";
import { buildMime, relaxedBody, relaxedHeader } from "./mime.ts";
import { domainRecords, mailDomainConfig, openPrivateKey, sealPrivateKey, verifyRecords } from "./domains.ts";
import { StubDns } from "./dns.ts";
import { makeMailProvider, SmtpRelayProvider } from "./provider.ts";

const DKIM_KEY = randomBytes(32);
import { doiMail, noticeMail } from "./texts.ts";

const key = "tenant-hash-key";
const T = randomUUID();
const C = randomUUID();

// @relation(US-235, scope=range_start)
describe("signed links", () => {
  // @relation(US-235-AC1, scope=range_start)
  test("a DOI token verifies, carries its cycle, expires and refuses any change; short, no personal data", () => {
    const exp = new Date(Date.now() + 86_400_000);
    const tok = doiToken(key, T, C, exp, 3);
    assert.equal(tok.length, 72, "short link");
    const p = parseDoi(tok, () => key)!;
    assert.deepEqual([p.tenantId, p.consentId, p.cycle, p.expired], [T, C, 3, false]);
    assert.equal(parseDoi(tok, () => key, new Date(exp.getTime() + 1000))!.expired, true);
    assert.equal(
      parseDoi(tok, () => "other-key"),
      null,
      "another tenant key",
    );
    const b = Buffer.from(tok, "base64url");
    for (const i of [17, 33, 36]) {
      const x = Buffer.from(b);
      x[i] = x[i]! ^ 1;
      assert.equal(
        parseDoi(x.toString("base64url"), () => key),
        null,
        `byte ${i} changed (record, cycle, expiry)`,
      );
    }
    assert.equal(
      parseDoi(`${tok}x`, () => key),
      null,
    );
    assert.ok(!/@/.test(tok));
  });
  // @relation(US-235-AC1, scope=range_end)
  // @relation(US-343-AC4, scope=range_start)
  test("an unsubscribe token verifies per message", () => {
    const m = randomUUID();
    const tok = unsubscribeToken(key, T, m);
    assert.equal(tok.length, 64);
    assert.deepEqual(
      parseUnsubscribe(tok, () => key),
      { tenantId: T, messageId: m },
    );
    assert.equal(
      parseUnsubscribe(unsubscribeToken("other", T, m), () => key),
      null,
    );
    assert.equal(esc(`<a href="x">'&`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  });
  // @relation(US-343-AC4, scope=range_end)
});
// @relation(US-235, scope=range_end)

// @relation(US-119, scope=range_start)
describe("DKIM and DNS records", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  test("relaxed canonicalization (RFC 6376 3.4.2 / 3.4.4)", () => {
    assert.equal(relaxedHeader("Subject:  Hello \t World \r\n  again "), "subject:Hello World again");
    assert.equal(relaxedBody("a  b \r\nc\t\r\n\r\n\r\n"), "a b\r\nc\r\n");
    assert.equal(relaxedBody("\r\n\r\n"), "");
  });
  // @relation(US-119, scope=range_start)
  test("the platform signs with the tenant domain key; the signature verifies with the published record", () => {
    const pub = (publicKey as Buffer).toString("base64");
    const raw = buildMime({
      from: { name: "Kessler", address: "messe@kessler.example" },
      to: "v@visitor.example",
      subject: "Bitte bestätigen",
      text: "Hallo\n.\nZeile",
      attachments: [],
      messageId: `${C}@kessler.example`,
      listUnsubscribe: "https://x/u/t",
      dkim: { domain: "kessler.example", selector: "lc1", privateKey: privateKey as string },
      tags: { tenant: T, message: C, kind: "doi" },
      configurationSet: "leadfair-events",
    });
    const [head, ...rest] = raw.split("\r\n\r\n");
    const lines = head!.split("\r\n");
    const sig = lines[0]!;
    assert.match(
      sig,
      /^DKIM-Signature: v=1; a=rsa-sha256; c=relaxed\/relaxed; d=kessler\.example; s=lc1; t=\d+; h=from:to:subject:date:message-id:list-unsubscribe:list-unsubscribe-post:mime-version:content-type; bh=/,
    );
    const tags = Object.fromEntries(
      sig
        .slice(16)
        .split("; ")
        .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
    );
    assert.equal(
      tags.bh,
      createHash("sha256")
        .update(relaxedBody(rest.join("\r\n\r\n")))
        .digest("base64"),
    );
    const data = [
      ...(tags.h as string)
        .split(":")
        .map((n) => relaxedHeader(lines.find((l) => l.toLowerCase().startsWith(`${n}:`))!)),
      relaxedHeader(sig.replace(/b=[^;]*$/, "b=")),
    ].join("\r\n");
    assert.ok(
      createVerify("RSA-SHA256")
        .update(data)
        .verify(createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" }), tags.b, "base64"),
    );
    assert.match(raw, new RegExp(`^X-SES-MESSAGE-TAGS: lc_tenant=${T}, lc_message=${C}, lc_kind=doi\\r$`, "m"));
  });
  // @relation(US-119, scope=range_end)
  // @relation(US-119, scope=range_start)
  test("the private key is sealed per tenant and domain row", () => {
    const id = randomUUID();
    const sealed = sealPrivateKey(DKIM_KEY, T, id, privateKey as string);
    assert.ok(!sealed.toString("latin1").includes("PRIVATE KEY"));
    assert.equal(openPrivateKey(DKIM_KEY, T, id, sealed), privateKey);
    assert.throws(() => openPrivateKey(DKIM_KEY, randomUUID(), id, sealed));
    assert.throws(() => openPrivateKey(DKIM_KEY, T, randomUUID(), sealed));
  });
  // @relation(US-119, scope=range_end)
  // @relation(US-119-AC1, scope=range_start)
  test("verification names missing and mismatching records; DMARC accepts the customer's policy", async () => {
    const cfg = mailDomainConfig({});
    const recs = domainRecords("kessler.example", "lc1", "QUJD", cfg);
    const dns = new StubDns();
    assert.deepEqual(
      (await verifyRecords(recs, dns, cfg)).map((c) => c.reason),
      ["missing", "missing", "missing", "missing"],
    );
    dns.set("txt", "lc1._domainkey.kessler.example", ["v=DKIM1; k=rsa; p=QUJE"]);
    dns.set("mx", "bounce.kessler.example", ["mx.other.example"]);
    dns.set("txt", "bounce.kessler.example", ["v=spf1 include:amazonses.com ~all"]);
    dns.set("txt", "_dmarc.kessler.example", ["v=DMARC1; p=quarantine; rua=mailto:x@kessler.example"]);
    assert.deepEqual(
      (await verifyRecords(recs, dns, cfg)).map((c) => [c.key, c.reason]),
      [
        ["dkim", "mismatch"],
        ["return_path_mx", "mismatch"],
        ["spf", null],
        ["dmarc", null],
      ],
    );
    dns.set("txt", "lc1._domainkey.kessler.example", ["v=DKIM1; k=rsa; p=QU JD"]);
    dns.set("mx", "bounce.kessler.example", ["feedback-smtp.eu-central-1.amazonses.com"]);
    assert.ok((await verifyRecords(recs, dns, cfg)).every((c) => c.ok));
    dns.set("txt", "bounce.kessler.example", ["v=spf1 include:amazonses.com.evil.example ~all"]);
    assert.equal(
      (await verifyRecords(recs, dns, cfg)).find((c) => c.key === "spf")!.ok,
      false,
      "include must be the relay itself",
    );
    assert.equal(recs.find((r) => r.key === "spf")!.value, "v=spf1 include:amazonses.com ~all");
    assert.equal(
      domainRecords(
        "kessler.example",
        "lc1",
        "QUJD",
        mailDomainConfig({ MAIL_SPF_INCLUDE: "spf.mailjet.com", MAIL_RETURN_PATH_MX: "bounce.mailjet.com" }),
      )[1]!.value,
      "bounce.mailjet.com",
    );
  });
  // @relation(US-119-AC1, scope=range_end)
});
// @relation(US-119, scope=range_end)

describe("P2 production relay configuration", () => {
  test("the relay adapter talks only to allow-listed hosts with credentials; SES EU endpoints by default", () => {
    assert.throws(
      () =>
        new SmtpRelayProvider({
          host: "smtp.evil.example",
          port: 587,
          user: "u",
          pass: "p",
          allowedHosts: ["email-smtp.eu-central-1.amazonaws.com"],
        }),
      /not in SMTP_RELAY_ALLOWED_HOSTS/,
    );
    assert.throws(
      () =>
        new SmtpRelayProvider({
          host: "email-smtp.eu-central-1.amazonaws.com",
          port: 587,
          user: "",
          pass: "",
          allowedHosts: ["email-smtp.eu-central-1.amazonaws.com"],
        }),
      /SMTP_USER/,
    );
    // an SES relay without a configuration set would never report bounces/complaints
    assert.throws(
      () => makeMailProvider({ MAIL_PROVIDER: "smtp-relay", SMTP_USER: "AKIA", SMTP_PASSWORD: "x" }),
      /MAIL_SES_CONFIGURATION_SET/,
    );
    const p = makeMailProvider({
      MAIL_PROVIDER: "smtp-relay",
      SMTP_USER: "AKIA",
      SMTP_PASSWORD: "x",
      MAIL_SES_CONFIGURATION_SET: "leadfair-events",
    });
    assert.equal(p.name, "ses");
    assert.throws(() =>
      makeMailProvider({
        MAIL_PROVIDER: "smtp-relay",
        SMTP_HOST: "smtp.gmail.com",
        SMTP_USER: "a",
        SMTP_PASSWORD: "b",
      }),
    );
    assert.equal(
      makeMailProvider({ NODE_ENV: "production" }).name,
      "eu-stub",
      "production without configuration refuses to send",
    );
  });
});

// @relation(US-235, US-233, scope=range_start)
describe("mail texts", () => {
  // @relation(US-235-AC1, US-233-AC2, scope=range_start)
  test("the DOI mail cites the wording and version, has one confirm and one no-thanks link and the Art. 14 notice", () => {
    const v = {
      firstName: "Erika",
      company: "Kessler GmbH",
      eventName: "Hannover Messe",
      consentText: "Ja, E-Mails.",
      version: "v2",
      confirmUrl: "https://a/doi/T?lang=de",
      declineUrl: "https://a/doi/T/no?lang=de",
      validUntil: new Date("2027-05-01T10:00:00Z"),
      notice: "Wir speichern …",
      noticeVersion: "n3",
      privacyUrl: "https://kessler.example/ds",
      unsubscribeUrl: "https://a/u/U",
    };
    const de = doiMail(v, "de");
    assert.equal(de.subject, "Bitte bestätigen Sie: E-Mails von Kessler GmbH");
    for (const s of [
      "„Ja, E-Mails.“",
      "Wortlaut Fassung v2",
      v.confirmUrl,
      v.declineUrl,
      "Datenschutzhinweis (Art. 14 DSGVO, Fassung n3)",
      "Verantwortlich: Kessler GmbH",
      v.privacyUrl,
      v.unsubscribeUrl,
      "1. Mai 2027",
    ])
      assert.ok(de.text.includes(s), s);
    assert.equal(de.text.split(v.confirmUrl).length - 1, 1);
    assert.match(doiMail(v, "en", true).subject, /^Reminder: Please confirm: e-mails from Kessler GmbH$/);
    const n = noticeMail(v, "en");
    assert.match(n.text, /Privacy notice \(Art\. 14 GDPR, version n3\)/);
    assert.ok(!n.text.includes("/doi/"), "a notice mail has no consent link");
  });
  // @relation(US-235-AC1, US-233-AC2, scope=range_end)
});
// @relation(US-235, US-233, scope=range_end)
