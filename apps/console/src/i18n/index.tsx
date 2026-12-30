// @relation(REQ-NF-023, scope=file)
// i18n: EN + DE catalogues (namespace files in this folder, merged in catalogue.ts),
// {placeholder} + ICU plural formatting, Intl dates/money, <html lang>.
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { translate, type Key, type Lang } from "./catalogue.ts";

export { CATALOGUES, NAMESPACES, translate, type Key, type Lang } from "./catalogue.ts";

interface I18n {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: (key: Key, vars?: Record<string, string | number>) => string;
  date: (iso: string | null | undefined) => string;
  dateTime: (iso: string | null | undefined) => string;
  money: (cents: number, currency: string) => string;
}

const LS = "lc.console.lang";
const initial = (): Lang => {
  try {
    const v = localStorage.getItem(LS);
    if (v === "en" || v === "de") return v;
  } catch {
    /* ignore */
  }
  const q = new URLSearchParams(location.search).get("lang");
  if (q === "de" || q === "en") return q;
  return navigator.language?.toLowerCase().startsWith("de") ? "de" : "en";
};

const Ctx = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initial);
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  const setLang = (l: Lang) => {
    setLangState(l);
    try {
      localStorage.setItem(LS, l);
    } catch {
      /* ignore */
    }
  };
  const locale = lang === "de" ? "de-DE" : "en-GB";
  const value: I18n = {
    lang,
    setLang,
    t: (k, v) => translate(lang, k, v),
    date: (iso) => (iso ? new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(iso)) : "–"),
    dateTime: (iso) =>
      iso ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)) : "–",
    money: (cents, currency) =>
      new Intl.NumberFormat(locale, { style: "currency", currency: currency.toUpperCase() }).format(cents / 100),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const v = useContext(Ctx);
  if (!v) throw new Error("I18nProvider missing");
  return v;
}
