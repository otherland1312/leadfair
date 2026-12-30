// @relation(US-117, scope=range_start)
// Namespace "consent". Key prefixes: consent. Add keys here and in consent.de.ts only.
// Staff strings of the consent step, in the staff UI language. The consent wording itself is never here:
// it is the DPO-published text (src/consent/texts.ts).
export const consentEn = {
  "consent.title": "Consent",
  "consent.ask": "Ask the visitor:",
  "consent.agrees": "What the visitor agrees to:",
  "consent.question.std": "Standard question: your privacy officer has not published one.",
  "consent.updated": "The wording was updated. Read the new version before you ask.",
  "consent.updated.show": "Show the new wording",
  "consent.override.title": "Change the visitor's own answer?",
  "consent.override.body": "The visitor answered on the screen. Change it to what they told you: {answer}?",
  "consent.override.change": "Change",
  "consent.override.keep": "Keep",
  "consent.noanswer": "The visitor gave the phone back without answering.",
  "consent.withdraw": "Visitor withdraws consent",
  "consent.withdrawn": "Withdrawn: no e-mails.",
  "consent.addemail": "Add e-mail address",
  "consent.speaks": "Visitor's language",
  "consent.yes": "Yes",
  "consent.no": "No",
  "consent.answer": "Visitor's answer",
  "consent.yes.note": "The visitor gets an e-mail to confirm.",
  "consent.yes.noemail": "The confirmation e-mail goes out once an e-mail address is entered.",
  "consent.no.note": "Noted: no e-mails.",
  "consent.byvisitor": "Answered by the visitor on the screen.",
  "consent.version": "Published wording {version}",
  "consent.draft": "Draft wording: your privacy officer has not published a text yet.",
  "consent.show": "Show the visitor",
  "consent.notice": "Privacy notice QR",
  "consent.notice.nolink":
    'The published notice names no privacy page (e.g. "Privacy notice: https://…"). Add it in the console.',
  "consent.signed": "Signed by the visitor.",
  "consent.complete": "Complete lead",
  "consent.done.online": "Lead complete. On its way to the CRM.",
  "consent.done.offline": "Lead complete. Saved on this phone, sent when online.",
  "consent.noconsent": "No consent: follow-up e-mails stay off.",
} as const;
// @relation(US-117, scope=range_end)
