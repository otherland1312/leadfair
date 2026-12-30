// @relation(REQ-NF-023, scope=file)
// UI language: EN/DE catalogue (namespace files in this folder, merged in catalogue.ts),
// language picked from the OS locales. Import as `../src/i18n` (resolves to this file).
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { getLocales } from "expo-localization";
import { pickLang } from "@leadfair/capture-core";
import { translate, type Lang, type MessageKey } from "./catalogue";

export { CATALOGUE, LANGS, NAMESPACES, translate, type Lang, type MessageKey } from "./catalogue";

interface I18n {
  lang: Lang;
  setLang(l: Lang): void;
  t(key: MessageKey, params?: Record<string, string | number>): string;
}

const Ctx = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLang] = useState<Lang>(() => pickLang(getLocales().map((l) => l.languageTag)));
  const value = useMemo<I18n>(() => ({ lang, setLang, t: (k, p) => translate(lang, k, p) }), [lang]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const v = useContext(Ctx);
  if (!v) throw new Error("I18nProvider missing");
  return v;
}
