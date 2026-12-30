// Production mail path without a vendor account: the SMTP relay adapter (STARTTLS required, AUTH PLAIN,
// host allow-list, DKIM by the platform) against a TLS-enabled Mailpit standing in for SES SMTP
// eu-central-1. Run the catcher:
//   docker run -d --rm --name leadfair-mailpit-tls -p 127.0.0.1:1146:1025 -p 127.0.0.1:8146:8025 \
//     -v $CERTS:/certs:ro -e MP_SMTP_TLS_CERT=/certs/cert.pem -e MP_SMTP_TLS_KEY=/certs/key.pem \
//     -e MP_SMTP_REQUIRE_STARTTLS=true -e MP_SMTP_AUTH_ACCEPT_ANY=true axllent/mailpit:v1.27.3
//   MAILPIT_TLS_URL=http://localhost:8146 SMTP_TLS_PORT=1146 SMTP_TLS_CA_FILE=$CERTS/cert.pem
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { MailProviderError, SmtpRelayProvider } from "../../apps/api/src/mail/provider.ts";

const api = process.env.MAILPIT_TLS_URL;
const skip =
  api && process.env.SMTP_TLS_CA_FILE
    ? false
    : "MAILPIT_TLS_URL / SMTP_TLS_CA_FILE not set (TLS mail catcher, see header)";

// @relation(US-119, scope=range_start)
test(
  "the relay adapter delivers over STARTTLS with AUTH and a DKIM signature of the tenant domain",
  { skip },
  async () => {
    const ca = readFileSync(process.env.SMTP_TLS_CA_FILE!, "utf8");
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "der" },
    });
    const relay = new SmtpRelayProvider({
      host: "localhost",
      port: Number(process.env.SMTP_TLS_PORT ?? 1146),
      user: "AKIAEXAMPLE",
      pass: "secret",
      allowedHosts: ["localhost"],
      ca,
      name: "ses",
    });
    const to = `relay-${randomUUID().slice(0, 8)}@visitor.example`;
    const id = randomUUID();
    await relay.send({
      from: { name: "Kessler GmbH", address: "messe@kessler.example" },
      to,
      subject: "Bitte bestätigen Sie: E-Mails von Kessler GmbH",
      text: "Hallo,\nbitte bestätigen.",
      attachments: [],
      messageId: `${id}@kessler.example`,
      returnPath: "messe@bounce.kessler.example",
      dkim: { domain: "kessler.example", selector: "lc1", privateKey: privateKey as string },
      tags: { tenant: randomUUID(), message: id, kind: "doi" },
    });
    let found: any = null;
    for (let i = 0; i < 50 && !found; i++) {
      found =
        (await fetch(`${api}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`).then((r) => r.json()))
          .messages?.[0] ?? null;
      if (!found) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(found, "delivered");
    const hd = await fetch(`${api}/api/v1/message/${found.ID}/headers`).then((r) => r.json());
    assert.ok(hd["Dkim-Signature"][0].includes("d=kessler.example; s=lc1"));
    assert.equal(hd["Return-Path"]?.[0], "<messe@bounce.kessler.example>");
    // an untrusted certificate is refused before any credential is sent
    const strict = new SmtpRelayProvider({
      host: "localhost",
      port: Number(process.env.SMTP_TLS_PORT ?? 1146),
      user: "u",
      pass: "p",
      allowedHosts: ["localhost"],
    });
    await assert.rejects(
      strict.send({
        from: { name: "x", address: "a@kessler.example" },
        to,
        subject: "s",
        text: "t",
        attachments: [],
        messageId: `${randomUUID()}@x`,
      }),
      (e) => e instanceof MailProviderError,
    );
  },
);
// @relation(US-119, scope=range_end)
