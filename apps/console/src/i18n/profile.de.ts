// @relation(US-125, scope=file)
// Namensraum "profile" (Profilfotos). Gleiche Schlüssel wie profile.en.ts.
import type { profileEn } from "./profile.en.ts";

export const profileDe: Record<keyof typeof profileEn, string> = {
  "photo.nav": "Ihr Profil",
  "photo.title": "Ihr Profil",
  "photo.card": "Profilfoto",
  "photo.sub":
    "Freiwillig. Ihre Kolleginnen und Kollegen in diesem Arbeitsbereich sehen es in der Teamleiste, in Auswahllisten und Benachrichtigungen und erkennen Sie so am vollen Stand. Ohne Foto erscheinen Ihre Initialen.",
  "photo.none": "Kein Foto: Ihre Initialen erscheinen.",
  "photo.pick": "Foto auswählen",
  "photo.change": "Foto ändern",
  "photo.pickHint":
    "JPEG oder PNG. Wir schneiden es quadratisch zu und speichern es klein (256 px), ohne Standort- oder Kameradaten.",
  "photo.preview": "Vorschau",
  "photo.save": "Foto speichern",
  "photo.cancel": "Abbrechen",
  "photo.remove": "Foto entfernen",
  "photo.saved": "Foto gespeichert. Telefone zeigen es nach der nächsten Aktualisierung.",
  "photo.removed": "Foto entfernt: Ihre Initialen erscheinen wieder.",
  "photo.setBy": "Von {name} mit Ihrem Einverständnis gesetzt. Sie können es ersetzen oder entfernen.",
  "photo.importedFrom": "Von {name} aus {source} übernommen. Sie können es ersetzen oder entfernen.",
  "photo.unreadable": "Diese Datei lässt sich nicht als Bild lesen.",
  "photo.visibility": "Nur Mitglieder dieses Arbeitsbereichs sehen Ihr Foto.",
  "photo.admin.button": "Foto",
  "photo.admin.title": "Foto von {name}",
  "photo.admin.consent": "{name} ist einverstanden, dass dieses Foto in diesem Arbeitsbereich verwendet wird",
  "photo.admin.consentHint":
    "Ein Mitarbeiterfoto ist ein personenbezogenes Datum (KUG §22): Setzen oder übernehmen Sie es nur mit Einverständnis der Person. Sie kann es ersetzen oder entfernen.",
  "photo.admin.save": "Foto für {name} speichern",
  "photo.admin.import": "Foto aus {source} übernehmen",
  "photo.admin.importHint": "Nur für Mitglieder ohne Foto.",
  "photo.admin.remove": "Foto von {name} entfernen",
  "photo.admin.saved": "Foto für {name} gespeichert.",
  "photo.admin.imported": "Foto für {name} übernommen.",
  "photo.admin.removed": "Foto von {name} entfernt.",
  "photo.admin.close": "Schließen",
  "photo.admin.ownOnly": "Nur ein Inhaber ändert das Foto eines Inhabers.",
};
