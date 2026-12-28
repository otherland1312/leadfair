// Namensraum "owners". Gleiche Schlüssel wie owners.en.ts.
import type { ownersEn } from "./owners.en.ts";

export const ownersDe: Record<keyof typeof ownersEn, string> = {
  "own.nav": "Ohne Zuständigen",
  "own.title": "Zuständige",
  "own.sub":
    "Regeln geben jedem Gespräch seinen Zuständigen, in dieser Reihenfolge: Schlüsselkunde, Postleitzahl, Land. Der Zuständige ist auch der CRM-Zuständige.",
  "own.queue": "Ohne Zuständigen",
  "own.queueCount": "{n, plural, one {# Gespräch passt zu keiner Regel} other {# Gespräche passen zu keiner Regel}}",
  "own.queueEmpty": "Jedes Gespräch hat einen Zuständigen.",
  "own.assignTo": "{name} zuweisen an",
  "own.assign": "Zuweisen",
  "own.assigned": "{name} liegt jetzt bei {owner}.",
  "own.pick": "Zuständigen wählen",
  "own.where": "{place}",
  "own.noPlace": "keine PLZ und kein Land",
  "own.rules": "Regeln für diese Messe",
  "own.rulesWs": "Regeln für alle Messen",
  "own.rulesEmpty":
    "Noch keine Regel: Jedes Gespräch bleibt bei der Person, die es erfasst hat, oder landet unter „Ohne Zuständigen“.",
  "own.inherited": "für alle Messen",
  "own.fallback": "Keine Regel passt → ohne Zuständigen",
  "own.fallback.capturer":
    "Keine Regel passt → zuständig ist, wer das Gespräch erfasst hat (wenn diese Person für das Event zuständig sein darf; sonst ohne Zuständigen)",
  "own.capturer": "Wer erfasst, ist zuständig, wenn keine Regel passt",
  "own.s.key_account": "Schlüsselkunde {what} → {owner}",
  "own.s.postcode": "PLZ {from}–{to} → {owner}",
  "own.s.postcodeIn": "{country} PLZ {from}–{to} → {owner}",
  "own.s.country": "Land {what} → {owner}",
  "own.add": "Regel hinzufügen",
  "own.kind": "Regel",
  "own.kind.key_account": "Schlüsselkunde (Firma oder Domain)",
  "own.kind.postcode": "PLZ-Bereich",
  "own.kind.country": "Land",
  "own.f.names": "Firmen oder Domains, durch Komma getrennt",
  "own.f.from": "Von PLZ",
  "own.f.to": "Bis PLZ",
  "own.f.country": "Land (optional)",
  "own.f.countries": "Länder, durch Komma getrennt (DE, AT, CH)",
  "own.f.owner": "Zuständig",
  "own.preview": "Lautet: {s}",
  "own.addRule": "Regel hinzufügen",
  "own.remove": "Regel entfernen: {s}",
  "own.up": "Nach oben: {s}",
  "own.save": "Regeln speichern",
  "own.saved":
    "{n, plural, one {Gespeichert. # Gespräch hat einen neuen Zuständigen.} other {Gespeichert. # Gespräche haben einen neuen Zuständigen.}}",
  "own.unsaved": "Änderungen noch nicht gespeichert.",
  "own.pickEvent": "Wählen Sie oben eine Messe, um ihre Regeln und Warteschlange zu sehen.",
  "own.more": "und {n} weitere",
  "own.assignSelected":
    "{n, plural, =0 {Ausgewählte zuweisen an} one {# ausgewähltes zuweisen an} other {# ausgewählte zuweisen an}}",
  "own.assignedN":
    "{n, plural, one {# Gespräch liegt jetzt bei {owner}.} other {# Gespräche liegen jetzt bei {owner}.}}",
  "own.select": "{name} auswählen",
  "own.showMore": "{n} weitere zeigen",
};
