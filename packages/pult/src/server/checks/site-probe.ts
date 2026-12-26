import http from "node:http";
import https from "node:https";
import type { TLSSocket } from "node:tls";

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
};

/** 5xx — неудача; 401, 403, переадресация и прочие ответы — удача. */
export function isSuccessfulSiteStatus(status: number): boolean {
  return status >= 100 && status < 500;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Один запрос по адресу сайта. Таймаут по умолчанию 10 секунд. Срок
 * сертификата берётся из того же TLS-соединения (`getPeerCertificate`).
 * Функция не бросает: любая ошибка соединения/сертификата — неудача.
 */
export function probeSite(url: string, options: SiteProbeOptions = {}): Promise<SiteProbeResult> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (error) {
      resolve({
        ok: false,
        status: null,
        error: `некорректный адрес: ${errorMessage(error)}`,
        certificateExpiresAt: null,
      });
      return;
    }

    const isHttps = parsed.protocol === "https:";
    let settled = false;
    let certificateExpiresAt: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: http.ClientRequest;

    const finish = (result: SiteProbeResult) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };

    const captureCertificate = (socket: unknown) => {
      if (certificateExpiresAt !== null) return;
      try {
        const certificate = (socket as TLSSocket).getPeerCertificate();
        if (certificate && typeof certificate.valid_to === "string" && certificate.valid_to) {
          const time = Date.parse(certificate.valid_to);
          if (Number.isFinite(time)) certificateExpiresAt = new Date(time).toISOString();
        }
      } catch {
        // соединение уже закрылось — срок сертификата просто неизвестен
      }
    };

    const onResponse = (response: http.IncomingMessage) => {
      if (isHttps) captureCertificate(response.socket);
      const status = response.statusCode ?? 0;
      const ok = isSuccessfulSiteStatus(status);
      response.resume();
      finish({
        ok,
        status,
        ...(ok ? {} : { error: `HTTP ${status}` }),
        certificateExpiresAt,
      });
      response.destroy();
    };

    const requestOptions: https.RequestOptions = {
      method: "GET",
      agent: false,
      headers: { "user-agent": "pult-check/1.0" },
    };

    try {
      if (isHttps) {
        request = https.request(
          parsed,
          {
            ...requestOptions,
            rejectUnauthorized: true,
            ...(options.ca !== undefined ? { ca: options.ca } : {}),
          },
          onResponse,
        );
      } else {
        request = http.request(parsed, requestOptions, onResponse);
      }
    } catch (error) {
      finish({
        ok: false,
        status: null,
        error: errorMessage(error),
        certificateExpiresAt: null,
      });
      return;
    }

    request.on("socket", (socket) => {
      if (!isHttps) return;
      const tlsSocket = socket as TLSSocket;
      captureCertificate(tlsSocket);
      tlsSocket.once("secureConnect", () => captureCertificate(tlsSocket));
    });

    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`таймаут ${timeoutMs} мс`));
    });
    timer = setTimeout(() => {
      request.destroy(new Error(`таймаут ${timeoutMs} мс`));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    request.on("error", (error) => {
      finish({
        ok: false,
        status: null,
        error: errorMessage(error),
        certificateExpiresAt,
      });
    });
    request.on("close", () => {
      if (!settled) {
        finish({
          ok: false,
          status: null,
          error: "соединение закрыто без ответа",
          certificateExpiresAt,
        });
      }
    });

    request.end();
  });
}
