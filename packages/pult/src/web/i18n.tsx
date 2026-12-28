import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  type ReactNode,
} from "react";
import type { Locale } from "../contract/index";
import {
  browserLanguages,
  dictionaries,
  isLocale,
  LOCALE_STORAGE_KEY,
  resolveLocale,
  type Messages,
} from "../i18n";

export { LOCALE_STORAGE_KEY };

function defaultStorage<T extends "getItem" | "setItem">(): Pick<Storage, T> | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function readStoredLocale(
  storage?: Pick<Storage, "getItem"> | null,
): Locale | null {
  try {
    const store = storage === undefined ? defaultStorage<"getItem">() : storage;
    const saved = store?.getItem(LOCALE_STORAGE_KEY);
    return isLocale(saved) ? saved : null;
  } catch {
    return null;
  }
}

export function saveLocale(
  locale: Locale,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage === undefined ? defaultStorage<"setItem">() : storage;
    store?.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // личная привычка: при закрытом хранилище просто не запоминаем
  }
}

/** Язык приложения: выбор в настройках, иначе сохранённый pult.locale, иначе браузер. */
export function resolveAppLocale(settingsLocale: Locale | null | undefined): Locale {
  const stored = readStoredLocale();
  return resolveLocale(settingsLocale ?? null, stored ? [stored] : browserLanguages());
}

/** Язык до ответа `/api/state`: сохранённый выбор или языки браузера. */
export function initialLocale(): Locale {
  return readStoredLocale() ?? resolveLocale(null, browserLanguages());
}

export type I18nContextValue = {
  locale: Locale;
  t: Messages;
};

const fallback: I18nContextValue = { locale: "ru", t: dictionaries.ru };
const I18nContext = createContext<I18nContextValue>(fallback);

export function I18nProvider({
  locale,
  children,
}: {
  locale: Locale;
  children: ReactNode;
}): ReactNode {
  const value = useMemo<I18nContextValue>(
    () => ({ locale, t: dictionaries[locale] }),
    [locale],
  );
  useLayoutEffect(() => {
    try {
      if (typeof document !== "undefined") {
        document.documentElement.lang = locale;
        document.title = value.t.common.appName;
      }
    } catch {
      // документ может быть недоступен в тестовом окружении
    }
  }, [locale, value]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export function useT(): Messages {
  return useI18n().t;
}

export function useLocale(): Locale {
  return useI18n().locale;
}
