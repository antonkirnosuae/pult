// TAS-1358: тема хранится в браузере (`pult.theme`), а не на сервере.
// «Как в системе» разрешается в светлую/тёмную по prefers-color-scheme;
// инлайн-скрипт в index.html читает тот же ключ до первой отрисовки, чтобы
// после перезагрузки не было вспышки другой темы.
export type ThemePreference = "sys" | "light" | "dark";

export const THEME_STORAGE_KEY = "pult.theme";

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "sys" || value === "light" || value === "dark";
}

// Глобал читаем внутри try/catch: при заблокированном хранилище обращение к
// геттеру window.localStorage само кидает SecurityError.
function defaultStorage<T extends "getItem" | "setItem">(): Pick<Storage, T> | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function readThemePreference(
  storage?: Pick<Storage, "getItem"> | null,
): ThemePreference {
  try {
    const store = storage === undefined ? defaultStorage<"getItem">() : storage;
    const saved = store?.getItem(THEME_STORAGE_KEY);
    if (isThemePreference(saved)) return saved;
  } catch {
    // localStorage может быть закрыт
  }
  return "sys";
}

export function saveThemePreference(
  value: ThemePreference,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage === undefined ? defaultStorage<"setItem">() : storage;
    store?.setItem(THEME_STORAGE_KEY, value);
  } catch {
    // личная привычка: если хранилище закрыто, просто не запоминаем
  }
}

export function resolveTheme(preference: ThemePreference, systemDark: boolean): "light" | "dark" {
  if (preference === "light" || preference === "dark") return preference;
  return systemDark ? "dark" : "light";
}

export function applyThemePreference(
  preference: ThemePreference,
  doc?: Pick<Document, "documentElement"> | null,
  systemDark = false,
): void {
  let target = doc;
  if (target === undefined) {
    try {
      target = typeof document === "undefined" ? null : document;
    } catch {
      target = null;
    }
  }
  if (!target) return;
  target.documentElement.dataset.theme = resolveTheme(preference, systemDark);
}
