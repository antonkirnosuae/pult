export type ParsedFalBalance = {
  amount: number;
  currency: "USD";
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
 * Разбор записанного ответа `GET /v1/account/billing?expand=credits` fal:
 * `credits.current_balance` и `credits.currency`. Нет `credits` — у ключа нет
 * права billing:usage:read (ошибка, не ноль); другая валюта не переводится.
 */
export function parseFalCredits(body: unknown): ParsedFalBalance {
  const root = asRecord(body);
  const credits = asRecord(root?.credits);
  if (!credits) {
    throw new Error("Fal: в ответе нет credits (нужно право billing:usage:read)");
  }
  if (
    typeof credits.currency !== "string" ||
    credits.currency.trim().toUpperCase() !== "USD"
  ) {
    throw new Error("Fal: валюта баланса не USD");
  }
  const amount = finiteNonNegative(credits.current_balance);
  if (amount === null) throw new Error("Fal: в credits нет числа current_balance");
  return { amount, currency: "USD" };
}
