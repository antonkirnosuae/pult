import { bytesToGigabytes } from "../../contract/index.js";

export type ParsedDataImpulseTraffic = {
  /** Остаток трафика в гигабайтах (GiB), округлён до двух знаков. */
  amountGb: number;
};

export type DataImpulseCredentials = {
  login: string;
  password: string;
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
 * Логин прокси для API: часть до `__`. Хвост после `__` — настройки прокси,
 * для запроса остатка трафика он не нужен.
 */
export function normalizeDataImpulseLogin(login: string): string {
  const trimmed = login.trim();
  const separator = trimmed.indexOf("__");
  return (separator >= 0 ? trimmed.slice(0, separator) : trimmed).trim();
}

/** Расшифрованное значение подключения DataImpulse — JSON с логином и паролем. */
export function parseDataImpulseCredentials(secret: string): DataImpulseCredentials | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret) as unknown;
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  if (!root) return null;
  if (typeof root.login !== "string" || typeof root.password !== "string") return null;
  const login = normalizeDataImpulseLogin(root.login);
  if (login === "" || root.password === "") return null;
  return { login, password: root.password };
}

/** Заголовок Basic для DataImpulse: base64(логин без `__`:пароль). */
export function dataImpulseAuthorization(credentials: DataImpulseCredentials): string {
  const login = normalizeDataImpulseLogin(credentials.login);
  const token = Buffer.from(`${login}:${credentials.password}`, "utf8").toString("base64");
  return `Basic ${token}`;
}

/**
 * Разбор ответа `GET /api/stats` DataImpulse:
 * `{"status":"ok","traffic_left":<байты>}`. Любой другой статус, отрицательный
 * или отсутствующий остаток — ошибка источника, а не ноль. Байты переводим
 * в гигабайты (1024^3) с двумя знаками.
 */
export function parseDataImpulseStats(body: unknown): ParsedDataImpulseTraffic {
  const root = asRecord(body);
  if (!root) throw new Error("DataImpulse: в ответе нет объекта");
  if (root.status !== "ok") throw new Error("DataImpulse: статус ответа не ok");
  if (!Object.hasOwn(root, "traffic_left") || root.traffic_left === undefined) {
    throw new Error("DataImpulse: в ответе нет traffic_left");
  }
  const bytes = finiteNonNegative(root.traffic_left);
  if (bytes === null) throw new Error("DataImpulse: в traffic_left нет неотрицательного числа байт");
  return { amountGb: bytesToGigabytes(bytes) };
}
