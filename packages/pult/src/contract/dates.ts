import type { Resource } from "./schema.js";

const MOSCOW_TIME_ZONE = "Europe/Moscow";
const DAY_MS = 86_400_000;

export type DateInput = Date | string;

const moscowDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: MOSCOW_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export const MONTHS_GENITIVE = [
  "января",
  "февраля",
  "марта",
  "апреля",
  "мая",
  "июня",
  "июля",
  "августа",
  "сентября",
  "октября",
  "ноября",
  "декабря",
] as const;

const WEEKDAYS_FULL = [
  "воскресенье",
  "понедельник",
  "вторник",
  "среда",
  "четверг",
  "пятница",
  "суббота",
] as const;

/** Календарные части момента по Москве; null для некорректной даты. */
export function moscowDateParts(
  value: DateInput,
): { year: number; month: number; day: number } | null {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const parts = moscowDateFormatter.formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
  }
  return { year, month, day };
}

/** Время ЧЧ:ММ по Москве для момента; null для некорректной даты. */
export function moscowTimeLabel(value: Date | string | number): string | null {
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: MOSCOW_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  let hour = "";
  let minute = "";
  for (const part of parts) {
    if (part.type === "hour") hour = part.value;
    if (part.type === "minute") minute = part.value;
  }
  return `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
}

/**
 * Номер календарных суток (эпоха UTC) для даты или момента. Для момента
 * (`Date` или ISO-строки со временем) сутки считаются по Europe/Moscow,
 * поэтому результат не зависит от пояса машины.
 */
export function toDayNumber(value: DateInput): number {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error("Некорректная дата");
    const parts = moscowDateParts(value);
    if (!parts) throw new Error("Некорректная дата");
    return Date.UTC(parts.year, parts.month - 1, parts.day) / DAY_MS;
  }
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    return Date.UTC(year, month - 1, day) / DAY_MS;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Некорректная дата: ${value}`);
  return toDayNumber(parsed);
}

/** Обратное к `toDayNumber`: YYYY-MM-DD по номеру суток. */
export function fromDayNumber(day: number): string {
  const date = new Date(day * DAY_MS);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dayOfMonth = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${dayOfMonth}`;
}

export function dayOfMonth(day: number): number {
  return new Date(day * DAY_MS).getUTCDate();
}

function daysInMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/**
 * Прибавить месяцы к календарному дню, сохраняя `anchorDay` (день оплаты):
 * 31-е в коротком месяце становится последним днём, а в следующем месяце
 * снова возвращается 31-е.
 */
export function addMonthsClamped(day: number, months: number, anchorDay?: number): number {
  const date = new Date(day * DAY_MS);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const anchor = anchorDay ?? date.getUTCDate();
  const targetMonthIndex = month + months;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const targetMonth = ((targetMonthIndex % 12) + 12) % 12;
  const targetDay = Math.min(anchor, daysInMonth(targetYear, targetMonth));
  return Date.UTC(targetYear, targetMonth, targetDay) / DAY_MS;
}

/** Выпадает ли дата на день оплаты с учётом коротких месяцев. */
export function fitsPaymentDay(
  paidUntil: string | null,
  paymentDay: number | null | undefined,
): boolean {
  if (paidUntil === null || paymentDay === null || paymentDay === undefined) return true;
  const day = toDayNumber(paidUntil);
  return addMonthsClamped(day, 0, paymentDay) === day;
}

export function pluralRu(n: number, one: string, few: string, many: string): string {
  const mod100 = Math.abs(n) % 100;
  const mod10 = mod100 % 10;
  if (mod100 >= 11 && mod100 <= 19) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

export function daysLabel(n: number): string {
  return `${n} ${pluralRu(n, "день", "дня", "дней")}`;
}

export function monthsLabel(n: number): string {
  return `${n} ${pluralRu(n, "месяц", "месяца", "месяцев")}`;
}

function fullMonthsBetween(fromDay: number, toDay: number): number {
  const anchor = dayOfMonth(fromDay);
  let months = 0;
  while (addMonthsClamped(fromDay, months + 1, anchor) <= toDay) months += 1;
  return months;
}

/**
 * Подпись срока: «сегодня», «завтра», «через 3 дня», «через 60 дней»,
 * дальше 60 дней — полными месяцами вниз («через 5 месяцев»),
 * в прошлом — «просрочено 4 дня».
 */
export function dueLabel(date: DateInput, now: Date): string {
  const target = toDayNumber(date);
  const today = toDayNumber(now);
  const diff = target - today;
  if (diff < 0) return `просрочено ${daysLabel(-diff)}`;
  if (diff === 0) return "сегодня";
  if (diff === 1) return "завтра";
  if (diff <= 60) return `через ${daysLabel(diff)}`;
  return `через ${monthsLabel(fullMonthsBetween(today, target))}`;
}

/**
 * Дата словами: «21 ноября, суббота» в текущем году и «13 мая 2027»
 * в другом году (без дня недели).
 */
export function dateLabel(date: DateInput, now: Date): string {
  const target = toDayNumber(date);
  const today = toDayNumber(now);
  const parsed = new Date(target * DAY_MS);
  const year = parsed.getUTCFullYear();
  const month = parsed.getUTCMonth();
  const day = parsed.getUTCDate();
  const currentYear = new Date(today * DAY_MS).getUTCFullYear();
  const monthName = MONTHS_GENITIVE[month]!;
  if (year !== currentYear) return `${day} ${monthName} ${year}`;
  return `${day} ${monthName}, ${WEEKDAYS_FULL[parsed.getUTCDay()]!}`;
}

/**
 * Следующий срок после «Оплачено»: сдвиг от прежнего срока на период,
 * а не от сегодня. День оплаты хранится в `paymentDay`, поэтому
 * 31 января → 28 февраля → 31 марта.
 */
export function advance(resource: Resource): Resource {
  const paidUntil = resource.paidUntil;
  if (paidUntil === null || paidUntil === undefined) return resource;
  let months: number;
  if (resource.period === "month") months = 1;
  else if (resource.period === "year") months = 12;
  else return resource;

  const baseDay = toDayNumber(paidUntil);
  const anchorDay = resource.paymentDay ?? dayOfMonth(baseDay);
  const nextDay = addMonthsClamped(baseDay, months, anchorDay);
  return { ...resource, paidUntil: fromDayNumber(nextDay), paymentDay: anchorDay };
}

/**
 * Повторы оплаты для календаря в диапазоне [from, to] включительно.
 * Балансы не повторяются, как и ресурсы без периода (`none`/`null`).
 */
export function occurrences(resource: Resource, from: DateInput, to: DateInput): string[] {
  const start = toDayNumber(from);
  const end = toDayNumber(to);
  if (start > end) return [];

  const paidUntil = resource.paidUntil;
  if (paidUntil === null || paidUntil === undefined) return [];

  const baseDay = toDayNumber(paidUntil);
  if (baseDay > end) return [];

  const single = (): string[] =>
    baseDay >= start && baseDay <= end ? [fromDayNumber(baseDay)] : [];

  if (resource.kind === "balance") return single();

  let stepMonths: number | null = null;
  if (resource.period === "month") stepMonths = 1;
  else if (resource.period === "year") stepMonths = 12;
  if (stepMonths === null) return single();

  const anchorDay = resource.paymentDay ?? dayOfMonth(baseDay);
  const result: string[] = [];
  for (let i = 0; i < 100_000; i += 1) {
    const day = i === 0 ? baseDay : addMonthsClamped(baseDay, i * stepMonths, anchorDay);
    if (day > end) break;
    if (day >= start) result.push(fromDayNumber(day));
  }
  return result;
}
