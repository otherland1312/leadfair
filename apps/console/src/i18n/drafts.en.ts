// @relation(US-346, scope=range_start)
// Namespace "drafts" (follow-up draft). Key prefix: draft, fu. Add keys here and in drafts.de.ts only.
export const draftsEn = {
  "fu.title": "Follow-up",
  "fu.template": "Event template mail (sent by leadfair)",
  "fu.templateNote":
    "Separate from your personal mail: leadfair sends the event's template only with confirmed marketing consent, a paid pass and a verified sending domain.",
  "draft.title": "Personal mail from your mailbox",
  "draft.aiBadge": "AI draft",
  "draft.intro":
    "A short personal mail from this conversation's notes, answers and promises. You check it and send it from your own mailbox; leadfair sends nothing.",
  "draft.mk.confirmed":
    "Marketing consent confirmed (double opt-in): the AI writes the personal mail freely from the notes; a second check removes every sentence the notes do not support. An offer from the notes may stay, and the event's template mail may be sent.",
  "draft.mk.doi_pending":
    "Marketing consent is waiting for the visitor's confirmation (double opt-in). Until then the personal mail holds only the greeting, thanks, what the visitor asked for (team notes), the agreed tasks and at most one personal sentence by the AI; everything else is built from the record. No offers; the event's template mail waits.",
  "draft.mk.withdrawn":
    "The visitor withdrew marketing consent. The personal mail holds only the greeting, thanks, what the visitor asked for (team notes), the agreed tasks and at most one personal sentence by the AI; everything else is built from the record. No offers, no template mail.",
  "draft.mk.none":
    "The visitor did not give marketing consent. The personal mail holds only the greeting, thanks, what the visitor asked for (team notes), the agreed tasks and at most one personal sentence by the AI; everything else is built from the record. No offers, no template mail.",
  "draft.create": "Draft follow-up",
  "draft.regenerate": "Write again",
  "draft.progress": "Writing and checking the draft from the notes, answers and promises … {n} s",
  "draft.slow": "Taking longer than usual. You can open the next lead; the draft will be here when you come back.",
  "draft.cancel": "Stop waiting",
  "draft.language": "Language",
  "draft.lang.de": "German",
  "draft.lang.en": "English",
  "draft.lang.fr": "French",
  "draft.lang.it": "Italian",
  "draft.lang.es": "Spanish",
  "draft.lang.nl": "Dutch",
  "draft.shorter": "Shorter",
  "draft.formal": "More formal",
  "draft.address": "Form of address",
  "draft.sie": "Sie",
  "draft.du": "Du",
  "draft.optionsChanged": "Options changed: write again to apply them.",
  "draft.confirmRewrite": "Your changes to the text will be replaced by a new draft.",
  "draft.replace": "Replace my changes",
  "draft.keepEditing": "Keep my text",
  "draft.aiMark":
    "Written by AI from this conversation's record and checked against it. Check every sentence before you send it.",
  "draft.details": "Details",
  "draft.meta": "Model {model} · prompt {prompt}",
  "draft.withheld":
    "{n, plural, one {# line of the notes or answers read like an instruction to an AI and was not used.} other {# lines of the notes or answers read like instructions to an AI and were not used.}}",
  "draft.subject": "Subject",
  "draft.body": "Text",
  "draft.subjectReplaced": "The suggested subject “{text}” was replaced: {why}",
  "draft.flag.not_in_record": "“{claim}” is not in the notes or promises",
  "draft.flag.colleague": "{claim} is not on this conversation",
  "draft.flag.link": "the link or address {claim} is not in the notes",
  "draft.flag.offer_without_consent": "an offer (“{claim}”) needs marketing consent",
  "draft.flag.instruction": "it reads like an instruction to an AI",
  "draft.flag.unverified": "the check found no note or promise that says “{claim}”",
  "draft.mk.doi_expired":
    "The visitor gave marketing consent at the stand, but did not confirm the double opt-in mail in time (expired). The personal mail holds only the greeting, thanks, what the visitor asked for (team notes), the agreed tasks and at most one personal sentence by the AI; everything else is built from the record. No offers, no template mail.",
  "draft.mk.doi_declined":
    "The visitor gave marketing consent at the stand, but declined the double opt-in mail. The personal mail holds only the greeting, thanks, what the visitor asked for (team notes), the agreed tasks and at most one personal sentence by the AI; everything else is built from the record. No offers, no template mail.",
  "draft.removedSummary": "Removed, struck through below: {parts}.",
  "draft.removedBy.consent": "{n, plural, one {# needs} other {# need}} marketing consent",
  "draft.removedBy.record": "{n} not in the notes or promises",
  "draft.removedBy.unsafe": "{n} with an unknown link or an instruction",
  "draft.ifTrue": "If one of them is true, add it to the notes and write again, or insert it under “Edit text”.",
  "draft.personalWhy":
    "the AI sentence may only say that you enjoyed the conversation about a recorded topic; it said more",
  "draft.flag.not_requested":
    "the task does not answer a request recorded in the notes (only call-back, material and meeting tasks go in without one)",
  "draft.notInsertable": "needs marketing consent, cannot be inserted",
  "draft.notInsertableUnsafe": "may come from a manipulated note or answer, cannot be inserted",
  "draft.responsible": "You can change anything in your mail program. You are responsible for what you send.",
  "draft.removed": "Removed",
  "draft.edit": "Edit text",
  "draft.backToReview": "Back to the checked view",
  "draft.removedList": "Removed sentences, with the reason. Insert one only if you know it is true.",
  "draft.insert": "Insert",
  "draft.stale":
    "The visitor's marketing consent changed after this draft was written, so it may hold an offer the visitor no longer agreed to. Write it again before you send it.",
  "draft.whatYouSent": "This is the text you marked as sent.",
  "draft.openOutlook": "Open in Outlook (web)",
  "draft.outlookHint": "Outlook on the web for Microsoft 365 work accounts. Desktop Outlook: use “Open in mail app”.",
  "draft.openGmail": "Open in Gmail",
  "draft.openMail": "Open in mail app",
  "draft.textCopied": "text is copied",
  "draft.copy": "Copy",
  "draft.copyText": "Copy text",
  "draft.copySubject": "Copy subject",
  "draft.copied": "Copied to the clipboard.",
  "draft.copyFailed": "Copying did not work: select the text and copy it yourself.",
  "draft.longBody":
    "The text is too long for this mail link: the link opens with recipient and subject, and the text is copied. Paste it into the mail.",
  "draft.noEmail": "This conversation has no e-mail address: copy the text into your mail.",
  "draft.markSent": "Mark as sent",
  "draft.sentAt": "Sent from your own mailbox on {date}",
  "draft.lastSent": "Follow-up sent on {date}",
  "draft.sentNote": "Noted in the conversation: “Follow-up sent (from own mailbox)”.",
  "draft.to": "To",
  "draft.writeYourself": "Write it yourself",
  "draft.fallbackSubject": "Your visit to our stand",
  "draft.err.budget":
    "Your workspace's AI budget for this month is used up. Write this mail yourself, or ask an owner to raise the budget.",
  "draft.err.tooMany":
    "This conversation has reached today's limit of AI drafts. Edit the last draft or write the mail yourself.",
  "draft.err.unavailable": "AI drafts are not available in this workspace right now. Write this mail yourself.",
  "draft.err.busy": "The AI service is busy. Try again in a moment.",
  "draft.err.noRoute": "No EU AI service is available right now. Try again in a moment.",
  "draft.err.failed": "The draft could not be written. Try again.",
  "draft.err.consentChanged":
    "The visitor's marketing consent changed after this draft was written. Write it again before you send it.",
  "draft.err.network": "No connection to leadfair. Check the network and try again.",
} as const;
// @relation(US-346, scope=range_end)
