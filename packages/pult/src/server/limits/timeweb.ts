export type ParsedTimewebFinances = {
  balance: number;
  currency: string | null;
  /** null — в ответе нет ни часовой, ни месячной платы; 0 — настоящий ноль. */
  dailySpend: number | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function firstFinite(...values: unknown[]): number | null {
  for (const value of values) {
    const parsed = finiteNumber(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

/**
 * Разбор записанного ответа `GET /api/v1/account/finances` Timeweb Cloud.
 * Расход в день: часовая плата с учётом скидок (`hourly_fee`), иначе
 * часовая стоимость (`hourly_cost`), иначе месячная / 30. Ноль — законный
 * расход, не ошибка: срока у баланса просто нет. Если платы в ответе нет
 * вовсе, возвращаем null — прежний расход при опросе по личному ключу не
 * стирается.
 */
export function parseTimewebFinances(body: unknown): ParsedTimewebFinances {
  const root = asRecord(body);
  const finances = asRecord(root?.finances);
  if (!finances) throw new Error("Timeweb: в ответе нет finances");
  const balanceRaw = finiteNumber(finances.balance);
  if (balanceRaw === null) throw new Error("Timeweb: в finances нет balance");
  const hourly = firstFinite(finances.hourly_fee, finances.hourly_cost);
  const monthly = firstFinite(finances.monthly_fee, finances.monthly_cost);
  let dailySpend: number | null = null;
  if (hourly !== null) dailySpend = Math.max(0, hourly) * 24;
  else if (monthly !== null) dailySpend = Math.max(0, monthly) / 30;
  const currency =
    typeof finances.currency === "string" && finances.currency.trim() !== ""
      ? finances.currency.trim().toUpperCase()
      : null;
  return {
    balance: Math.max(0, balanceRaw),
    currency,
    dailySpend,
  };
}
