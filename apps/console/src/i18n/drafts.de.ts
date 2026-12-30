// @relation(US-346, scope=file)
// Namensraum "drafts" (Follow-up-Entwurf). Gleiche Schlüssel wie drafts.en.ts.
import type { draftsEn } from "./drafts.en.ts";

export const draftsDe: Record<keyof typeof draftsEn, string> = {
  "fu.title": "Follow-up",
  "fu.template": "Vorlagen-Mail des Events (sendet leadfair)",
  "fu.templateNote":
    "Getrennt von Ihrer persönlichen Mail: leadfair sendet die Vorlage des Events nur mit bestätigter Werbeeinwilligung, bezahltem Pass und geprüfter Absenderdomain.",
  "draft.title": "Persönliche Mail aus Ihrem Postfach",
  "draft.aiBadge": "KI-Entwurf",
  "draft.intro":
    "Eine kurze, persönliche Mail aus den Notizen, Antworten und Zusagen dieses Gesprächs. Sie prüfen sie und senden sie aus Ihrem eigenen Postfach; leadfair sendet nichts.",
  "draft.mk.confirmed":
    "Werbeeinwilligung bestätigt (Double-Opt-in): Die KI schreibt die persönliche Mail frei aus den Notizen; eine zweite Prüfung entfernt jeden Satz, den die Notizen nicht belegen. Ein Angebot aus den Notizen darf bleiben, und die Vorlagen-Mail des Events darf gesendet werden.",
  "draft.mk.doi_pending":
    "Die Werbeeinwilligung wartet auf die Bestätigung des Besuchers (Double-Opt-in). Bis dahin enthält die persönliche Mail nur Anrede, Dank, was der Besucher angefragt hat (Team-Notizen), die vereinbarten Aufgaben und höchstens einen persönlichen Satz der KI; alles andere ist aus dem Gespräch zusammengesetzt. Keine Angebote; die Vorlagen-Mail wartet.",
  "draft.mk.withdrawn":
    "Der Besucher hat die Werbeeinwilligung widerrufen. Die persönliche Mail enthält nur Anrede, Dank, was der Besucher angefragt hat (Team-Notizen), die vereinbarten Aufgaben und höchstens einen persönlichen Satz der KI; alles andere ist aus dem Gespräch zusammengesetzt. Keine Angebote, keine Vorlagen-Mail.",
  "draft.mk.none":
    "Der Besucher hat keine Werbeeinwilligung gegeben. Die persönliche Mail enthält nur Anrede, Dank, was der Besucher angefragt hat (Team-Notizen), die vereinbarten Aufgaben und höchstens einen persönlichen Satz der KI; alles andere ist aus dem Gespräch zusammengesetzt. Keine Angebote, keine Vorlagen-Mail.",
  "draft.create": "Follow-up entwerfen",
  "draft.regenerate": "Neu schreiben",
  "draft.progress": "Der Entwurf entsteht aus Notizen, Antworten und Zusagen und wird geprüft … {n} s",
  "draft.slow":
    "Das dauert länger als üblich. Sie können den nächsten Lead öffnen; der Entwurf ist hier, wenn Sie zurückkommen.",
  "draft.cancel": "Nicht mehr warten",
  "draft.language": "Sprache",
  "draft.lang.de": "Deutsch",
  "draft.lang.en": "Englisch",
  "draft.lang.fr": "Französisch",
  "draft.lang.it": "Italienisch",
  "draft.lang.es": "Spanisch",
  "draft.lang.nl": "Niederländisch",
  "draft.shorter": "Kürzer",
  "draft.formal": "Förmlicher",
  "draft.address": "Anrede",
  "draft.sie": "Sie",
  "draft.du": "Du",
  "draft.optionsChanged": "Optionen geändert: Schreiben Sie neu, um sie anzuwenden.",
  "draft.confirmRewrite": "Ihre Änderungen am Text werden durch einen neuen Entwurf ersetzt.",
  "draft.replace": "Meine Änderungen ersetzen",
  "draft.keepEditing": "Meinen Text behalten",
  "draft.aiMark":
    "Von KI aus den Daten dieses Gesprächs geschrieben und daran geprüft. Prüfen Sie jeden Satz, bevor Sie senden.",
  "draft.details": "Details",
  "draft.meta": "Modell {model} · Prompt {prompt}",
  "draft.withheld":
    "{n, plural, one {# Zeile aus Notizen oder Antworten las sich wie eine Anweisung an eine KI und wurde nicht verwendet.} other {# Zeilen aus Notizen oder Antworten lasen sich wie Anweisungen an eine KI und wurden nicht verwendet.}}",
  "draft.subject": "Betreff",
  "draft.body": "Text",
  "draft.subjectReplaced": "Der vorgeschlagene Betreff „{text}“ wurde ersetzt: {why}",
  "draft.flag.not_in_record": "„{claim}“ steht nicht in den Notizen oder Zusagen",
  "draft.flag.colleague": "{claim} ist nicht an diesem Gespräch beteiligt",
  "draft.flag.link": "der Link oder die Adresse {claim} steht nicht in den Notizen",
  "draft.flag.offer_without_consent": "ein Angebot („{claim}“) braucht eine Werbeeinwilligung",
  "draft.flag.instruction": "der Satz liest sich wie eine Anweisung an eine KI",
  "draft.flag.unverified": "die Prüfung fand keine Notiz oder Zusage, die „{claim}“ belegt",
  "draft.mk.doi_expired":
    "Der Besucher hat am Stand in Werbung eingewilligt, die Double-Opt-in-Mail aber nicht rechtzeitig bestätigt (abgelaufen). Die persönliche Mail enthält nur Anrede, Dank, was der Besucher angefragt hat (Team-Notizen), die vereinbarten Aufgaben und höchstens einen persönlichen Satz der KI; alles andere ist aus dem Gespräch zusammengesetzt. Keine Angebote, keine Vorlagen-Mail.",
  "draft.mk.doi_declined":
    "Der Besucher hat am Stand in Werbung eingewilligt, die Double-Opt-in-Mail aber abgelehnt. Die persönliche Mail enthält nur Anrede, Dank, was der Besucher angefragt hat (Team-Notizen), die vereinbarten Aufgaben und höchstens einen persönlichen Satz der KI; alles andere ist aus dem Gespräch zusammengesetzt. Keine Angebote, keine Vorlagen-Mail.",
  "draft.removedSummary": "Entfernt, unten durchgestrichen: {parts}.",
  "draft.removedBy.consent": "{n, plural, one {# braucht} other {# brauchen}} eine Werbeeinwilligung",
  "draft.removedBy.record": "{n} nicht in den Notizen oder Zusagen",
  "draft.removedBy.unsafe": "{n} mit unbekanntem Link oder Anweisung",
  "draft.ifTrue":
    "Stimmt einer davon, ergänzen Sie ihn in den Notizen und schreiben Sie neu, oder fügen Sie ihn unter „Text bearbeiten“ ein.",
  "draft.personalWhy":
    "der KI-Satz darf nur sagen, dass Sie sich über das Gespräch zu einem erfassten Thema gefreut haben; er sagte mehr",
  "draft.flag.not_requested":
    "die Aufgabe beantwortet keine in den Notizen erfasste Anfrage (ohne Anfrage nur Rückruf, Unterlagen und Termin)",
  "draft.notInsertable": "braucht eine Werbeeinwilligung, kann nicht eingefügt werden",
  "draft.notInsertableUnsafe": "kann aus einer manipulierten Notiz oder Antwort stammen, kann nicht eingefügt werden",
  "draft.responsible": "Im Mailprogramm können Sie alles ändern. Für das, was Sie senden, sind Sie verantwortlich.",
  "draft.removed": "Entfernt",
  "draft.edit": "Text bearbeiten",
  "draft.backToReview": "Zurück zur geprüften Ansicht",
  "draft.removedList": "Entfernte Sätze mit Grund. Fügen Sie einen nur ein, wenn Sie wissen, dass er stimmt.",
  "draft.insert": "Einfügen",
  "draft.stale":
    "Die Werbeeinwilligung des Besuchers hat sich geändert, nachdem dieser Entwurf geschrieben wurde. Er kann ein Angebot enthalten, dem der Besucher nicht mehr zugestimmt hat. Schreiben Sie ihn neu, bevor Sie senden.",
  "draft.whatYouSent": "Das ist der Text, den Sie als gesendet markiert haben.",
  "draft.openOutlook": "In Outlook (Web) öffnen",
  "draft.outlookHint":
    "Outlook im Web für Microsoft-365-Geschäftskonten. Desktop-Outlook: „Im Mailprogramm öffnen“ verwenden.",
  "draft.openGmail": "In Gmail öffnen",
  "draft.openMail": "Im Mailprogramm öffnen",
  "draft.textCopied": "Text wird kopiert",
  "draft.copy": "Kopieren",
  "draft.copyText": "Text kopieren",
  "draft.copySubject": "Betreff kopieren",
  "draft.copied": "In die Zwischenablage kopiert.",
  "draft.copyFailed": "Kopieren hat nicht geklappt: Markieren Sie den Text und kopieren Sie ihn selbst.",
  "draft.longBody":
    "Der Text ist für diesen Mail-Link zu lang: Der Link öffnet mit Empfänger und Betreff, der Text ist kopiert. Fügen Sie ihn in die Mail ein.",
  "draft.noEmail": "Dieses Gespräch hat keine E-Mail-Adresse: Kopieren Sie den Text in Ihre Mail.",
  "draft.markSent": "Als gesendet markieren",
  "draft.sentAt": "Am {date} aus dem eigenen Postfach gesendet",
  "draft.lastSent": "Follow-up am {date} gesendet",
  "draft.sentNote": "Im Gespräch notiert: „Follow-up gesendet (aus dem eigenen Postfach)“.",
  "draft.to": "An",
  "draft.writeYourself": "Selbst schreiben",
  "draft.fallbackSubject": "Ihr Besuch an unserem Stand",
  "draft.err.budget":
    "Das KI-Budget Ihres Arbeitsbereichs für diesen Monat ist aufgebraucht. Schreiben Sie diese Mail selbst, oder bitten Sie einen Inhaber, das Budget zu erhöhen.",
  "draft.err.tooMany":
    "Für dieses Gespräch ist das Tageslimit für KI-Entwürfe erreicht. Bearbeiten Sie den letzten Entwurf oder schreiben Sie die Mail selbst.",
  "draft.err.unavailable":
    "KI-Entwürfe sind in diesem Arbeitsbereich gerade nicht verfügbar. Schreiben Sie diese Mail selbst.",
  "draft.err.busy": "Der KI-Dienst ist ausgelastet. Versuchen Sie es gleich noch einmal.",
  "draft.err.noRoute": "Gerade ist kein KI-Dienst in der EU erreichbar. Versuchen Sie es gleich noch einmal.",
  "draft.err.failed": "Der Entwurf konnte nicht geschrieben werden. Versuchen Sie es noch einmal.",
  "draft.err.consentChanged":
    "Die Werbeeinwilligung des Besuchers hat sich geändert, nachdem dieser Entwurf geschrieben wurde. Schreiben Sie ihn neu, bevor Sie senden.",
  "draft.err.network": "Keine Verbindung zu leadfair. Prüfen Sie das Netzwerk und versuchen Sie es noch einmal.",
};
