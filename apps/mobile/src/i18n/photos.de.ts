// @relation(US-125, scope=file)
// Namensraum "photos" (Profilfotos). Gleiche Schlüssel wie photos.en.ts.
import type { photosEn } from "./photos.en.ts";

export const photosDe: Record<keyof typeof photosEn, string> = {
  "photo.section": "Profilfoto",
  "photo.sub":
    "Freiwillig. Kolleginnen und Kollegen in Ihrem Arbeitsbereich sehen es in der Teamleiste, in Auswahllisten und Benachrichtigungen. Ohne Foto erscheinen Ihre Initialen.",
  "photo.take": "Foto aufnehmen",
  "photo.pick": "Aus Galerie wählen",
  "photo.change": "Foto ändern",
  "photo.remove": "Foto entfernen",
  "photo.use": "Dieses Foto verwenden",
  "photo.cancel": "Abbrechen",
  "photo.preview": "Ihr neues Foto",
  "photo.saving": "Wird gespeichert…",
  "photo.saved": "Foto gespeichert",
  "photo.removed": "Foto entfernt",
  "photo.offline": "Braucht eine Verbindung. Ihre Kollegen sehen weiter das letzte Foto.",
  "photo.failed": "Das Foto konnte nicht gespeichert werden. Bitte erneut versuchen.",
  "photo.camera.denied":
    "Der Kamerazugriff ist aus. Erlauben Sie ihn in den Telefoneinstellungen oder wählen Sie ein Foto aus der Galerie.",
  "photo.setBy": "Von {name} mit Ihrem Einverständnis gesetzt. Sie können es ersetzen oder entfernen.",
  "photo.imported": "Von {name} aus Ihrem Firmenverzeichnis übernommen. Sie können es ersetzen oder entfernen.",
  "photo.visibility": "Nur Mitglieder Ihres Arbeitsbereichs sehen es.",
  "photo.a11y.current": "Ihr Profilfoto",
  "photo.a11y.none": "Kein Profilfoto, Ihre Initialen erscheinen",
};
