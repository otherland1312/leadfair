// @relation(US-119, scope=file)
// RFC 5322 message builder + DKIM signing (RFC 6376, rsa-sha256, relaxed/relaxed) for tenant sending
// domains. The platform holds one DKIM key per tenant domain, so a mail from
// messe@kessler.example carries d=kessler.example and passes DMARC alignment with any relay (SES SMTP, an EU ESP).
import { createHash, createSign, randomUUID } from "node:crypto";

export interface MailAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
}
export interface MailMessage {
  from: { name: string; address: string };
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  attachments: MailAttachment[];
  /** stable id for provider-side de-duplication */
  messageId: string;
  /** RFC 8058: one-click unsubscribe URL (List-Unsubscribe + List-Unsubscribe-Post) */
  listUnsubscribe?: string;
  /** envelope sender (return path); default from.address */
  returnPath?: string;
  /** DKIM key of the sending domain (d= must be the From domain for DMARC alignment) */
  dkim?: DkimKey;
  /** provider correlation (bounce/complaint notifications): tenant + message id, no personal data */
  tags?: { tenant: string; message: string; kind: string; ref?: string };
  /** optional HTML alternative of `text` */
  html?: string;
  /** SES configuration set (event destinations for bounces and complaints) */
  configurationSet?: string;
}
export interface DkimKey {
  domain: string;
  selector: string;
  /** PEM (PKCS#8) */
  privateKey: string;
}

export const headerSafe = (s: string) => s.replace(/[\r\n]+/g, " ");
/** RFC 2047 encoded-words of at most 75 characters, folded (whole characters per word) */
export function encWords(s: string): string {
  const words: string[] = [];
  let cur = "";
  for (const ch of s) {
    if (Buffer.byteLength(cur + ch, "utf8") > 45) {
      words.push(cur);
      cur = "";
    }
    cur += ch;
  }
  if (cur || !words.length) words.push(cur);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join("\r\n ");
}
const encWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) && s.length <= 900 ? s : encWords(s));
const b64lines = (b: Buffer) => b.toString("base64").replace(/.{1,76}/g, "$&\r\n");

/** RFC 5322 message with a text part and base64 attachments; DKIM-signed when m.dkim is set. */
export function buildMime(m: MailMessage, date = new Date()): string {
  const boundary = `lc-${randomUUID()}`;
  const head = [
    // the display name is always an RFC 2047 encoded-word, so no character of it can act as an
    // address or a second mailbox in any client (the template schema also refuses <, >, @ and quotes)
    `From: ${encWords(headerSafe(m.from.name))} <${headerSafe(m.from.address)}>`,
    `To: <${headerSafe(m.to)}>`,
    ...(m.replyTo ? [`Reply-To: <${headerSafe(m.replyTo)}>`] : []),
    `Subject: ${encWord(headerSafe(m.subject))}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${headerSafe(m.messageId)}>`,
    ...(m.listUnsubscribe
      ? [`List-Unsubscribe: <${headerSafe(m.listUnsubscribe)}>`, "List-Unsubscribe-Post: List-Unsubscribe=One-Click"]
      : []),
    // SES event publishing (bounce/complaint with the message tags) needs a configuration set
    ...(m.configurationSet ? [`X-SES-CONFIGURATION-SET: ${tagSafe(m.configurationSet)}`] : []),
    // the tags are for SES (which strips X-SES-* headers); other relays would deliver them
    ...(m.tags && m.configurationSet
      ? [
          `X-SES-MESSAGE-TAGS: lc_tenant=${tagSafe(m.tags.tenant)}, lc_message=${tagSafe(m.tags.message)}, lc_kind=${tagSafe(m.tags.kind)}`,
        ]
      : []),
    // fallback: an authenticated reference (the unsubscribe token), not the ids in clear
    ...(m.tags?.ref ? [`X-LC-Ref: ${m.tags.ref.replace(/[^A-Za-z0-9_-]/g, "")}`] : []),
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];
  const textPart = [
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64lines(Buffer.from(m.text, "utf8")),
  ].join("\r\n");
  // text + HTML as multipart/alternative when the message has an HTML body
  const alt = `alt-${randomUUID()}`;
  const bodyPart = m.html
    ? [
        `Content-Type: multipart/alternative; boundary="${alt}"`,
        "",
        `--${alt}`,
        textPart,
        `--${alt}`,
        [
          "Content-Type: text/html; charset=utf-8",
          "Content-Transfer-Encoding: base64",
          "",
          b64lines(Buffer.from(m.html, "utf8")),
        ].join("\r\n"),
        `--${alt}--`,
      ].join("\r\n")
    : textPart;
  const parts = [
    [`--${boundary}`, bodyPart].join("\r\n"),
    ...m.attachments.map((a) =>
      [
        `--${boundary}`,
        `Content-Type: ${headerSafe(a.contentType)}; name="${headerSafe(a.filename).replace(/"/g, "")}"`,
        "Content-Transfer-Encoding: base64",
        `Content-Disposition: attachment; filename="${headerSafe(a.filename).replace(/"/g, "")}"`,
        "",
        b64lines(a.content),
      ].join("\r\n"),
    ),
  ];
  const body = `${parts.join("\r\n")}\r\n--${boundary}--\r\n`;
  if (m.dkim) head.unshift(dkimSign(head, body, m.dkim, date));
  return `${head.join("\r\n")}\r\n\r\n${body}`;
}
const tagSafe = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);

// ---------- DKIM (RFC 6376 §3.4.2 relaxed canonicalization) ----------
export function relaxedBody(body: string): string {
  const lines = body.split("\r\n").map((l) => l.replace(/[ \t]+/g, " ").replace(/ +$/, ""));
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.length ? `${lines.join("\r\n")}\r\n` : "";
}
export function relaxedHeader(line: string): string {
  const i = line.indexOf(":");
  const name = line.slice(0, i).trim().toLowerCase();
  const value = line
    .slice(i + 1)
    .replace(/\r\n(?=[ \t])/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
  return `${name}:${value}`;
}
const SIGNED = [
  "from",
  "to",
  "reply-to",
  "subject",
  "date",
  "message-id",
  "list-unsubscribe",
  "list-unsubscribe-post",
  "mime-version",
  "content-type",
];

export function dkimSign(headers: string[], body: string, key: DkimKey, date = new Date()): string {
  const bh = createHash("sha256").update(relaxedBody(body)).digest("base64");
  const picked = headers.filter((h) => SIGNED.includes(h.slice(0, h.indexOf(":")).trim().toLowerCase()));
  const names = picked.map((h) => h.slice(0, h.indexOf(":")).trim().toLowerCase());
  const sigHead = `DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=${key.domain}; s=${key.selector}; t=${Math.floor(date.getTime() / 1000)}; h=${names.join(":")}; bh=${bh}; b=`;
  const data = [...picked.map(relaxedHeader), relaxedHeader(sigHead)].join("\r\n");
  const b = createSign("RSA-SHA256").update(data).sign(key.privateKey, "base64");
  return `${sigHead}${b}`;
}
