// Namespace "visitor". Key prefixes: visitor, sig. Add keys here and in visitor.de.ts only.
// Frame strings of the visitor screen, always in the *visitor's* language (translate(visitorLang, …)).
// Visitor screens address the visitor politely (DE "Sie"); the consent wording is the published text.
export const visitorEn = {
  "visitor.intro": "Please read. Tick the box only if you agree.",
  "visitor.spoken.yes": "You told our team: yes. Tick the box to confirm it yourself.",
  "visitor.spoken.no": "You told our team: no. Tick the box only if you agree after all.",
  "visitor.decline": "No, I do not agree",
  "visitor.declined": "You do not agree. We will not send you e-mails.",
  "visitor.confirm.later": "If you tick it, we will ask you by e-mail to confirm once we have your address.",
  "visitor.optional": "Optional",
  "visitor.confirm": "If you tick it, we will send you one e-mail to confirm.",
  "visitor.withdraw": "You can withdraw at any time: every e-mail has an unsubscribe link.",
  "visitor.notice": "Privacy notice",
  "visitor.notice.title": "Privacy notice",
  "visitor.notice.scan": "Scan with your phone to read the full privacy notice.",
  "visitor.notice.qr": "QR code: link to the full privacy notice",
  "visitor.signature": "Your signature (optional)",
  "visitor.savefailed": "This could not be saved. Please give the phone back to staff.",
  "sig.clear": "Clear",
} as const;
