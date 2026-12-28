import { occurrences, type DateInput } from "./dates.js";
import type { Currency, Locale, Resource } from "./schema.js";

const NBSP = "\u00a0";

export type Totals = {
  byCurrency: Record<Currency, number>;
  withoutPrice: number;
};

/**
 * Цена с валютой. Русский вывод сохранён до символа (NBSP в разрядах и
 * перед знаком валюты, запятая в дробной части); английский — запятая в
 * разрядах, точка в дробной части, `$` перед числом, `₽`/`€` после.
 */
export function formatMoney(
  value: number,
  currency: Currency | string,
  locale: Locale = "ru",
): string {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  const safe = Object.is(rounded, -0) ? 0 : rounded;
  const negative = safe < 0;
  const abs = Math.abs(safe);
  const raw = Number.isInteger(abs) ? String(abs) : abs.toFixed(2);
  const [whole = "0", fractional] = raw.split(".");
  const grouping = locale === "en" ? "," : NBSP;
  const decimal = locale === "en" ? "." : ",";
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, grouping);
  const number = fractional ? `${grouped}${decimal}${fractional}` : grouped;
  const signed = negative ? `-${number}` : number;
  const symbol = currency === "USD" ? "$" : currency === "EUR" ? "€" : currency === "RUB" ? "₽" : currency;
  if (symbol === "$") return `${negative ? "-" : ""}$${number}`;
  return `${signed}${NBSP}${symbol}`;
}

/**
 * Суммы по валютам и число ресурсов без цены. Чужие ресурсы и балансы
 * не входят. С `from`/`to` считаются повторы оплат в диапазоне (включительно);
 * без них — по одному разу за каждый ресурс.
 */
/**
 * Месячные суммы по валютам: `month` — цена, `year` — цена / 12, без периода
 * (разовые/балансы) в сумму не входят. `withoutPrice` считает ресурсы без цены
 * и валюты так же, как `totals`.
 */
export function monthlyTotals(resources: readonly Resource[]): Totals {
  const byCurrency: Record<Currency, number> = { RUB: 0, USD: 0, EUR: 0 };
  let withoutPrice = 0;

  for (const resource of resources) {
    if (resource.ownership !== "own" || resource.kind === "balance") continue;
    if (resource.price === null || resource.price === undefined || resource.currency === null) {
      withoutPrice += 1;
      continue;
    }
    if (resource.period === "month") {
      byCurrency[resource.currency] += resource.price;
    } else if (resource.period === "year") {
      byCurrency[resource.currency] += resource.price / 12;
    }
  }

  return { byCurrency, withoutPrice };
}

export function totals(
  resources: readonly Resource[],
  from?: DateInput,
  to?: DateInput,
): Totals {
  const byCurrency: Record<Currency, number> = { RUB: 0, USD: 0, EUR: 0 };
  const withoutPriceIds = new Set<string>();
  let withoutPrice = 0;

  const eligible = resources.filter(
    (resource) => resource.ownership === "own" && resource.kind !== "balance",
  );

  const hasRange = from !== undefined || to !== undefined;
  if (!hasRange) {
    for (const resource of eligible) {
      if (resource.price !== null && resource.price !== undefined && resource.currency !== null) {
        byCurrency[resource.currency] += resource.price;
      } else {
        withoutPrice += 1;
      }
    }
    return { byCurrency, withoutPrice };
  }

  const rangeFrom = from ?? to!;
  const rangeTo = to ?? from!;
  for (const resource of eligible) {
    const dates = occurrences(resource, rangeFrom, rangeTo);
    if (dates.length === 0) continue;
    if (resource.price !== null && resource.price !== undefined && resource.currency !== null) {
      byCurrency[resource.currency] += resource.price * dates.length;
    } else {
      withoutPriceIds.add(resource.id);
    }
  }

  return { byCurrency, withoutPrice: withoutPriceIds.size };
}
