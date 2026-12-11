import { createContext, useContext, useEffect, type ReactNode } from "react";
import { en } from "@myai/shared/i18n/en";
import { zhCN, type Dictionary } from "@myai/shared/i18n/zh-CN";

export type UiLanguage = "zh-CN" | "en";

const dictionaries: Record<UiLanguage, Dictionary> = {
  "zh-CN": zhCN,
  en,
};

interface I18nContextValue {
  lang: UiLanguage;
  t: Dictionary;
}

const I18nContext = createContext<I18nContextValue>({
  lang: "zh-CN",
  t: zhCN,
});

export function getDictionary(lang: UiLanguage): Dictionary {
  return dictionaries[lang] ?? zhCN;
}

export function I18nProvider({ lang, children }: { lang: UiLanguage; children: ReactNode }) {
  const t = getDictionary(lang);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = t.appName;
  }, [lang, t.appName]);

  return <I18nContext.Provider value={{ lang, t }}>{children}</I18nContext.Provider>;
}

export function useT(): Dictionary {
  return useContext(I18nContext).t;
}

export function useLang(): UiLanguage {
  return useContext(I18nContext).lang;
}
