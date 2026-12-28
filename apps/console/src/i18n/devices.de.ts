// Namensraum "devices". Gleiche Schlüssel wie devices.en.ts.
import type { devicesEn } from "./devices.en.ts";

export const devicesDe: Record<keyof typeof devicesEn, string> = {
  "dev.title": "Geräte",
  "dev.sub":
    'Jedes Telefon, das sich angemeldet hat. Eins verloren? Löschen: Bei der nächsten Verbindung leert es sich und zeigt "Von Ihrem Admin abgemeldet".',
  "dev.colDevice": "Gerät",
  "dev.colPerson": "Person",
  "dev.colLastSeen": "Zuletzt gesehen",
  "dev.colVersion": "App-Version",
  "dev.colUnsent": "Ungesendet",
  "dev.unknown": "unbekannt",
  "dev.removed": "aus dem Team entfernt",
  "dev.wipe": "Löschen",
  "dev.wipeTitle": "Dieses Telefon löschen?",
  "dev.wipeBody":
    "{n, plural, =0 {Das Telefon hat keine ungesendeten Leads gemeldet.} one {Das Telefon hat # ungesendeten Lead. Er geht beim Löschen verloren.} other {Das Telefon hat # ungesendete Leads. Sie gehen beim Löschen verloren.}} Bei der nächsten Verbindung löscht das Telefon alle Lead-Daten und meldet sich ab.",
  "dev.wipeUnknown":
    "Das Telefon hat seine ungesendeten Leads nie gemeldet. Bei der nächsten Verbindung löscht es alle Lead-Daten und meldet sich ab.",
  "dev.wipeConfirm": "Telefon löschen",
  "dev.wipeRequested": "Löschen angefordert",
  "dev.wiped": "Gelöscht",
  "dev.wipeDone": "Das Telefon leert sich bei der nächsten Verbindung.",
  "dev.cancel": "Abbrechen",
  "dev.none": "Noch hat sich kein Telefon angemeldet.",
};
