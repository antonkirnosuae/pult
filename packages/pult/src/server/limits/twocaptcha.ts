export type ParsedTwoCaptchaBalance = {
  amount: number;
  currency: "USD";
};

/** Сервис ответил 200, но отклонил ключ (например, 2Captcha errorId != 0). */
export class ServiceKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceKeyError";
  }
}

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
 * Разбор записанного ответа `POST /getBalance` 2Captcha: `errorId: 0` и
 * `balance`. Ненулевой `errorId` — отказ ключа (ошибка авторизации), а не
 * «нет баланса»; без числа `balance` — ошибка источника, не ноль.
 */
export function parseTwoCaptchaBalance(body: unknown): ParsedTwoCaptchaBalance {
  const root = asRecord(body);
  if (!root) throw new Error("2Captcha: в ответе нет объекта");
  if (typeof root.errorId !== "number" || !Number.isFinite(root.errorId)) {
    throw new Error("2Captcha: в ответе нет errorId");
  }
  if (root.errorId !== 0) {
    throw new ServiceKeyError("2Captcha: сервис отклонил ключ (errorId не 0)");
  }
  const amount = finiteNonNegative(root.balance);
  if (amount === null) throw new Error("2Captcha: в ответе нет числа balance");
  return { amount, currency: "USD" };
}
