/**
 * Сервисы, для которых можно подключить баланс (PULT-61). Адреса зашиты здесь:
 * человек их не вводит и не меняет, иначе доступ можно было бы увести на чужой
 * сервер.
 */
import type { ConnectionService } from "../contract/schema.js";

export const SERVICES = {
  openrouter: {
    baseUrl: "https://openrouter.ai",
    balanceUrl: "https://openrouter.ai/api/v1/credits",
  },
  deepseek: {
    baseUrl: "https://api.deepseek.com",
    balanceUrl: "https://api.deepseek.com/user/balance",
  },
  timeweb: {
    baseUrl: "https://api.timeweb.cloud",
    balanceUrl: "https://api.timeweb.cloud/api/v1/account/finances",
  },
} as const satisfies Record<ConnectionService, { baseUrl: string; balanceUrl: string }>;

export type ServiceId = ConnectionService;

export function isServiceId(value: string): value is ServiceId {
  return Object.hasOwn(SERVICES, value);
}

/** Адрес баланса берётся только из зашитой таблицы, не из данных человека. */
export function balanceUrlFor(service: ServiceId): string {
  return SERVICES[service].balanceUrl;
}
