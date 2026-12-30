export type UpCloudCredentials = {
  login: string;
  password: string;
};

export type ParsedUpCloudBalance = {
  amount: number;
  currency: "USD";
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Расшифрованное значение подключения UpCloud — JSON с логином и паролем. */
export function parseUpCloudCredentials(secret: string): UpCloudCredentials | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret) as unknown;
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  if (!root) return null;
  if (typeof root.login !== "string" || typeof root.password !== "string") return null;
  if (root.login === "" || root.password === "" || root.login.includes(":")) return null;
  return { login: root.login, password: root.password };
}

/** Заголовок Basic для UpCloud: base64(логин:пароль) без обрезки логина. */
export function upCloudAuthorization(credentials: UpCloudCredentials): string {
  const token = Buffer.from(
    `${credentials.login}:${credentials.password}`,
    "utf8",
  ).toString("base64");
  return `Basic ${token}`;
}

/**
 * Разбор ответа `GET /1.3/account` UpCloud: `account.credits` — целые центы
 * доллара США (конечное неотрицательное число), остаток в долларах — делим
 * на 100. Остальные поля ответа не читаем и не возвращаем.
 */
export function parseUpCloudAccount(body: unknown): ParsedUpCloudBalance {
  const root = asRecord(body);
  if (!root) throw new Error("UpCloud: в ответе нет объекта");
  const account = asRecord(root.account);
  if (!account) throw new Error("UpCloud: в ответе нет account");
  if (!Object.hasOwn(account, "credits") || account.credits === undefined) {
    throw new Error("UpCloud: в ответе нет credits");
  }
  const credits = account.credits;
  if (typeof credits !== "number" || !Number.isFinite(credits) || credits < 0) {
    throw new Error("UpCloud: credits не конечное неотрицательное число");
  }
  return { amount: credits / 100, currency: "USD" };
}
