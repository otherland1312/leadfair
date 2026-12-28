// Namensraum "exports". Gleiche Schlüssel wie exports.en.ts.
import type { exportsEn } from "./exports.en.ts";

export const exportsDe: Record<keyof typeof exportsEn, string> = {
  "ex.title": "Exporte",
  "ex.sub":
    "Jeder Tarif kann exportieren. Dateien sind Ihre Kopie: Nach einem Löschantrag löschen Sie exportierte Kopien selbst.",
  "ex.csv": "CSV herunterladen",
  "ex.xlsx": "Excel herunterladen",
  "ex.vcf": "vCards herunterladen",
  "ex.done": "Download gestartet.",
  "ex.fields":
    "Jede Datei enthält alle Leads der Auswahl mit Kontakt, Antworten, Score, Bewertung, Kontaktart, Thema, Zuständigem, Notizen, Einwilligung und CRM-Status.",
  "ex.copy":
    "Diese Datei ist Ihre Kopie: Löschanfragen erreichen sie nicht. Löschen Sie exportierte Dateien selbst, wenn ein Besucher darum bittet.",
  "ex.importTitle": "Veranstalter-Export",
  "ex.importSub":
    "Haben Sie die Badge-Liste vom Lead-Service des Veranstalters? Importieren Sie sie, um Namen von Badge-Scans zu ergänzen.",
  "ex.import": "Veranstalter-Export importieren",
};
