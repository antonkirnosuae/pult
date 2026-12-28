import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { LookupFunction } from "node:net";
import type { TLSSocket } from "node:tls";
import { dictionaries, type Locale } from "../i18n/index.js";

/** Единый безопасный текст для человека: без IP, порта и пути. */
export function blockedAddressMessage(locale: Locale = "ru"): string {
  return dictionaries[locale].errors.blockedAddress;
}

export const BLOCKED_ADDRESS_MESSAGE = blockedAddressMessage("ru");

export const MAX_REDIRECTS = 5;
export const MAX_BODY_BYTES = 64 * 1024;
export const SAFE_FETCH_TIMEOUT_MS = 10_000;

export type SafeFetchErrorCode =
  | "blocked_address"
  | "invalid_url"
  | "too_many_redirects"
  | "timeout"
  | "unsupported_body";

export class SafeFetchError extends Error {
  readonly code: SafeFetchErrorCode;

  constructor(code: SafeFetchErrorCode, message: string) {
    super(message);
    this.name = "SafeFetchError";
    this.code = code;
  }
}

function blockedAddressError(locale: Locale = "ru"): SafeFetchError {
  return new SafeFetchError("blocked_address", blockedAddressMessage(locale));
}

function timeoutError(timeoutMs: number, locale: Locale = "ru"): SafeFetchError {
  return new SafeFetchError("timeout", dictionaries[locale].errors.timeout(timeoutMs));
}

function parseIpv4(input: string): number | null {
  if (input.length === 0) return null;
  const parts = input.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const values: number[] = [];
  for (const part of parts) {
    if (part === "") return null;
    let value: number;
    if (/^0x[0-9a-f]+$/i.test(part)) {
      value = Number.parseInt(part.slice(2), 16);
    } else if (/^0[0-7]+$/.test(part)) {
      value = Number.parseInt(part.slice(1), 8);
    } else if (/^\d+$/.test(part)) {
      value = Number.parseInt(part, 10);
    } else {
      return null;
    }
    if (!Number.isFinite(value)) return null;
    values.push(value);
  }
  const first = values[0]!;
  if (values.length === 1) {
    if (first > 0xffffffff) return null;
    return first >>> 0;
  }
  if (values.length === 2) {
    const second = values[1]!;
    if (first > 0xff || second > 0xffffff) return null;
    return ((first * 0x1000000) + second) >>> 0;
  }
  if (values.length === 3) {
    const second = values[1]!;
    const third = values[2]!;
    if (first > 0xff || second > 0xff || third > 0xffff) return null;
    return (((first << 24) >>> 0) + (second << 16) + third) >>> 0;
  }
  const [a, b, c, d] = values as [number, number, number, number];
  if (a > 0xff || b > 0xff || c > 0xff || d > 0xff) return null;
  return (((a << 24) >>> 0) + (b << 16) + (c << 8) + d) >>> 0;
}

function parseIpv6(input: string): Uint8Array | null {
  let text = input.toLowerCase();
  if (text.length === 0 || text.includes("%")) return null;
  if (text.includes(".")) {
    const colon = text.lastIndexOf(":");
    if (colon === -1) return null;
    const v4 = parseIpv4(text.slice(colon + 1));
    if (v4 === null) return null;
    const high = ((v4 >>> 16) & 0xffff).toString(16);
    const low = (v4 & 0xffff).toString(16);
    text = `${text.slice(0, colon + 1)}${high}:${low}`;
  }
  const doubleColon = text.indexOf("::");
  if (doubleColon !== -1 && text.indexOf("::", doubleColon + 1) !== -1) return null;
  let headParts: string[];
  let tailParts: string[];
  if (doubleColon === -1) {
    headParts = text.split(":");
    tailParts = [];
  } else {
    const left = text.slice(0, doubleColon);
    const right = text.slice(doubleColon + 2);
    headParts = left === "" ? [] : left.split(":");
    tailParts = right === "" ? [] : right.split(":");
  }
  if (headParts.length + tailParts.length > 8) return null;
  if (doubleColon === -1 && headParts.length !== 8) return null;
  const groups: number[] = [];
  for (const part of headParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  const missing = 8 - (headParts.length + tailParts.length);
  if (doubleColon !== -1 && missing < 1) return null;
  for (let index = 0; index < missing; index += 1) groups.push(0);
  for (const part of tailParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 8; index += 1) {
    const group = groups[index]!;
    bytes[index * 2] = group >>> 8;
    bytes[index * 2 + 1] = group & 0xff;
  }
  return bytes;
}

function ipv4InCidr(ip: number, base: string, prefix: number): boolean {
  const baseIp = parseIpv4(base);
  if (baseIp === null) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return ((ip & mask) >>> 0) === ((baseIp & mask) >>> 0);
}

const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function isBlockedIpv4(ip: number): boolean {
  return BLOCKED_IPV4_RANGES.some(([base, prefix]) => ipv4InCidr(ip, base, prefix));
}

function isZero(bytes: Uint8Array, start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    if (bytes[index] !== 0) return false;
  }
  return true;
}

function embeddedIpv4(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0
  );
}

function isBlockedIpv6(bytes: Uint8Array): boolean {
  // :: (неопределённый)
  if (isZero(bytes, 0, 16)) return true;
  // ::1 (loopback)
  if (isZero(bytes, 0, 15) && bytes[15] === 1) return true;
  // ::ffff:0:0/96 — IPv4-мэппинг
  if (isZero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isBlockedIpv4(embeddedIpv4(bytes, 12));
  }
  // ::/96 — устаревший IPv4-compatible
  if (isZero(bytes, 0, 12)) {
    return isBlockedIpv4(embeddedIpv4(bytes, 12));
  }
  // 64:ff9b::/96 — NAT64 well-known prefix
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    isZero(bytes, 4, 12)
  ) {
    return isBlockedIpv4(embeddedIpv4(bytes, 12));
  }
  // 100::/64 — discard-only
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && isZero(bytes, 2, 8)) return true;
  // 2001:db8::/32 — документация
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true;
  // 2001::/23 — IETF protocol assignments (Teredo, ORCHID, benchmarking и т.п.)
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && (bytes[2]! & 0xfe) === 0x00) {
    return true;
  }
  // 2001:20::/28 — ORCHIDv2
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3]! >= 0x20 && bytes[3]! <= 0x2f) {
    return true;
  }
  // 2002::/16 — 6to4, внутри IPv4
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return isBlockedIpv4(embeddedIpv4(bytes, 2));
  }
  // fc00::/7 — unique local
  if ((bytes[0]! & 0xfe) === 0xfc) return true;
  // fe80::/10 link-local и fec0::/10 site-local
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) !== 0) return true;
  // ff00::/8 — multicast
  if (bytes[0] === 0xff) return true;
  // Глобальный unicast — только 2000::/3; всё остальное служебное/резерв.
  if ((bytes[0]! & 0xe0) !== 0x20) return true;
  return false;
}

/** Снимает квадратные скобки у IPv6-литерала из URL. */
function unbracket(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) return hostname.slice(1, -1);
  return hostname;
}

/**
 * Адрес внутренний/служебный/некорректный? Невалидная строка считается
 * заблокированной (fail closed). Понимает обычную, десятичную,
 * шестнадцатеричную и восьмеричную запись IPv4, а также IPv6 (включая
 * IPv4-mapped и IPv4-compatible).
 */
export function isBlockedAddress(raw: string): boolean {
  const address = unbracket(raw.trim());
  if (address === "" || address.includes("%")) return true;
  const family = net.isIP(address);
  if (family === 4) {
    const ip = parseIpv4(address);
    return ip === null ? true : isBlockedIpv4(ip);
  }
  if (family === 6) {
    const bytes = parseIpv6(address);
    return bytes === null ? true : isBlockedIpv6(bytes);
  }
  const ipv4 = parseIpv4(address);
  if (ipv4 !== null) return isBlockedIpv4(ipv4);
  return true;
}

export function isPublicAddress(address: string): boolean {
  return !isBlockedAddress(address);
}

function isIpLiteral(hostname: string): boolean {
  const address = unbracket(hostname);
  if (net.isIP(address) !== 0) return true;
  return parseIpv4(address) !== null;
}

export function parseSafeUrl(value: string | URL, base?: string | URL, locale: Locale = "ru"): URL {
  const messages = dictionaries[locale].errors;
  let url: URL;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value, base);
  } catch {
    throw new SafeFetchError("invalid_url", messages.invalidAddress);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SafeFetchError("invalid_url", messages.onlyHttp);
  }
  if (url.username !== "" || url.password !== "") {
    throw new SafeFetchError("invalid_url", messages.credentialsNotAllowed);
  }
  if (url.hostname === "") {
    throw new SafeFetchError("invalid_url", messages.invalidAddress);
  }
  return url;
}

export type ResolvedAddress = { address: string; family: number };
export type AddressResolver = (hostname: string) => Promise<ResolvedAddress[]>;
export type AddressCheck = (address: string) => boolean;

const defaultResolver: AddressResolver = async (hostname) => {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((result) => ({ address: result.address, family: result.family }));
};

function createPinnedLookup(addresses: readonly ResolvedAddress[], locale: Locale = "ru"): LookupFunction {
  return ((hostname: string, options: dns.LookupOptions | ((...args: never[]) => void), callback?: (...args: unknown[]) => void) => {
    const cb = (typeof options === "function" ? options : callback) as (
      error: NodeJS.ErrnoException | null,
      address: string | ResolvedAddress[],
      family?: number,
    ) => void;
    const opts = typeof options === "function" || options === undefined ? {} : options;
    const family = opts.family;
    const filtered =
      family === 4 || family === 6
        ? addresses.filter((item) => item.family === family)
        : addresses;
    if (filtered.length === 0) {
      const error = new Error(
        dictionaries[locale].errors.resolveFailed(hostname),
      ) as NodeJS.ErrnoException;
      error.code = "ENOTFOUND";
      cb(error, "", 0);
      return;
    }
    if (opts.all === true) {
      cb(null, filtered.map((item) => ({ address: item.address, family: item.family })));
    } else {
      const first = filtered[0]!;
      cb(null, first.address, first.family);
    }
  }) as LookupFunction;
}

async function resolveWithDeadline(
  resolver: AddressResolver,
  hostname: string,
  deadline: number,
  totalTimeoutMs: number,
  locale: Locale = "ru",
): Promise<ResolvedAddress[]> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw timeoutError(totalTimeoutMs, locale);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      resolver(hostname),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(timeoutError(totalTimeoutMs, locale)), remaining);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type SafeRequestInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Uint8Array;
  /** Общий таймаут на всю цепочку (DNS, соединение, тело, редиректы). */
  timeoutMs?: number;
  /** Читать тело ответа (по умолчанию true). false — резолв по заголовкам. */
  readBody?: boolean;
  maxBodyBytes?: number;
  maxRedirects?: number;
  ca?: string | Buffer | Array<string | Buffer>;
  signal?: AbortSignal;
  /** Подмена DNS (тесты). */
  resolve?: AddressResolver;
  /** Подмена проверки адреса (тесты): true — адрес разрешён. */
  checkAddress?: AddressCheck;
  /** Язык человекочитаемых сообщений об ошибках; по умолчанию русский. */
  locale?: Locale;
};

export type SafeResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  certificateExpiresAt: string | null;
};

type OnceOptions = {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: string | Buffer | Uint8Array;
  deadline: number;
  totalTimeoutMs: number;
  maxBodyBytes: number;
  readBody: boolean;
  ca?: string | Buffer | Array<string | Buffer>;
  signal?: AbortSignal;
  resolver: AddressResolver;
  checkAddress: AddressCheck;
  locale: Locale;
};

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function requestOnce(options: OnceOptions): Promise<SafeResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let request: http.ClientRequest | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let certificateExpiresAt: string | null = null;

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const fail = (error: unknown) => {
      finish(() => {
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    };
    const messages = dictionaries[options.locale].errors;
    const onAbort = () => {
      const error = new Error(messages.operationCancelled);
      error.name = "AbortError";
      request?.destroy(error);
      fail(error);
    };

    const remaining = options.deadline - Date.now();
    if (remaining <= 0) {
      fail(timeoutError(options.totalTimeoutMs, options.locale));
      return;
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => {
      const error = timeoutError(options.totalTimeoutMs, options.locale);
      request?.destroy(error);
      fail(error);
    }, remaining);
    timer.unref?.();

    const captureCertificate = (socket: unknown) => {
      if (certificateExpiresAt !== null) return;
      try {
        const certificate = (socket as TLSSocket).getPeerCertificate();
        if (certificate && typeof certificate.valid_to === "string" && certificate.valid_to) {
          const time = Date.parse(certificate.valid_to);
          if (Number.isFinite(time)) certificateExpiresAt = new Date(time).toISOString();
        }
      } catch {
        // соединение закрылось — срок сертификата неизвестен
      }
    };

    void (async () => {
      try {
        const hostname = unbracket(options.url.hostname);
        let pinnedLookup: LookupFunction | undefined;
        if (isIpLiteral(hostname)) {
          if (!options.checkAddress(hostname)) throw blockedAddressError(options.locale);
        } else {
          const addresses = await resolveWithDeadline(
            options.resolver,
            options.url.hostname,
            options.deadline,
            options.totalTimeoutMs,
            options.locale,
          );
          if (settled) return;
          if (addresses.length === 0) {
            const error = new Error(
              messages.resolveFailed(options.url.hostname),
            ) as NodeJS.ErrnoException;
            error.code = "ENOTFOUND";
            throw error;
          }
          const pinned: ResolvedAddress[] = [];
          for (const entry of addresses) {
            const address = unbracket(entry.address);
            if (!options.checkAddress(address)) throw blockedAddressError(options.locale);
            pinned.push({ address, family: entry.family });
          }
          pinnedLookup = createPinnedLookup(pinned, options.locale);
        }
        if (settled) return;

        const isHttps = options.url.protocol === "https:";
        const requestOptions: https.RequestOptions = {
          method: options.method,
          agent: false,
          headers: options.headers,
          ...(pinnedLookup !== undefined ? { lookup: pinnedLookup } : {}),
        };
        if (isHttps) {
          requestOptions.rejectUnauthorized = true;
          if (options.ca !== undefined) requestOptions.ca = options.ca;
        }

        const onResponse = (response: http.IncomingMessage) => {
          if (settled) {
            response.destroy();
            return;
          }
          if (isHttps) captureCertificate(response.socket);
          const status = response.statusCode ?? 0;
          const headers = response.headers;
          const location = headers.location;
          const locationValue = Array.isArray(location) ? location[0] : location;
          if (isRedirectStatus(status) && typeof locationValue === "string" && locationValue !== "") {
            finish(() => {
              resolve({ status, headers, body: Buffer.alloc(0), certificateExpiresAt });
            });
            response.destroy();
            return;
          }

          if (!options.readBody) {
            finish(() => {
              resolve({ status, headers, body: Buffer.alloc(0), certificateExpiresAt });
            });
            response.destroy();
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;
          const finishBody = () => {
            finish(() => {
              resolve({ status, headers, body: Buffer.concat(chunks), certificateExpiresAt });
            });
          };
          response.on("data", (chunk: Buffer | string) => {
            if (settled) return;
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (total < options.maxBodyBytes) {
              const take = Math.min(buffer.length, options.maxBodyBytes - total);
              if (take > 0) {
                chunks.push(buffer.subarray(0, take));
                total += take;
              }
            }
            if (total >= options.maxBodyBytes) {
              finishBody();
              response.destroy();
            }
          });
          response.on("end", finishBody);
          response.on("error", (error) => fail(error));
          response.on("aborted", () => {
            if (!settled) fail(new Error(messages.connectionInterrupted));
          });
        };

        const mod = isHttps ? https : http;
        request = mod.request(options.url, requestOptions, onResponse);
        request.on("socket", (socket) => {
          if (!isHttps) return;
          const tlsSocket = socket as TLSSocket;
          captureCertificate(tlsSocket);
          tlsSocket.once("secureConnect", () => captureCertificate(tlsSocket));
        });
        request.on("error", (error) => fail(error));
        request.on("close", () => {
          if (!settled) fail(new Error(messages.connectionClosed));
        });
        if (options.body !== undefined) request.end(options.body);
        else request.end();
      } catch (error) {
        fail(error);
      }
    })();
  });
}

/**
 * HTTP(S)-запрос с защитой от SSRF: только http/https, без логина/пароля в
 * адресе, проверка реально подключаемого IP (резолв и закреплённый lookup),
 * повторная проверка каждого редиректа (до 5), тело до 64 КБ, общий таймаут.
 */
export async function safeRequest(
  input: string | URL,
  init: SafeRequestInit = {},
): Promise<SafeResponse> {
  const timeoutMs = init.timeoutMs ?? SAFE_FETCH_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const maxRedirects = init.maxRedirects ?? MAX_REDIRECTS;
  const maxBodyBytes = init.maxBodyBytes ?? MAX_BODY_BYTES;
  const resolver = init.resolve ?? defaultResolver;
  const checkAddress = init.checkAddress ?? isPublicAddress;
  const locale = init.locale ?? "ru";

  let url = parseSafeUrl(input, undefined, locale);
  let method = (init.method ?? "GET").toUpperCase();
  const headers = { ...(init.headers ?? {}) };
  let body = init.body;

  for (let redirects = 0; ; redirects += 1) {
    if (Date.now() >= deadline) throw timeoutError(timeoutMs, locale);
    const response = await requestOnce({
      url,
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      deadline,
      totalTimeoutMs: timeoutMs,
      maxBodyBytes,
      readBody: init.readBody ?? true,
      ...(init.ca !== undefined ? { ca: init.ca } : {}),
      ...(init.signal !== undefined ? { signal: init.signal } : {}),
      resolver,
      checkAddress,
      locale,
    });
    if (isRedirectStatus(response.status)) {
      const location = response.headers.location;
      const locationValue = Array.isArray(location) ? location[0] : location;
      if (typeof locationValue === "string" && locationValue !== "") {
        if (redirects >= maxRedirects) {
          throw new SafeFetchError(
            "too_many_redirects",
            dictionaries[locale].errors.tooManyRedirects,
          );
        }
        url = parseSafeUrl(locationValue, url, locale);
        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) && method !== "GET" && method !== "HEAD")
        ) {
          method = "GET";
          body = undefined;
          delete headers["content-type"];
          delete headers["Content-Type"];
          delete headers["content-length"];
          delete headers["Content-Length"];
        }
        continue;
      }
    }
    return response;
  }
}

function normalizeHeaders(input: HeadersInit | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (input === undefined) return headers;
  if (input instanceof Headers) {
    input.forEach((value, key) => {
      headers[key] = value;
    });
  } else if (Array.isArray(input)) {
    for (const [key, value] of input) headers[key] = value;
  } else {
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined) headers[key] = String(value);
    }
  }
  return headers;
}

export type SafeFetchExtraOptions = Pick<
  SafeRequestInit,
  | "checkAddress"
  | "resolve"
  | "timeoutMs"
  | "maxBodyBytes"
  | "maxRedirects"
  | "readBody"
  | "ca"
  | "locale"
>;

/** Fetch-совместимая обёртка над `safeRequest` для вебхуков. */
export async function safeFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  safeOptions: SafeFetchExtraOptions = {},
): Promise<Response> {
  const requestInput = typeof input === "string" || input instanceof URL ? undefined : input;
  const rawUrl =
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = (init.method ?? requestInput?.method ?? "GET").toUpperCase();
  const headers = normalizeHeaders(init.headers ?? requestInput?.headers);
  let body: string | Uint8Array | undefined;
  const rawBody = init.body;
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof rawBody === "string") body = rawBody;
    else if (rawBody instanceof Uint8Array) body = rawBody;
    else if (rawBody instanceof URLSearchParams) body = rawBody.toString();
    else {
      throw new SafeFetchError(
        "unsupported_body",
        dictionaries[safeOptions.locale ?? "ru"].errors.unsupportedBody,
      );
    }
  }
  const result = await safeRequest(rawUrl, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
    timeoutMs: safeOptions.timeoutMs ?? SAFE_FETCH_TIMEOUT_MS,
    // Вебхуку нужен только статус ответа: тело не ждём, иначе потоковый ответ
    // задерживает доставку до общего таймаута.
    readBody: safeOptions.readBody ?? false,
    ...(safeOptions.maxBodyBytes !== undefined ? { maxBodyBytes: safeOptions.maxBodyBytes } : {}),
    ...(safeOptions.maxRedirects !== undefined ? { maxRedirects: safeOptions.maxRedirects } : {}),
    ...(safeOptions.resolve !== undefined ? { resolve: safeOptions.resolve } : {}),
    ...(safeOptions.checkAddress !== undefined ? { checkAddress: safeOptions.checkAddress } : {}),
    ...(safeOptions.ca !== undefined ? { ca: safeOptions.ca } : {}),
    ...(safeOptions.locale !== undefined ? { locale: safeOptions.locale } : {}),
    ...(init.signal !== undefined && init.signal !== null ? { signal: init.signal } : {}),
  });
  const responseHeaders = new Headers();
  for (const [key, value] of Object.entries(result.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) responseHeaders.append(key, item);
    } else {
      responseHeaders.set(key, value);
    }
  }
  const noBody = result.status === 101 || result.status === 204 || result.status === 205 || result.status === 304;
  return new Response(noBody ? null : new Uint8Array(result.body), {
    status: result.status,
    headers: responseHeaders,
  });
}
