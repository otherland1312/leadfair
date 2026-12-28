// Namensraum "webhooks". Gleiche Schlüssel wie webhooks.en.ts.
import type { webhooksEn } from "./webhooks.en.ts";

export const webhooksDe: Record<keyof typeof webhooksEn, string> = {
  "hook.nav": "Webhooks",
  "hook.title": "Webhooks",
  "hook.sub":
    "Abonnements Ihrer Integrationen und jede Zustellung. „Erneut senden“ schickt ein Ereignis noch einmal mit derselben ID; Empfänger, die doppelte erkennen, ignorieren es, außer sie haben das erste verloren.",
  "hook.empty": "Noch kein Webhook. Integrationen abonnieren über die API (POST /v1/webhooks).",
  "hook.subs": "Abonnements",
  "hook.events": "Ereignisse: {list}",
  "hook.status.active": "aktiv",
  "hook.status.unverified": "nicht bestätigt",
  "hook.status.disabled": "ausgeschaltet",
  "hook.deliveries": "Zustellungen",
  "hook.deliveriesOf": "Zustellungen an {url}",
  "hook.noDeliveries": "Noch keine Zustellung.",
  "hook.col.event": "Ereignis",
  "hook.col.status": "Status",
  "hook.col.attempts": "Versuche",
  "hook.col.at": "Erstellt",
  "hook.d.succeeded": "zugestellt",
  "hook.d.dead": "aufgegeben",
  "hook.d.pending": "wartet",
  "hook.d.delivering": "wird gesendet",
  "hook.d.retrying": "neuer Versuch",
  "hook.replay": "Erneut senden",
  "hook.replayOf": "{type} vom {at} erneut senden",
  "hook.replayed": "Erneutes Senden eingeplant. Es geht in Sekunden raus.",
  "hook.replayCopy": "erneut",
  "hook.lastError": "Letzte Antwort: {e}",
  "hook.select": "Zustellungen an {url} zeigen",
};
