// TAS-1400: общие подписи дат и длительностей для видов и карточки ресурса.
// Живут отдельно от dates/format.ts, чтобы resource/derive.ts мог брать их
// без циклического импорта через resource/index.ts.
import {
  moscowDateParts,
  moscowTimeLabel,
  type Locale,
} from "../../contract/index";
import { dictionaries } from "../../i18n";

export const NBSP = "\u00a0";

export function formatDecimal(value: number, locale: Locale = "ru"): string {
  return String(Math.round(value * 10) / 10).replace(".", locale === "en" ? "." : ",");
}

/** Короткая длительность для строк видов: «1 ч 32 мин», «2 д 3 ч», «45 мин». */
export function formatShortDuration(ms: number, locale: Locale = "ru"): string {
  const m = dictionaries[locale].dates;
  if (!Number.isFinite(ms)) return m.shortMin(0);
  const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
  if (totalMinutes < 60) return m.shortMin(totalMinutes);
  const hours = Math.floor(totalMinutes / 60);
  const restMinutes = totalMinutes % 60;
  if (hours < 24) {
    return restMinutes > 0
      ? `${m.shortHour(hours)}${NBSP}${m.shortMin(restMinutes)}`
      : m.shortHour(hours);
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0
    ? `${m.shortDay(days)}${NBSP}${m.shortHour(restHours)}`
    : m.shortDay(days);
}

/** Как давно началось событие; null — если дата не читается. */
export function formatElapsed(startedAt: string, now: Date, locale: Locale = "ru"): string | null {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return null;
  return formatShortDuration(now.getTime() - start, locale);
}

function monthName(locale: Locale, year: number, month: number): string {
  const tag = locale === "en" ? "en-US" : "ru-RU";
  const parts = new Intl.DateTimeFormat(tag, {
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  }).formatToParts(new Date(Date.UTC(year, month - 1, 15)));
  return parts.find((part) => part.type === "month")?.value ?? "";
}

/** Дата без дня недели: «16 ноября» / «November 16» в текущем году. */
export function shortDateLabel(iso: string, nowIso: string, locale: Locale = "ru"): string {
  const target = moscowDateParts(iso);
  if (!target) return "";
  const now = moscowDateParts(nowIso);
  const month = monthName(locale, target.year, target.month);
  const sameYear = !now || target.year === now.year;
  if (locale === "en") {
    return sameYear
      ? `${month}${NBSP}${target.day}`
      : `${month} ${target.day}, ${target.year}`;
  }
  return sameYear
    ? `${target.day}${NBSP}${month}`
    : `${target.day}${NBSP}${month}${NBSP}${target.year}`;
}

/** «16 ноября, 21:28» / «November 16, 21:28» в текущем году. */
export function shortDateTimeLabel(iso: string, nowIso: string, locale: Locale = "ru"): string {
  const date = shortDateLabel(iso, nowIso, locale);
  const time = moscowTimeLabel(iso);
  if (!date) return time ?? "";
  return time ? `${date},${NBSP}${time}` : date;
}
