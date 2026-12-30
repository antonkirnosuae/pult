export type ParsedProxyApiBalance = {
  amount: number;
  currency: "RUB";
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
 * Разбор записанного ответа `GET /proxyapi/balance` ProxyAPI: `balance` —
 * остаток счёта в рублях. Поле `budget` — остаток бюджета ключа, а не счёта:
 * его не принимаем вместо `balance` (нет `balance` — ошибка, не ноль).
 */
export function parseProxyApiBalance(body: unknown): ParsedProxyApiBalance {
  const root = asRecord(body);
  if (!root) throw new Error("ProxyAPI: в ответе нет объекта");
  if (!Object.hasOwn(root, "balance") || root.balance === undefined) {
    if (Object.hasOwn(root, "budget")) {
      throw new Error("ProxyAPI: в ответе только budget, это не баланс счёта");
    }
    throw new Error("ProxyAPI: в ответе нет balance");
  }
  const amount = finiteNonNegative(root.balance);
  if (amount === null) throw new Error("ProxyAPI: в balance нет числа");
  return { amount, currency: "RUB" };
}
