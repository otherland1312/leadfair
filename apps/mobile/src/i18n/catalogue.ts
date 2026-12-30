// @relation(REQ-NF-023, scope=file)
// Mobile UI catalogue, split into one namespace file per area.
// Each area adds keys only in its own namespace (`<area>.en.ts` + `<area>.de.ts`); this file
// only merges them. Messages use `{name}` placeholders and ICU plurals (`{n, plural, one {…} other {…}}`).
import { format, type Params } from "@leadfair/design-tokens/format";
import { commonEn } from "./common.en.ts";
import { commonDe } from "./common.de.ts";
import { componentsEn } from "./components.en.ts";
import { componentsDe } from "./components.de.ts";
import { sessionEn } from "./session.en.ts";
import { sessionDe } from "./session.de.ts";
import { scanEn } from "./scan.en.ts";
import { scanDe } from "./scan.de.ts";
import { leadEn } from "./lead.en.ts";
import { leadDe } from "./lead.de.ts";
import { consentEn } from "./consent.en.ts";
import { consentDe } from "./consent.de.ts";
import { visitorEn } from "./visitor.en.ts";
import { visitorDe } from "./visitor.de.ts";
import { listEn } from "./list.en.ts";
import { listDe } from "./list.de.ts";
import { settingsEn } from "./settings.en.ts";
import { settingsDe } from "./settings.de.ts";
import { conversationEn } from "./conversation.en.ts";
import { conversationDe } from "./conversation.de.ts";
import { teamEn } from "./team.en.ts";
import { teamDe } from "./team.de.ts";
import { handoverEn } from "./handover.en.ts";
import { handoverDe } from "./handover.de.ts";
import { photosEn } from "./photos.en.ts";
import { photosDe } from "./photos.de.ts";
import { pushEn } from "./push.en.ts";
import { pushDe } from "./push.de.ts";
import { keyaccEn } from "./keyacc.en.ts";
import { keyaccDe } from "./keyacc.de.ts";
import { teamsEn } from "./teams.en.ts";
import { teamsDe } from "./teams.de.ts";
import { draftsEn } from "./drafts.en.ts";
import { draftsDe } from "./drafts.de.ts";
import { reportEn } from "./report.en.ts";
import { reportDe } from "./report.de.ts";

export type Lang = "en" | "de";
export const LANGS: readonly Lang[] = ["en", "de"];

/** Namespace name -> [en, de]. The owner of each namespace is named in its file header. */
export const NAMESPACES = {
  common: [commonEn, commonDe],
  components: [componentsEn, componentsDe],
  session: [sessionEn, sessionDe],
  scan: [scanEn, scanDe],
  lead: [leadEn, leadDe],
  consent: [consentEn, consentDe],
  visitor: [visitorEn, visitorDe],
  list: [listEn, listDe],
  settings: [settingsEn, settingsDe],
  conversation: [conversationEn, conversationDe],
  team: [teamEn, teamDe],
  handover: [handoverEn, handoverDe],
  photos: [photosEn, photosDe],
  push: [pushEn, pushDe],
  keyacc: [keyaccEn, keyaccDe],
  teams: [teamsEn, teamsDe],
  drafts: [draftsEn, draftsDe],
  report: [reportEn, reportDe],
} as const;

const en = {
  ...commonEn,
  ...componentsEn,
  ...sessionEn,
  ...scanEn,
  ...leadEn,
  ...consentEn,
  ...visitorEn,
  ...listEn,
  ...settingsEn,
  ...conversationEn,
  ...teamEn,
  ...handoverEn,
  ...photosEn,
  ...pushEn,
  ...keyaccEn,
  ...teamsEn,
  ...draftsEn,
  ...reportEn,
};
export type MessageKey = keyof typeof en;

const de: Record<MessageKey, string> = {
  ...commonDe,
  ...componentsDe,
  ...sessionDe,
  ...scanDe,
  ...leadDe,
  ...consentDe,
  ...visitorDe,
  ...listDe,
  ...settingsDe,
  ...conversationDe,
  ...teamDe,
  ...handoverDe,
  ...photosDe,
  ...pushDe,
  ...keyaccDe,
  ...teamsDe,
  ...draftsDe,
  ...reportDe,
};

export const CATALOGUE: Record<Lang, Record<MessageKey, string>> = { en, de };

export function translate(lang: Lang, key: MessageKey, params: Params = {}): string {
  const s = CATALOGUE[lang][key] ?? CATALOGUE.en[key] ?? key;
  return format(lang, s, params);
}
