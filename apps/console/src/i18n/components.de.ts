// Namensraum "components". Gleiche Schlüssel wie components.en.ts.
import type { componentsEn } from "./components.en.ts";

export const componentsDe: Record<keyof typeof componentsEn, string> = {
  "ds.navCount": "{n, plural, one {# offen} other {# offen}}",
  "ds.details": "Details",
  "ds.note.placeholder": "Notiz hinzufügen …",
  "ds.note.send": "Notiz senden",
  "ds.note.edited": "bearbeitet",
  "ds.note.pending": "Noch nicht gesendet",
  "ds.note.edit": "Bearbeiten",
  "ds.note.delete": "Löschen",
  "ds.note.empty": "Noch keine Notizen.",
  "ds.note.by": "{name} · {time}",
  "ds.copy": "Kopieren",
  "ds.copied": "Kopiert.",
};
