// Namensraum "list". Gleiche Schlüssel wie list.en.ts.
import type { listEn } from "./list.en.ts";

export const listDe: Record<keyof typeof listEn, string> = {
  "list.title": "leadfair",
  "list.today": "heute",
  "list.onphone": "auf dem Telefon",
  "list.incrm": "im CRM",
  "list.needs": "Offen",
  "list.empty": "Noch keine Leads",
  "list.empty.sub": "Scannen Sie die erste Visitenkarte oder den ersten Badge. Das dauert etwa 5 Sekunden.",
  "list.empty.cta": "Ersten Lead scannen",
  "banner.offline":
    "Offline. {n, plural, one {# Lead ist} other {# Leads sind}} sicher auf diesem Telefon. Sync startet automatisch.",
  "banner.syncing": "Wird gesendet: {i} von {n} …",
  "banner.online":
    "{n, plural, one {Wieder online. Der Lead ist gesendet.} other {Wieder online. Alle # Leads gesendet.}}",
  "banner.needs": "{n, plural, one {# Lead ist offen.} other {# Leads sind offen.}}",
  "banner.view": "Ansehen",
  "list.verdict.empty": "Heute noch keine Leads.",
  "list.verdict.onphone": "{n} noch auf diesem Telefon: App im WLAN öffnen.",
  "list.verdict.sending": "{n, plural, one {# Lead wird gesendet.} other {# Leads werden gesendet.}}",
  "list.verdict.paused": "CRM pausiert. Ihre Leads sind sicher; wir senden automatisch.",
  "list.verdict.paused.stale": "CRM seit über einer Stunde pausiert. Ihre Leads sind sicher; wir senden automatisch.",
  "list.verdict.needs": "{n, plural, one {# Lead braucht Antworten.} other {# Leads brauchen Antworten.}}",
  "list.verdict.needs.stale":
    "{n, plural, one {# Lead wartet seit über einer Stunde auf Antworten.} other {# Leads warten seit über einer Stunde auf Antworten.}}",
  "list.verdict.waitcrm":
    "{total, plural, one {Der Lead ist gesendet. Das CRM bestätigt gleich.} other {Alle # Leads sind gesendet. Das CRM bestätigt gleich.}}",
  "list.verdict.waitcrm.stale":
    "{n, plural, one {# Lead wartet seit über einer Stunde auf das CRM. Er ist sicher auf dem Server.} other {# Leads warten seit über einer Stunde auf das CRM. Sie sind sicher auf dem Server.}}",
  "list.verdict.csvonly":
    "{n, plural, one {# Gespräch hat kein Konto im CRM. Es ist im CSV-Export.} other {# Gespräche haben kein Konto im CRM. Sie sind im CSV-Export.}}",
  "list.verdict.allcrm": "{n, plural, one {Der Lead ist im CRM.} other {Alle # Leads sind im CRM.}}",
  "list.verdict.details": "Details",
  "list.verdict.open": "Zeigen",
  "list.details.sent": "gesendet, CRM folgt",
  "list.details.paused": "CRM pausiert",
  "list.details.needs": "brauchen Antworten",
  "list.group.needs": "Offen ({n})",
  "list.group.rest": "Alle Leads",
  "list.typein": "Eintippen",
  "list.noscan": "Ohne Scan",
  "list.unfinished": "{n, plural, one {# unfertig} other {# unfertig}}",
  "list.unfinished.title": "Unfertig",
  "list.unfinished.empty": "Nichts unfertig.",
  "list.unfinished.needs": "{n, plural, one {# Antwort fehlt} other {# Antworten fehlen}}",
  "list.unfinished.contact": "Name oder Firma ergänzen",
  "list.unfinished.consent": "Einwilligung und abschließen",
  "list.unfinished.done": "Notiz und fertig",
  "list.unfinished.norating": "ohne Bewertung",
  "list.row.more": "Weitere Aktionen: {name}",
  "list.row.open": "Lead öffnen",
  "list.row.delete": "Löschen",
  "list.row.checking": "Karte · wird geprüft",
  "list.row.new": "Neuer Lead",
  "list.row.badge": "Badge {n}",
  "list.row.rating": "Bewertung {r}",
  "list.row.rating.change": "Bewertung {r}, {caption}. Ändern",
  "list.row.rating.changePlain": "Bewertung {r}. Ändern",
  "list.row.rate": "Gespräch bewerten",
  "list.deleted": "Lead gelöscht.",
  "list.reminder": "{n, plural, one {# Gespräch braucht noch Antworten.} other {# Gespräche brauchen noch Antworten.}}",
  "list.reminder.open": "Öffnen",
  "list.verdict.onphone.yesterday": "{n} von gestern noch auf diesem Telefon: App im WLAN öffnen.",
  "list.verdict.uploadstuck":
    "{n, plural, one {# Lead wartet auf den Upload. Wir versuchen es weiter.} other {# Leads warten auf den Upload. Wir versuchen es weiter.}}",
  "list.verdict.signin":
    "{n, plural, one {# Lead noch nicht gesendet: bitte neu anmelden, um ihn zu senden.} other {# Leads noch nicht gesendet: bitte neu anmelden, um sie zu senden.}}",
  "list.verdict.waiting":
    "{n, plural, one {# Lead wartet auf Verbindung. Er wird automatisch gesendet.} other {# Leads warten auf Verbindung. Sie werden automatisch gesendet.}}",
  "list.verdict.refused":
    "{n, plural, one {# Lead wurde vom Server abgelehnt: bitte öffnen.} other {# Leads wurden vom Server abgelehnt: bitte öffnen.}}",
  "list.verdict.unfinished":
    "{n, plural, one {# Lead ist nicht abgeschlossen: öffnen und abschließen.} other {# Leads sind nicht abgeschlossen: öffnen und abschließen.}}",
  "list.verdict.crmerror":
    "{n, plural, one {# Lead hat ein CRM-Problem. Der Admin sieht es in der Konsole.} other {# Leads haben ein CRM-Problem. Der Admin sieht sie in der Konsole.}}",
  "list.details.unfinished": "nicht abgeschlossen",
  "list.details.refused": "abgelehnt",
  "list.details.crmerror": "CRM-Problem",
  "list.details.yesterday": "von früheren Tagen auf diesem Telefon",
  "list.row.noscan": "Ohne Scan",
};
