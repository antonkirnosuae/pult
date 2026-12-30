import type { Locale } from "./schema.js";

const NBSP = "\u00a0";

/** Один гибибайт трафика: DataImpulse отдаёт остаток в байтах. */
export const BYTES_PER_GIB = 1024 ** 3;

/**
 * Байты трафика в гигабайтах (GiB) с округлением до двух знаков.
 * Отрицательное и нечисловое значение — ошибка: это не остаток трафика.
 */
export function bytesToGigabytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new RangeError("остаток трафика должен быть неотрицательным числом байт");
  }
  return Math.round((bytes / BYTES_PER_GIB) * 100) / 100;
}

/**
 * Остаток трафика в гигабайтах: всегда два знака после запятой и единица
 * «ГБ» / «GB». Деньги через эту функцию не форматируются.
 */
export function formatGigabytes(value: number, locale: Locale = "ru"): string {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  const safe = Object.is(rounded, -0) ? 0 : rounded;
  const fixed = safe.toFixed(2);
  const [whole = "0", fractional = "00"] = fixed.split(".");
  const grouping = locale === "en" ? "," : NBSP;
  const decimal = locale === "en" ? "." : ",";
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, grouping);
  const unit = locale === "en" ? "GB" : "ГБ";
  return `${grouped}${decimal}${fractional}${NBSP}${unit}`;
}
