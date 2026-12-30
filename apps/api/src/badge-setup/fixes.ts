// @relation(US-114-AC1, scope=file)
// Every dry-run problem of a CRM mapping gets a fix in words (message keys
// "map.fix.*"), and a one-click fix where one exists (picklist value -> the closest allowed value).
// Input is the dry-run issue of @leadfair/connector-sdk; this module only words it.

import { crmDisplayName } from "../crm/connectors.ts";

export interface DryIssue {
  severity: "error" | "warning";
  object: string;
  field: string;
  source?: string;
  code: string;
  message: string;
}

export interface Fix {
  en: string;
  de: string;
  /** one click in the console: every bad value has a sure translation (same value up to case / accents) */
  oneClick?: { kind: "picklist_map"; object: string; field: string; from: string; to: string };
  /** the value-translation table: every bad value must get an allowed value before the mapping can go live */
  translate?: {
    object: string;
    field: string;
    bad: string[];
    allowed: string[];
    truncated: boolean;
    suggested: Record<string, string>;
    complete: boolean;
  };
}

const crmName = (kind: string) => crmDisplayName(kind);

/** "answers.timeline" -> "the answer to "timeline""; contact.firstName -> "First name" */
function sourceWords(
  source: string | undefined,
  questions: { id: string; label: string }[],
  lang: "en" | "de",
): string {
  if (!source) return lang === "de" ? "dieses Feld" : "this field";
  if (source.startsWith("answers.")) {
    const q = questions.find((x) => x.id === source.slice(8));
    return lang === "de"
      ? `die Antwort auf „${q?.label ?? source.slice(8)}“`
      : `the answer to "${q?.label ?? source.slice(8)}"`;
  }
  const f = source.replace(/^contact\./, "");
  const words: Record<string, [string, string]> = {
    firstName: ["First name", "Vorname"],
    lastName: ["Last name", "Nachname"],
    email: ["E-mail", "E-Mail"],
    company: ["Company", "Firma"],
    jobTitle: ["Job title", "Position"],
    phone: ["Phone", "Telefon"],
    rating: ["Rating", "Bewertung"],
    contactType: ["Contact type", "Kontaktart"],
    intention: ["Topic", "Gesprächsthema"],
    score: ["Score", "Score"],
  };
  const w = words[f];
  return w ? (lang === "de" ? w[1] : w[0]) : f;
}

const fold = (v: string) =>
  v
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
/** A sure match only: the same value up to case, accents and punctuation. No guessing across vocabularies
 *  ("< 3 months" is never "Cold"). */
export function closest(value: string, allowed: readonly string[]): string | null {
  const f = fold(value);
  return (f && allowed.find((a) => fold(a) === f)) || null;
}

/** Parse the picklist issue message of connector-sdk: field: value(s) "a", "b" not in picklist (x, y, ...) */
export function parsePicklist(message: string): { bad: string[]; allowed: string[]; truncated: boolean } | null {
  const m = /value\(s\) (.+) not in picklist \((.*)\)$/.exec(message);
  if (!m) return null;
  let bad: string[];
  try {
    bad = JSON.parse(`[${m[1]}]`) as string[];
  } catch {
    return null;
  }
  const rawAllowed = m[2]!;
  const truncated = rawAllowed.endsWith(", ...");
  const allowed = (truncated ? rawAllowed.slice(0, -5) : rawAllowed).split(", ").filter(Boolean);
  return { bad, allowed, truncated };
}

export function fixFor(issue: DryIssue, crmKind: string, questions: { id: string; label: string }[] = []): Fix {
  const crm = crmName(crmKind);
  const f = `${issue.object}.${issue.field}`;
  const srcEn = sourceWords(issue.source, questions, "en");
  const srcDe = sourceWords(issue.source, questions, "de");
  switch (issue.code) {
    case "type_mismatch":
      return {
        en: `${crm} expects another kind of value in ${f} than ${srcEn} gives. Map ${srcEn} to another ${crm} field, or map a question of the right kind to ${f}.`,
        de: `${crm} erwartet in ${f} eine andere Art von Wert, als ${srcDe} liefert. ${srcDe} einem anderen ${crm}-Feld zuordnen oder ${f} eine passende Frage zuordnen.`,
      };
    case "required_unmapped":
      return {
        en: `${crm} requires ${f} for every new record. Map a question or a fixed value to it, or make the field optional in ${crm}.`,
        de: `${crm} verlangt ${f} bei jedem neuen Datensatz. Eine Frage oder einen festen Wert zuordnen oder das Feld in ${crm} optional machen.`,
      };
    case "required_empty":
      return {
        en: `${f} is required in ${crm} but can stay empty here. Mark the question as required in the questionnaire, or give the field a fixed value.`,
        de: `${f} ist in ${crm} Pflicht, kann hier aber leer bleiben. Die Frage im Fragebogen als Pflicht markieren oder dem Feld einen festen Wert geben.`,
      };
    case "unknown_field":
      return {
        en: `${crm} has no field ${f} (renamed or deleted?). Pick an existing field for ${srcEn}.`,
        de: `${crm} hat kein Feld ${f} (umbenannt oder gelöscht?). Ein vorhandenes Feld für ${srcDe} wählen.`,
      };
    case "unknown_object":
      return {
        en: `${crm} does not show the object ${issue.object} to this connection. Give the connected user access to it, or choose another mapping template.`,
        de: `${crm} zeigt dieser Verbindung das Objekt ${issue.object} nicht. Dem verbundenen Benutzer Zugriff geben oder eine andere Vorlage wählen.`,
      };
    case "read_only":
      return {
        en: `${f} is read-only in ${crm}. Map ${srcEn} to a writable field.`,
        de: `${f} ist in ${crm} schreibgeschützt. ${srcDe} einem beschreibbaren Feld zuordnen.`,
      };
    case "duplicate_target":
      return {
        en: `${f} receives two values. Remove one of the two mappings.`,
        de: `${f} bekommt zwei Werte. Eine der beiden Zuordnungen entfernen.`,
      };
    case "length":
      return {
        en: `Some values are longer than ${f} allows in ${crm}. They are cut at the limit; shorten the choices if that matters.`,
        de: `Einige Werte sind länger, als ${f} in ${crm} erlaubt. Sie werden am Limit abgeschnitten; die Auswahlwerte kürzen, falls das stört.`,
      };
    case "picklist_value": {
      const pk = parsePicklist(issue.message);
      if (pk?.bad.length) {
        const list = pk.allowed.join(", ") + (pk.truncated ? ", …" : "");
        const suggested = Object.fromEntries(
          pk.bad.map((b) => [b, closest(b, pk.allowed)]).filter(([, t]) => t),
        ) as Record<string, string>;
        const complete = !pk.truncated && pk.bad.every((b) => suggested[b]);
        const translate = {
          object: issue.object,
          field: issue.field,
          bad: pk.bad,
          allowed: pk.allowed,
          truncated: pk.truncated,
          suggested,
          complete,
        };
        const badList = pk.bad.map((b) => `"${b}"`).join(", ");
        if (complete && pk.bad.length === 1) {
          const bad = pk.bad[0]!;
          return {
            en: `${crm} expects one of: ${list}. Use "${suggested[bad]}" for "${bad}"?`,
            de: `${crm} erwartet: ${list}. „${suggested[bad]}“ für „${bad}“ verwenden?`,
            oneClick: {
              kind: "picklist_map",
              object: issue.object,
              field: issue.field,
              from: bad,
              to: suggested[bad]!,
            },
            translate,
          };
        }
        return {
          en: `${crm} expects one of: ${list}. Choose a ${crm} value for each of ${badList}, or add them to the ${crm} picklist. Until every value has one, the mapping stays blocked.`,
          de: `${crm} erwartet: ${list}. Für jeden der Werte ${badList.replace(/"/g, "„")} einen ${crm}-Wert wählen oder sie in ${crm} ergänzen. Bis jeder Wert einen hat, bleibt die Zuordnung gesperrt.`,
          translate,
        };
      }
      return {
        en: `A choice is not allowed by ${crm} for ${f}. Rename the choice or add it to the ${crm} picklist.`,
        de: `Eine Auswahl ist für ${f} in ${crm} nicht erlaubt. Die Auswahl umbenennen oder in ${crm} ergänzen.`,
      };
    }
    case "values_untranslated":
      return {
        en: `Some answers to ${srcEn} have no ${crm} value and would arrive empty: ${issue.message}. Give each one a value.`,
        de: `Einige Antworten auf ${srcDe} haben keinen ${crm}-Wert und kämen leer an: ${issue.message}. Jeder einen Wert geben.`,
      };
    default:
      return { en: `Check ${f} in the mapping.`, de: `${f} in der Zuordnung prüfen.` };
  }
}
