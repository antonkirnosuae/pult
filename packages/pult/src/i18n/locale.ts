import type { Locale } from "./types.js";

export const LOCALE_STORAGE_KEY = "pult.locale";

export function isLocale(value: unknown): value is Locale {
  return value === "ru" || value === "en";
}

type ParsedAcceptLanguage = {
  entries: Array<{ tag: string; q: number }>;
  tags: string[];
  rejected: boolean;
};

/**
 * Разбор `Accept-Language`: принятые теги по порядку и признак того, что
 * хотя бы один тег был явно отклонён (`q=0`/некорректный q).
 */
function parseAcceptLanguageParts(header: string | null | undefined): ParsedAcceptLanguage {
  if (!header) return { entries: [], tags: [], rejected: false };
  const entries: Array<{ tag: string; q: number }> = [];
  const tags: string[] = [];
  let rejected = false;
  for (const part of header.split(",")) {
    const [rawTag, ...params] = part.trim().split(";");
    const tag = (rawTag ?? "").trim().toLowerCase();
    if (!tag) continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.split("=");
      if ((key ?? "").trim().toLowerCase() === "q") {
        const parsed = Number.parseFloat((value ?? "").trim());
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (q > 0) {
      tags.push(tag);
      entries.push({ tag, q });
    } else rejected = true;
  }
  return { entries, tags, rejected };
}

/**
 * Разбирает серверный `Accept-Language` в список принятых тегов по порядку.
 * Теги с `q=0` отбрасываются; при отсутствии/пустом заголовке список пуст.
 */
export function parseAcceptLanguage(header: string | null | undefined): string[] {
  return parseAcceptLanguageParts(header).tags;
}

/**
 * Список языков браузера. `navigator.languages` важнее одиночного
 * `navigator.language`; вне браузера/при закрытом доступе — пустой список.
 * Проверяем именно браузерное окружение: в Node 22+ глобальный `navigator`
 * тоже существует и отдаёт `en-US`, но это не язык пользователя.
 */
export function browserLanguages(): string[] {
  try {
    if (typeof window === "undefined" || typeof document === "undefined") return [];
    const nav = typeof navigator === "undefined" ? null : navigator;
    if (!nav) return [];
    if (Array.isArray(nav.languages) && nav.languages.length > 0) {
      return [...nav.languages];
    }
    if (typeof nav.language === "string" && nav.language.trim() !== "") {
      return [nav.language];
    }
  } catch {
    // доступ к navigator может быть закрыт — работаем как без списка
  }
  return [];
}

function hasRussian(list: readonly string[]): boolean {
  for (const raw of list) {
    const tag = String(raw).trim().toLowerCase();
    if (tag === "ru" || tag.startsWith("ru-") || tag.startsWith("ru_")) return true;
  }
  return false;
}

/**
 * Понятен ли пользователю русский: русский тег есть в списке — да; пустой
 * список (нет браузерных языков и заголовка сервера) — прежнее поведение,
 * русский. Для `Accept-Language`, где все теги отклонены `q=0`, русский не
 * выбран — возвращаем `false` (английский). Иначе английский.
 */
export function prefersRussian(
  languages: readonly string[] | string | null | undefined,
): boolean {
  if (typeof languages === "string") {
    const { entries, rejected } = parseAcceptLanguageParts(languages);
    if (entries.length === 0) return !rejected;
    // Серверный Accept-Language: выбираем первый поддерживаемый язык по
    // убыванию веса q (при равном q — в порядке заголовка).
    const ordered = entries
      .map((entry, index) => ({ ...entry, index }))
      .sort((a, b) => b.q - a.q || a.index - b.index);
    for (const { tag } of ordered) {
      if (tag === "ru" || tag.startsWith("ru-") || tag.startsWith("ru_")) return true;
      if (tag === "en" || tag.startsWith("en-") || tag.startsWith("en_")) return false;
    }
    return false;
  }
  const list = languages ?? [];
  if (list.length === 0) return true;
  return hasRussian(list);
}

/**
 * Один выбор языка для браузера и сервера:
 * явный `locale` из настроек главнее; при `null` — по списку языков браузера
 * (русский есть в списке → `ru`, иначе `en`) или по серверному
 * `Accept-Language` (первый поддерживаемый язык по весу q); пустой список → `ru`;
 * заголовок, где все теги отклонены `q=0` → `en`.
 */
export function resolveLocale(
  configured: Locale | null | undefined,
  languages: readonly string[] | string | null | undefined = [],
): Locale {
  if (configured === "ru" || configured === "en") return configured;
  return prefersRussian(languages) ? "ru" : "en";
}
