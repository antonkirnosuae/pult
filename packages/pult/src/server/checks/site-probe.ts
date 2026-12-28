import type { Locale } from "../../i18n/index.js";
import { safeRequest, type AddressCheck } from "../safeFetch.js";

export type SiteProbeResult = {
  ok: boolean;
  status: number | null;
  error?: string;
  certificateExpiresAt?: string | null;
};

export type SiteProbeOptions = {
  timeoutMs?: number;
  /** Дополнительный доверенный корень (нужен для проверки TLS на местном сервере). */
  ca?: string;
  /** Подмена проверки адреса (только для тестов на местном сервере). */
  checkAddress?: AddressCheck;
  /** Язык человекочитаемой ошибки; по умолчанию русский. */
  locale?: Locale;
};

/** 5xx — неудача; 401, 403, переадресация и прочие ответы — удача. */
export function isSuccessfulSiteStatus(status: number): boolean {
  return status >= 100 && status < 500;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Один запрос по адресу сайта через безопасный HTTP-клиент. Таймаут общий
 * на всю цепочку (по умолчанию 10 секунд), редиректы проверяются заново.
 * Срок сертификата берётся из того же TLS-соединения (`getPeerCertificate`).
 * Функция не бросает: любая ошибка соединения/сертификата/внутреннего адреса
 * — неудача.
 */
export async function probeSite(
  url: string,
  options: SiteProbeOptions = {},
): Promise<SiteProbeResult> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  try {
    const response = await safeRequest(url, {
      method: "GET",
      headers: { "user-agent": "pult-check/1.0" },
      timeoutMs,
      readBody: false,
      ...(options.ca !== undefined ? { ca: options.ca } : {}),
      ...(options.checkAddress !== undefined ? { checkAddress: options.checkAddress } : {}),
      ...(options.locale !== undefined ? { locale: options.locale } : {}),
    });
    const status = response.status;
    const ok = isSuccessfulSiteStatus(status);
    return {
      ok,
      status,
      ...(ok ? {} : { error: `HTTP ${status}` }),
      certificateExpiresAt: response.certificateExpiresAt,
    };
  } catch (error) {
    return {
      ok: false,
      status: null,
      error: errorMessage(error),
      certificateExpiresAt: null,
    };
  }
}
