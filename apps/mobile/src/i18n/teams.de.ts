// @relation(US-261, scope=file)
// Namensraum "teams" (Teams-Kanalkarten und Teams-Adressen). Gleiche Schlüssel wie teams.en.ts.
import type { teamsEn } from "./teams.en.ts";

export const teamsDe: Record<keyof typeof teamsEn, string> = {
  "teams.call": "Teams-Anruf",
  "teams.chat": "Teams-Chat",
  "teams.chatHead": "Teams-Chat mit {name} · {time} · ca. {min} Min.",
  "teams.chatTitle": "Notiz zum Chat mit {name}?",
  "teams.browser": "Teams-App nicht installiert: öffnet im Browser.",
  "teams.noneHint":
    "{name} kann Telefonnummer und Teams-Adresse in den Einstellungen eintragen; Admins können die Teams-Adresse in der Konsole (Team) setzen.",
  "teams.own.title": "Meine Teams-Adresse",
  "teams.own.sub":
    "Kolleginnen und Kollegen erreichen Sie mit „Teams-Chat“ und „Teams-Anruf“, und Key-Account-Karten @erwähnen Sie damit.",
  "teams.own.default": "Anmelde-E-Mail ({email})",
  "teams.own.custom": "Andere Adresse",
  "teams.own.off": "Keine Teams-Adresse",
  "teams.own.input": "Teams-Adresse",
  "teams.own.save": "Teams-Adresse speichern",
  "teams.own.saved": "Teams-Adresse gespeichert.",
  "teams.own.invalid": "Geben Sie die Adresse ein, die in Teams verwendet wird, z. B. lisa.schmidt@kessler.de.",
  "teams.own.needsAdmin":
    "Diese Adresse liegt außerhalb der Anmelde-Domains Ihres Unternehmens. Admins können sie in der Konsole (Team) für Sie setzen.",
  "teams.own.taken": "Diese Teams-Adresse nutzt bereits jemand anderes im Team.",
  "teams.own.failed": "Nicht gespeichert. Bitte erneut versuchen, wenn Sie online sind.",
};
