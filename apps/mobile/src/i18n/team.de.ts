// Namensraum "team". Gleiche Schlüssel wie team.en.ts.
import type { teamEn } from "./team.en.ts";

export const teamDe: Record<keyof typeof teamEn, string> = {
  "team.tab": "Team",
  "team.title": "Team",
  "team.subtitle.today": "Heute auf {event}",
  "team.search": "Name oder Firma suchen",
  "team.search.clear": "Suche löschen",
  "team.mine": "Eigene Gespräche",
  "team.count": "{n, plural, one {# Gespräch} other {# Gespräche}}",
  "team.notes": "{n, plural, one {# Notiz} other {# Notizen}}",
  "team.empty": "Heute noch keine Gespräche im Team",
  "team.empty.sub": "Gespräche des Messeteams erscheinen hier nach dem Sync.",
  "team.nohit": "Niemand gefunden für „{q}“",
  "team.nohit.sub": "Die Suche umfasst alle Tage dieser Messe.",
  "team.noevent": "Zuerst eine Messe wählen.",
  "team.strip": "Event-Team",
  "team.strip.show": "Gespräche von {name} heute zeigen",
  "team.strip.you": "Ich",
  "team.role.booth_staff": "Standpersonal",
  "team.role.expert": "Experte",
  "team.role.event_manager": "Event-Manager",
  "team.role.other": "Team",
  "team.member.none": "{name}: heute keine Gespräche",
  "team.member.count": "{n, plural, one {# heute} other {# heute}}",
};
