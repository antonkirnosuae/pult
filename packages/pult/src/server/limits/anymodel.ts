export type ParsedAnymodelBalance = {
  amount: number;
  currency: "USD";
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Разбор ответа `GET /v1/balance` AnyModel. Сервис хранит баланс в токенах:
 * `balance` — конечное неотрицательное число, `unlimited: true` и битые поля
 * остаток не меняют. Доллары считаются по курсу подключения: долларов за
 * 1 млн токенов. Остальные поля ответа не читаем и не возвращаем.
 */
export function parseAnymodelBalance(body: unknown, rate: number): ParsedAnymodelBalance {
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
    throw new Error("AnyModel: неверный курс");
  }
  const root = asRecord(body);
  if (!root) throw new Error("AnyModel: в ответе нет объекта");
  if (root.unlimited === true) {
    throw new Error("AnyModel: безлимитный аккаунт");
  }
  if (root.unlimited !== undefined && root.unlimited !== false) {
    throw new Error("AnyModel: некорректное поле unlimited");
  }
  if (!Object.hasOwn(root, "balance") || root.balance === undefined) {
    throw new Error("AnyModel: в ответе нет balance");
  }
  const tokens = root.balance;
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) {
    throw new Error("AnyModel: balance не конечное неотрицательное число");
  }
  return {
    amount: (tokens / 1_000_000) * rate,
    currency: "USD",
  };
}
