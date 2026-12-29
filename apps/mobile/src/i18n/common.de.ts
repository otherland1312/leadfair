// Namensraum "common". Gleiche Schlüssel wie common.en.ts.
import type { commonEn } from "./common.en.ts";

export const commonDe: Record<keyof typeof commonEn, string> = {
  "app.name": "leadfair",
  "tabs.leads": "Leads",
  "tabs.scan": "Scannen",
  "tabs.settings": "Einstellungen",
  "badlink.title": "Dieser Link ist ungültig",
  "badlink.body":
    "Er ist vielleicht unvollständig oder alt. Bitten Sie um einen neuen Link oder arbeiten Sie in der App weiter.",
  "badlink.back": "Zurück zur App",
};
