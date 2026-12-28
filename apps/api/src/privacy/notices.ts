// Default notice texts (legitimate interest + Art. 14 notice for capture; prior consent for
// marketing e-mail, UWG §7). DRAFTS: the texts need a lawyer review before the pilot. A workspace
// publishes its own versions (POST /api/consent-notices); these apply until it does.
export type Purpose = "marketing_email" | "capture_notice" | "partner_sharing" | "marketing_question";
export type Lang = "de" | "en";

export const DEFAULT_NOTICE_VERSION = "default-v1";

export const DEFAULT_NOTICES: Record<Purpose, Record<Lang, string>> = {
  capture_notice: {
    en: "We store your business contact details and the notes from our conversation to follow up on your enquiry (legitimate interest, Art. 6(1)(f) GDPR). You can object or ask for access or deletion at any time; see our privacy notice.",
    de: "Wir speichern Ihre geschäftlichen Kontaktdaten und die Notizen aus unserem Gespräch, um Ihre Anfrage zu bearbeiten (berechtigtes Interesse, Art. 6 Abs. 1 lit. f DSGVO). Sie können jederzeit widersprechen oder Auskunft und Löschung verlangen; siehe unsere Datenschutzhinweise.",
  },
  marketing_email: {
    en: "Yes, I would like to receive information about products and events by e-mail. I can withdraw this consent at any time.",
    de: "Ja, ich möchte Informationen zu Produkten und Veranstaltungen per E-Mail erhalten. Diese Einwilligung kann ich jederzeit widerrufen.",
  },
  // contract 1.2: the short question staff read aloud; the phone's built-in question
  // (apps/mobile/src/consent/texts.ts BUILTIN_QUESTIONS) is the same wording
  marketing_question: {
    en: "May we e-mail you the offer and occasional news? You can withdraw at any time.",
    de: "Dürfen wir Ihnen das Angebot und gelegentlich News per E-Mail schicken? Sie können jederzeit widerrufen.",
  },
  partner_sharing: {
    en: "Yes, my contact details may be shared with the partner named at the booth for the same purpose. I can withdraw this consent at any time.",
    de: "Ja, meine Kontaktdaten dürfen zum selben Zweck an den am Stand genannten Partner weitergegeben werden. Diese Einwilligung kann ich jederzeit widerrufen.",
  },
};
