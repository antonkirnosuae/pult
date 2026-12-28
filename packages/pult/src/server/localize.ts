import { dictionaries, resolveLocale, type Locale } from "../i18n/index.js";

/** Язык HTTP-запроса по `Accept-Language`; пустой/отсутствующий заголовок — русский. */
export function localeFromAcceptLanguage(header: string | readonly string[] | null | undefined): Locale {
  const value = Array.isArray(header) ? header.join(",") : header;
  return resolveLocale(null, value ?? null);
}

/**
 * Язык тревоги пространства: выбранный в настройках главнее; при `null` —
 * язык последнего входа человека из hub; не записан — русский.
 */
export function alertLocale(
  configured: Locale | null | undefined,
  lastLoginLocale: Locale | null | undefined,
): Locale {
  if (configured === "ru" || configured === "en") return configured;
  if (lastLoginLocale === "ru" || lastLoginLocale === "en") return lastLoginLocale;
  return "ru";
}

/** Процент для текстов тревог: в русском десятичная запятая, в английском — точка. */
export function formatAlertPercent(value: number, locale: Locale): string {
  const rounded = String(Math.round(value * 10) / 10);
  return locale === "en" ? rounded.replace(",", ".") : rounded.replace(".", ",");
}

/** Подпись лимита модели из `contract/status` (там она русская) под язык тревоги. */
export function localizeLimitLabel(label: string, locale: Locale): string {
  if (locale === "ru") return label;
  if (!label.startsWith("лимит ")) return label;
  return `limit ${label.slice("лимит ".length).replace(/(\d),(\d)/g, "$1.$2")}`;
}

function hasCyrillic(text: string): boolean {
  return /[а-яё]/i.test(text);
}

function translateProbeState(state: string): string {
  return state
    .replace(/нет данных/g, "no data")
    .replace(/нет кода/g, "no exit code");
}

function localizeKnownError(message: string, locale: Locale): string {
  if (locale !== "en" || !hasCyrillic(message)) return message;
  const ru = dictionaries.ru.errors;
  const en = dictionaries.en.errors;
  const exact: Array<[string, string]> = [
    [ru.blockedAddress, en.blockedAddress],
    [ru.invalidAddress, en.invalidAddress],
    [ru.onlyHttp, en.onlyHttp],
    [ru.credentialsNotAllowed, en.credentialsNotAllowed],
    [ru.tooManyRedirects, en.tooManyRedirects],
    [ru.unsupportedBody, en.unsupportedBody],
    [ru.operationCancelled, en.operationCancelled],
    [ru.connectionInterrupted, en.connectionInterrupted],
    [ru.connectionClosed, en.connectionClosed],
    [ru.noResponse, en.noResponse],
    [ru.whoisExpiryNotFound, en.whoisExpiryNotFound],
    [ru.rdapExpiryNotFound, en.rdapExpiryNotFound],
    [ru.whoisExpiryUnavailable, en.whoisExpiryUnavailable],
    [ru.rdapExpiryUnavailable, en.rdapExpiryUnavailable],
    [ru.probeInvalidInterval, en.probeInvalidInterval],
    [ru.probeFileNotFound, en.probeFileNotFound],
    [ru.probeBackupDirNoAccess, en.probeBackupDirNoAccess],
    [ru.probeFileEmpty, en.probeFileEmpty],
    [ru.probeBackupDirUnresponsive, en.probeBackupDirUnresponsive],
    [ru.probeSystemctlUnavailable, en.probeSystemctlUnavailable],
    [ru.probeSystemctlUnresponsive, en.probeSystemctlUnresponsive],
    [ru.probeInvalidAddress, en.probeInvalidAddress],
    [ru.probeInvalidPort, en.probeInvalidPort],
    [ru.probeConnectionNotOpened, en.probeConnectionNotOpened],
    ["срок не найден в ответе", "expiration not found in response"],
    ["не удалось получить срок", "could not get expiration"],
    ["таймаут", "timeout"],
    ["проверка не прошла", "check failed"],
  ];
  for (const [from, to] of exact) {
    if (message === from) return to;
  }
  const timeout = /^таймаут (\d+) мс$/.exec(message);
  if (timeout) return en.timeout(Number(timeout[1]));
  const whoisTimeout = /^whois: таймаут (\d+) мс$/.exec(message);
  if (whoisTimeout) return en.whoisTimeout(Number(whoisTimeout[1]));
  const rdapStatus = /^RDAP ответил HTTP (\d+)$/.exec(message);
  if (rdapStatus) return en.rdapHttpStatus(Number(rdapStatus[1]));
  const resolve = /^не удалось разрешить (.+)$/.exec(message);
  if (resolve) return en.resolveFailed(resolve[1]!);
  const fileTooOld = /^файл старше (\d+) ч$/.exec(message);
  if (fileTooOld) return en.probeFileTooOld(Number(fileTooOld[1]));
  const serviceNotRunning = /^служба (.+) не работает: (.+)$/.exec(message);
  if (serviceNotRunning) {
    return en.probeServiceNotRunning(
      serviceNotRunning[1]!,
      translateProbeState(serviceNotRunning[2]!),
    );
  }
  const serviceTransitioning = /^служба (.+): выполняется$/.exec(message);
  if (serviceTransitioning) return en.probeServiceTransitioning(serviceTransitioning[1]!);
  const serviceNotRunYet = /^служба (.+): ещё не запускалась$/.exec(message);
  if (serviceNotRunYet) return en.probeServiceNotRunYet(serviceNotRunYet[1]!);
  const serviceState = /^служба (.+): (.+)$/.exec(message);
  if (serviceState) {
    return en.probeServiceState(
      serviceState[1]!,
      translateProbeState(serviceState[2]!),
    );
  }
  for (const prefix of ["whois: ", "rdap: ", "RDAP: "] as const) {
    if (message.startsWith(prefix)) {
      const rest = message.slice(prefix.length);
      const translated = localizeKnownError(rest, locale);
      if (translated !== rest) {
        if (translated.toLowerCase().startsWith(prefix.toLowerCase())) return translated;
        return `${prefix}${translated}`;
      }
    }
  }
  return message;
}

/** Причина ошибки проверки сайта/домена для экрана: известные русские тексты — на язык запроса. */
export function localizeCheckError(message: string | null | undefined, locale: Locale): string | null {
  if (message === null || message === undefined) return null;
  return localizeKnownError(message, locale);
}

/** Причина ошибки доставки тревоги (вебхук/Telegram) для экрана и истории. */
export function localizeDeliveryError(message: string | null | undefined, locale: Locale): string | null {
  if (message === null || message === undefined) return null;
  if (locale !== "en" || !hasCyrillic(message)) return message;
  const ru = dictionaries.ru.errors;
  const en = dictionaries.en.errors;
  if (message === ru.webhookNotConfigured) return en.webhookNotConfigured;
  if (message === ru.webhookTimeout) return en.webhookTimeout;
  if (message === ru.webhookUnavailable) return en.webhookUnavailable;
  if (message === ru.telegramForbidden) return en.telegramForbidden;
  if (message === ru.telegramUnavailable) return en.telegramUnavailable;
  const webhookStatus = /^вебхук ответил (\d+)$/.exec(message);
  if (webhookStatus) return en.webhookStatus(Number(webhookStatus[1]));
  const telegramStatus = /^Telegram ответил (\d+)$/.exec(message);
  if (telegramStatus) return en.telegramStatus(Number(telegramStatus[1]));
  return localizeKnownError(message, locale);
}

/** Заголовок происшествия из базы (русский шаблон) — на язык запроса. */
export function localizeIncidentTitle(title: string, locale: Locale): string {
  if (locale !== "en" || !hasCyrillic(title)) return title;
  const site = /^Сайт (.+) не отвечает$/.exec(title);
  if (site) return `Site ${site[1]} is not responding`;
  const generic = /^(.+) не отвечает$/.exec(title);
  if (generic) return `${generic[1]} is not responding`;
  return title;
}

/** Имя сущности из сохранённого русского заголовка происшествия — для английской тревоги. */
export function localizeConditionName(
  name: string,
  kind: "site" | "backup",
  locale: Locale,
): string {
  if (locale !== "en" || !hasCyrillic(name)) return name;
  if (kind === "site") {
    const match = /^Сайт (.+) не отвечает$/.exec(name) ?? /^(.+) не отвечает$/.exec(name);
    if (match) return match[1]!;
  }
  if (kind === "backup") {
    if (name === "Копия не проходит") return "backup";
    if (name === "Копии нет по расписанию") return "scheduled backup";
  }
  return name;
}
