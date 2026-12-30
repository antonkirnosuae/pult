/**
 * Сервисы, для которых можно подключить баланс (PULT-61). Адреса зашиты здесь:
 * человек их не вводит и не меняет, иначе доступ можно было бы увести на чужой
 * сервер.
 */
export const SERVICES = {
  openrouter: { baseUrl: "https://openrouter.ai" },
  deepseek: { baseUrl: "https://api.deepseek.com" },
} as const;

export type ServiceId = keyof typeof SERVICES;

export function isServiceId(value: string): value is ServiceId {
  return Object.hasOwn(SERVICES, value);
}
