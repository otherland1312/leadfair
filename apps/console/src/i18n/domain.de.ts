// Namensraum "domain". Gleiche Schlüssel wie domain.en.ts.
import type { domainEn } from "./domain.en.ts";

export const domainDe: Record<keyof typeof domainEn, string> = {
  "domain.title": "Absenderdomain",
  "domain.sub":
    "Bestätigungs- und Follow-up-E-Mails gehen von Ihrer eigenen Domain aus. Tragen Sie diese DNS-Einträge ein und klicken Sie auf Prüfen.",
  "domain.domain": "Ihre Domain",
  "domain.local": "Absendername vor dem @",
  "domain.add": "Domain einrichten",
  "domain.replace": "Andere Domain verwenden",
  "domain.from": "E-Mails gehen von {address} aus",
  "domain.status.pending": "Noch nicht geprüft: E-Mails sind gesperrt, bis alle Einträge gefunden werden.",
  "domain.status.active": "Geprüft: E-Mails gehen von dieser Domain aus.",
  "domain.status.failed": "Ein Eintrag wird nicht mehr gefunden: E-Mails sind gesperrt. Prüfen Sie die Einträge unten.",
  "domain.verify": "Domain prüfen",
  "domain.checked": "Zuletzt geprüft {t}",
  "domain.type": "Typ",
  "domain.name": "Name (Host)",
  "domain.value": "Wert",
  "domain.copy": "Kopieren",
  "domain.copyName": "Name von {record} kopieren",
  "domain.copyValue": "Wert von {record} kopieren",
  "domain.copied": "Kopiert.",
  "domain.r.dkim": "DKIM-Schlüssel",
  "domain.r.return_path_mx": "Rücklaufadresse (MX)",
  "domain.r.spf": "SPF",
  "domain.r.dmarc": "DMARC",
  "domain.ok": "Gefunden",
  "domain.missing": "Nicht gefunden unter {name}. Tragen Sie den Eintrag ein und warten Sie einige Minuten.",
  "domain.mismatch": "Gefunden unter {name}, aber mit anderem Wert. Kopieren Sie den Wert noch einmal.",
  "domain.none": "Noch keine Absenderdomain. Ohne sie kann keine Bestätigungs- oder Follow-up-E-Mail gesendet werden.",
  "domain.host": "Nur Host (wenn Ihr Anbieter die Domain ergänzt)",
  "domain.priority": "Priorität",
  "domain.optional": "Nur wenn Sie noch keinen DMARC-Eintrag haben; ein vorhandener reicht",
  "domain.kept": "Gefunden: Ihre bestehende Richtlinie {p} bleibt",
  "domain.long": "Langer Wert: Manche Anbieter brauchen ihn in Teilen zu je 255 Zeichen.",
  "domain.doubled_host":
    "Gefunden unter {name}.{domain}: Ihr Anbieter hat die Domain doppelt angehängt. Tragen Sie als Namen nur {host} ein.",
  "domain.truncated":
    "Gefunden unter {name}, aber abgeschnitten. Ihr Anbieter begrenzt die Länge: Tragen Sie den Wert in Teilen zu je 255 Zeichen ein.",
  "domain.missingList": "{n} von 4 Einträgen fehlen oder stimmen nicht: {list}",
  "domain.verifyDe": "Domain prüfen",
};
