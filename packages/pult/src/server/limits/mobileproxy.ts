import { isoDate } from "../../contract/schema.js";

export type ParsedMobileProxyBalance = {
  amount: number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNonNegative(value: unknown): number | null {
  if (typeof value === "boolean") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Разбор ответа `GET /api.html?command=get_balance` MobileProxy.Space:
 * `{"status":"ok","balance":<число>}`. Валюта в ответе не указана.
 */
export function parseMobileProxyBalance(body: unknown): ParsedMobileProxyBalance {
  const root = asRecord(body);
  if (!root) throw new Error("MobileProxy: в ответе нет объекта");
  if (root.status !== "ok") throw new Error("MobileProxy: статус ответа не ok");
  if (!Object.hasOwn(root, "balance") || root.balance === undefined) {
    throw new Error("MobileProxy: в ответе нет balance");
  }
  const amount = finiteNonNegative(root.balance);
  if (amount === null) throw new Error("MobileProxy: в balance нет неотрицательного числа");
  return { amount };
}

/**
 * Разбор ответа `GET /api.html?command=get_my_proxy` MobileProxy.Space:
 * `{"status":"ok","list":[{"proxy_exp":"..."}]}`. Берём только дату из
 * строки, начинающейся с YYYY-MM-DD; остальные поля (логины, пароли, адреса)
 * не читаем и не возвращаем. Пустой список — без изменения срока (`null`).
 * Любой нераспознанный proxy_exp — ошибка источника.
 */
export function parseMobileProxyExpiry(body: unknown): string | null {
  const root = asRecord(body);
  if (!root) throw new Error("MobileProxy: в ответе нет объекта");
  if (root.status !== "ok") throw new Error("MobileProxy: статус ответа не ok");
  if (!Array.isArray(root.list)) throw new Error("MobileProxy: в ответе нет list");
  if (root.list.length === 0) return null;
  let earliest: string | null = null;
  for (const raw of root.list) {
    const item = asRecord(raw);
    if (!item) throw new Error("MobileProxy: битый элемент list");
    const value = item.proxy_exp;
    if (typeof value !== "string") {
      throw new Error("MobileProxy: в элементе list нет строки proxy_exp");
    }
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
    if (!match || !isoDate.safeParse(match[1]).success) {
      throw new Error("MobileProxy: недопустимый формат proxy_exp");
    }
    const date = match[1]!;
    if (earliest === null || date < earliest) earliest = date;
  }
  return earliest;
}
