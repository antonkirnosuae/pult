/**
 * Сервисы, для которых можно подключить баланс (PULT-61). Адреса зашиты здесь:
 * человек их не вводит и не меняет, иначе доступ можно было бы увести на чужой
 * сервер.
 */
import { connectionServiceEnabled, type ConnectionService } from "../contract/schema.js";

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
  deepgram: {
    baseUrl: "https://api.deepgram.com",
    balanceUrl: "https://api.deepgram.com/v1/projects",
  },
  fal: {
    baseUrl: "https://api.fal.ai",
    balanceUrl: "https://api.fal.ai/v1/account/billing?expand=credits",
  },
  proxyapi: {
    baseUrl: "https://api.proxyapi.ru",
    balanceUrl: "https://api.proxyapi.ru/proxyapi/balance",
  },
  twocaptcha: {
    baseUrl: "https://api.2captcha.com",
    balanceUrl: "https://api.2captcha.com/getBalance",
  },
  dataimpulse: {
    baseUrl: "https://gw.dataimpulse.com:777",
    balanceUrl: "https://gw.dataimpulse.com:777/api/stats",
  },
  mobileproxy: {
    baseUrl: "https://mobileproxy.space",
    balanceUrl: "https://mobileproxy.space/api.html?command=get_balance",
    expiryUrl: "https://mobileproxy.space/api.html?command=get_my_proxy",
  },
  apify: {
    baseUrl: "https://api.apify.com",
    expiryUrl: "https://api.apify.com/v2/users/me/limits",
  },
  anymodel: {
    baseUrl: "https://anymodel.org",
    balanceUrl: "https://anymodel.org/v1/balance",
  },
  upcloud: {
    baseUrl: "https://api.upcloud.com",
    balanceUrl: "https://api.upcloud.com/1.3/account",
  },
} as const satisfies Record<
  ConnectionService,
  { baseUrl: string; balanceUrl?: string; expiryUrl?: string }
>;

export type ServiceId = ConnectionService;

/** Включён ли сервис: выключенный не принимает API и не опрашивается. */
export function isServiceEnabled(service: ServiceId): boolean {
  return connectionServiceEnabled[service];
}

/** Известный сервис из зашитой таблицы, независимо от флага включения. */
export function isKnownService(value: string): value is ServiceId {
  return Object.hasOwn(SERVICES, value);
}

/** Сервис для API: только известный и включённый. */
export function isServiceId(value: string): value is ServiceId {
  return isKnownService(value) && connectionServiceEnabled[value];
}

/** Адрес баланса берётся только из зашитой таблицы, не из данных человека. */
export function balanceUrlFor(service: ServiceId): string {
  const config = SERVICES[service] as { balanceUrl?: string };
  if (!config.balanceUrl) throw new Error(`${service}: нет адреса баланса`);
  return config.balanceUrl;
}

/** Адрес срока сервиса из зашитой таблицы; null — сервис срок не отдаёт. */
export function expiryUrlFor(service: ServiceId): string | null {
  const config = SERVICES[service] as { expiryUrl?: string };
  return config.expiryUrl ?? null;
}
