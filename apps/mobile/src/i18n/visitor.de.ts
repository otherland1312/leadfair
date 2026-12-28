// Namensraum "visitor". Gleiche Schlüssel wie visitor.en.ts.
import type { visitorEn } from "./visitor.en.ts";

export const visitorDe: Record<keyof typeof visitorEn, string> = {
  "visitor.intro": "Bitte lesen Sie. Kreuzen Sie nur an, wenn Sie zustimmen.",
  "visitor.spoken.yes": "Sie haben unserem Team gesagt: ja. Bestätigen Sie es selbst mit dem Häkchen.",
  "visitor.spoken.no": "Sie haben unserem Team gesagt: nein. Kreuzen Sie nur an, wenn Sie doch zustimmen.",
  "visitor.decline": "Nein, ich stimme nicht zu",
  "visitor.declined": "Sie stimmen nicht zu. Wir schicken Ihnen keine E-Mails.",
  "visitor.confirm.later":
    "Wenn Sie ankreuzen, bitten wir Sie per E-Mail um Bestätigung, sobald wir Ihre Adresse haben.",
  "visitor.optional": "Freiwillig",
  "visitor.confirm": "Wenn Sie ankreuzen, schicken wir Ihnen eine E-Mail zur Bestätigung.",
  "visitor.withdraw": "Widerruf jederzeit möglich: jede E-Mail enthält einen Abmeldelink.",
  "visitor.notice": "Datenschutzhinweise",
  "visitor.notice.title": "Datenschutzhinweise",
  "visitor.notice.scan": "Mit Ihrem Telefon scannen, um die vollständigen Datenschutzhinweise zu lesen.",
  "visitor.notice.qr": "QR-Code: Link zu den vollständigen Datenschutzhinweisen",
  "visitor.signature": "Ihre Unterschrift (freiwillig)",
  "visitor.savefailed": "Das konnte nicht gespeichert werden. Bitte geben Sie das Telefon an das Team zurück.",
  "sig.clear": "Zurücksetzen",
};
