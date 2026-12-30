// @relation(US-261, scope=file)
// Namensraum "teams" (Teams-Kanalkarten und Teams-Adressen). Gleiche Schlüssel wie teams.en.ts.
import type { teamsEn } from "./teams.en.ts";

export const teamsDe: Record<keyof typeof teamsEn, string> = {
  "teams.nav": "Microsoft Teams",
  "teams.title": "Teams-Kanäle",
  "teams.sub":
    "Neuigkeiten vom Stand als Karten in Ihrem Teams-Kanal: Top-Leads, Hilferufe, Übergaben, Key-Account-Besuche und eine Tagesbilanz am Abend. Karten zeigen Firma, Bewertung und Vornamen und verlinken in leadfair; nie Kontaktdaten von Besuchern.",
  "teams.brokenBanner":
    "{n, plural, one {# Teams-Kanal ist pausiert. Bis er repariert ist, kommen dort keine Karten an; Grund und Lösung stehen unten.} other {# Teams-Kanäle sind pausiert. Bis sie repariert sind, kommen dort keine Karten an; Gründe und Lösungen stehen unten.}}",
  "teams.pausedNotice":
    "{n, plural, one {# Teams-Kanal ist pausiert: Bis er repariert ist, kommen keine Karten in Teams an.} other {# Teams-Kanäle sind pausiert: Bis sie repariert sind, kommen keine Karten in Teams an.}}",
  "teams.pausedNotice.open": "In den Teams-Einstellungen beheben",
  "teams.list": "Ihre Kanäle",
  "teams.empty": "Noch kein Teams-Kanal. Legen Sie unten einen an; die Anleitung zeigt die Schritte in Teams.",
  "teams.status.working": "An Microsoft übergeben",
  "teams.status.broken": "Pausiert",
  "teams.scopeOf": "{scope} · URL …{tail}",
  "teams.scope.workspace": "Ganzer Arbeitsbereich (alle Messen)",
  "teams.lastPost": "Vom Flow angenommen {at}",
  "teams.noPostYet": "Noch keine Karte",
  "teams.cardsFor": "Karten: {list}",
  "teams.digestAt": "Bilanz um {time}",
  "teams.queued": "{n, plural, one {# Karte wartet} other {# Karten warten}}",
  "teams.type.top_lead": "Top-Leads",
  "teams.type.help": "Hilferufe",
  "teams.type.handover": "Übergaben",
  "teams.type.key_account": "Key-Account-Besuche",
  "teams.type.digest": "Tagesbilanz am Abend",
  "teams.why.denied":
    "Der Flow lehnt die Karte ab: Er ist ausgeschaltet, oder die Person, die ihn angelegt hat, ist weg oder hat keinen Zugriff mehr.",
  "teams.why.gone": "Den Flow gibt es nicht mehr: Er wurde in Teams gelöscht.",
  "teams.why.failures": "Die letzten Karten sind mehrmals hintereinander fehlgeschlagen.",
  "teams.why.rate": "Teams bittet um eine Pause; die Karte kommt gleich.",
  "teams.why.refused":
    "Der Flow hat die Karte nicht angenommen. Prüfen Sie, ob der Flow die Vorlage „Bei Empfang einer Webhook-Anforderung in einem Kanal posten“ nutzt.",
  "teams.why.unreachable": "Der Flow war nicht erreichbar (keine Antwort oder ein Serverfehler bei Microsoft).",
  "teams.why.unknown": "Der Flow war nicht erreichbar.",
  "teams.fix.gone": "Lösung: Flow neu anlegen (siehe Anleitung), dann „URL ersetzen“ und die neue URL einfügen.",
  "teams.fix.denied":
    "Lösung: Flow in Teams (Workflows) öffnen und einschalten; dann „Testkarte senden“. Ist die Person, die ihn angelegt hat, gegangen, bitten Sie die Microsoft-365-Administration, dem Flow einen neuen Besitzer zu geben (Power Platform Admin Center), oder legen Sie ihn mit einem Dienstkonto neu an und nutzen „URL ersetzen“.",
  "teams.fix.failures":
    "Lösung: Flow in Teams (Workflows) öffnen und prüfen, ob er läuft; dann „Testkarte senden“. Kommt die Testkarte an, ist der Kanal wieder aktiv.",
  "teams.test": "Testkarte senden",
  "teams.test.ok":
    "Testkarte vom Flow von „{name}“ angenommen. Schauen Sie in den Teams-Kanal: Sie erscheint innerhalb einer Minute.",
  "teams.test.failed": "Die Testkarte an „{name}“ kam nicht an. {why}",
  "teams.edit": "Karten ändern",
  "teams.rotate": "URL ersetzen",
  "teams.delete": "Entfernen",
  "teams.saved": "Gespeichert.",
  "teams.deleted": "Kanal „{name}“ entfernt. Dorthin gehen keine Karten mehr.",
  "teams.deleteTitle": "„{name}“ entfernen?",
  "teams.deleteBody":
    "leadfair vergisst die Flow-URL und verwirft die wartenden Karten dieses Kanals. Der Flow in Teams bleibt; löschen Sie ihn dort, wenn ihn niemand mehr braucht.",
  "teams.deleteConfirm": "Kanal entfernen",
  "teams.cancel": "Abbrechen",
  "teams.add": "Teams-Kanal hinzufügen",
  "teams.name": "Name",
  "teams.nameHint": "Woran Sie ihn hier erkennen, z. B. „Vertrieb – Messe“.",
  "teams.scope": "Karten von",
  "teams.url": "Workflows-URL",
  "teams.urlHint":
    "Die URL, die der Workflows-Flow nach dem Anlegen zeigt. Sie ist geheim: leadfair speichert sie verschlüsselt und zeigt nur die letzten 6 Zeichen.",
  "teams.url.host_not_allowed":
    "Das ist keine Teams-Workflows-URL. Kopieren Sie die URL, die der Flow „Bei Empfang einer Webhook-Anforderung in einem Kanal posten“ zeigt.",
  "teams.url.office_connector":
    "Das ist eine alte Office-365-Connector-URL; Microsoft hat diese abgeschaltet. Legen Sie stattdessen einen Workflows-Flow an (siehe Anleitung).",
  "teams.url.not_a_workflow":
    "Die URL ist unvollständig. Kopieren Sie die ganze URL aus dem Flow, auch den Teil nach „?“.",
  "teams.url.not_https": "Die URL muss mit https:// beginnen.",
  "teams.url.port_not_allowed": "Die URL darf keinen anderen Port nennen. Kopieren Sie sie unverändert aus dem Flow.",
  "teams.url.not_public": "Diese Adresse ist nicht im Internet erreichbar.",
  "teams.url.not_a_url": "Das ist keine URL. Kopieren Sie sie unverändert aus dem Flow.",
  "teams.url.too_long": "Die URL ist zu lang. Kopieren Sie sie unverändert aus dem Flow.",
  "teams.cardTypes": "Welche Karten",
  "teams.language": "Sprache der Karten",
  "teams.digestTime": "Tagesbilanz um",
  "teams.digestTimeHint": "In der Zeitzone der Messe, an jedem Messetag.",
  "teams.mentions": "Account-Verantwortliche auf Key-Account-Karten @erwähnen",
  "teams.saveAndTest": "Speichern und Testkarte senden",
  "teams.save": "Speichern",
  "teams.newUrl": "Neue Workflows-URL",
  "teams.rotateHint": "Ersetzt die URL mit dem Ende …{tail}; danach wird eine Testkarte gesendet.",
  "teams.rotateSave": "Ersetzen und Testkarte senden",
  "teams.guide": "So richten Sie es in Teams ein (etwa 5 Minuten)",
  "teams.guide.account":
    "Legen Sie den Flow mit einem Team- oder Dienstkonto an (z. B. vertrieb-messe@…), nicht mit Ihrem persönlichen Konto. Der Flow gehört dem Konto, das ihn anlegt: Verlässt diese Person das Unternehmen oder verliert den Zugriff, stoppt der Flow und es kommen keine Karten mehr an.",
  "teams.guide.step1": "In Teams den Kanal öffnen, „…“ (Weitere Optionen) → „Workflows“ wählen.",
  "teams.guide.step2": "Die Vorlage „Bei Empfang einer Webhook-Anforderung in einem Kanal posten“ wählen.",
  "teams.guide.step3": "Team und Kanal prüfen, dann „Workflow hinzufügen“.",
  "teams.guide.step4": "Die URL kopieren, die Teams am Ende zeigt („Kopieren“).",
  "teams.guide.step5":
    "Unten unter „Workflows-URL“ einfügen, Karten wählen und „Speichern und Testkarte senden“. Die Testkarte erscheint im Kanal.",
  "teams.guide.note":
    "Karten erscheinen als Beitrag von „Workflows“ im Namen des Flow-Kontos. leadfair pausiert einen Kanal, wenn der Flow nicht mehr antwortet, und schreibt den Inhabern und Admins des Arbeitsbereichs einmal am Tag eine E-Mail, bis er wieder funktioniert.",
  "teams.addr.col": "Teams",
  "teams.addr.button": "Teams-Adresse",
  "teams.addr.none": "keine Teams-Adresse",
  "teams.addr.label": "Ihre Teams-Adresse",
  "teams.addr.labelOf": "Teams-Adresse von {name}",
  "teams.addr.modeDefault": "Anmelde-E-Mail ({email})",
  "teams.addr.modeCustom": "Andere Adresse",
  "teams.addr.modeOff": "Keine Teams-Adresse",
  "teams.addr.input": "Teams-Adresse",
  "teams.addr.hint": "Die E-Mail-Adresse oder der Benutzername in Teams, z. B. jonas.weber@kessler.example.",
  "teams.addr.save": "Teams-Adresse speichern",
  "teams.addr.saved": "Teams-Adresse gespeichert.",
  "teams.addr.savedOf": "Teams-Adresse von {name} gespeichert.",
  "teams.addr.own": "Teams",
  "teams.addr.ownSub":
    "Kolleginnen und Kollegen erreichen Sie mit „Teams-Chat“ und „Teams-Anruf“ auf dem Telefon, und Key-Account-Karten @erwähnen Sie mit dieser Adresse.",
  "teams.status.confirmed": "Sichtbar bestätigt",
  "teams.status.workingHint": "Der Flow hat die Karten angenommen. Ob sie im Kanal erscheinen, sehen nur Sie in Teams.",
  "teams.why.cooldown": "Warten Sie ein paar Sekunden bis zur nächsten Testkarte.",
  "teams.verify.ask": "Sehen Sie die Testkarte im Teams-Kanal?",
  "teams.verify.yes": "Ich sehe sie in Teams",
  "teams.verify.no": "Sie ist nicht da",
  "teams.verify.mention": "Mein Name ist in der Karte als @Erwähnung hervorgehoben",
  "teams.verify.done": "Bestätigt: Karten von „{name}“ sind in Teams sichtbar.",
  "teams.verify.trouble":
    "Nicht da? Prüfen Sie: Private Kanäle werden nicht unterstützt (Standardkanal nutzen); Teams → Workflows → der Flow → Ausführungsverlauf öffnen; das Konto des Flows muss noch Mitglied des Teams sein. Dann erneut eine Testkarte senden.",
  "teams.owner": "Flow-Besitzer: {owner}",
  "teams.owner.unknown": "Flow-Besitzer unbekannt",
  "teams.owner.label": "Flow-Besitzer (Konto, das den Flow angelegt hat)",
  "teams.owner.hint":
    "Z. B. vertrieb-messe@… oder der Name der Person. leadfair zeigt ihn hier und in der Warn-E-Mail und warnt Sie, wenn diese Person den Arbeitsbereich verlässt.",
  "teams.owner.left":
    "{owner} ist nicht mehr Mitglied dieses Arbeitsbereichs. Hat die Person das Unternehmen verlassen, stoppt der Flow: in Power Automate einen Mitbesitzer hinzufügen oder den Flow mit einem Dienstkonto neu anlegen.",
  "teams.owner.personal":
    "Dieser Flow gehört dem Konto einer Person. Geht diese Person, kommen keine Karten mehr: einen Mitbesitzer hinzufügen (Power Automate → Meine Flows → der Flow → Besitzer) oder auf ein Dienstkonto umziehen.",
  "teams.dropped":
    "{n, plural, one {# Karte wurde verworfen, während der Kanal nicht posten konnte (älter als 6 Stunden).} other {# Karten wurden verworfen, während der Kanal nicht posten konnte (älter als 6 Stunden).}}",
  "teams.hideCapturedBy": "Verbergen, wer erfasst hat (Karten ohne Vornamen der Kollegin / des Kollegen)",
  "teams.hideCapturedByHint":
    "Ohne diese Option nennen Top-Lead- und Key-Account-Karten die Person, sodass der Kanalverlauf zeigt, wer welchen Top-Lead erfasst hat. Die Tagesbilanz zeigt Zahlen pro Person nur, wenn der Betriebsrats-Schalter an ist.",
  "teams.addAnother": "Weiteren Kanal hinzufügen",
  "teams.guide.step0":
    "Bei Teams (oder make.powerautomate.com) mit dem Team- oder Dienstkonto anmelden. Es braucht eine Teams-Lizenz und muss Mitglied dieses Teams sein. Der Flow gehört dem angemeldeten Konto.",
  "teams.guide.step6":
    "Oder mit dem eigenen Konto bleiben und sofort einen Mitbesitzer hinzufügen: Power Automate → Meine Flows → der Flow → Bearbeiten → Besitzer → die IT-Gruppe oder das Dienstkonto hinzufügen. Den Besitzer unten eintragen.",
  "teams.guide.private":
    "Private und geteilte Kanäle werden von diesem Flow nicht unterstützt: einen Standardkanal nutzen.",
  "teams.addr.notChecked": "Anmelde-E-Mail, nicht geprüft",
  "teams.addr.invalid": "Geben Sie die Adresse ein, die in Teams verwendet wird, z. B. jonas.weber@kessler.example.",
  "teams.addr.needsAdmin":
    "Diese Adresse liegt außerhalb der Anmelde-Domains Ihres Arbeitsbereichs. Inhaber oder Admins können sie auf der Team-Seite für Sie eintragen.",
  "teams.addr.taken": "Diese Teams-Adresse nutzt bereits jemand anderes im Team.",
  "teams.addr.close": "Schließen",
  "teams.dom.title": "Teams-Domain anders als die Anmelde-Domain?",
  "teams.dom.sub":
    "Mitglieder mit „Anmelde-E-Mail“ erhalten denselben Namen in der Teams-Domain (z. B. weber-antriebe.de → weberantriebe.onmicrosoft.com). Von Hand gesetzte Adressen bleiben.",
  "teams.dom.from": "Anmelde-Domain",
  "teams.dom.to": "Teams-Domain",
  "teams.dom.apply": "Domain für alle Standardadressen ersetzen",
  "teams.dom.done": "{n, plural, one {# Teams-Adresse geändert.} other {# Teams-Adressen geändert.}}",
};
