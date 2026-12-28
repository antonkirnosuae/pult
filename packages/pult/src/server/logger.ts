import type { FastifyServerOptions } from "fastify";

export type PultFastifyLogger = NonNullable<FastifyServerOptions["logger"]>;

export type PultLoggerOption =
  | boolean
  | {
      level?: string;
      stream?: NodeJS.WritableStream;
      [key: string]: unknown;
    };

/** Путь запроса без строки запроса: ключи в query в журнал не попадают. */
export function stripQueryString(url: string): string {
  const index = url.indexOf("?");
  return index === -1 ? url : url.slice(0, index);
}

/** Код приглашения в пути запроса не пишем: `/invite/<код>` и `/auth/invite/<код>`. */
export function maskInviteCodePath(url: string): string {
  const path = stripQueryString(url);
  return path.replace(/^(\/auth\/invite|\/invite)\/[^/]+/, "$1/:code");
}

/** Вырезать известные секреты (адрес вебхука, пароли, токены) из текста. */
export function redactSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[],
): string {
  let result = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) result = result.split(secret).join("[секрет]");
  }
  return result;
}

type RequestLike = { method?: unknown; url?: unknown };
type ResponseLike = { statusCode?: unknown };
type ErrorLike = { name?: unknown; message?: unknown; stack?: unknown };

/**
 * Логгер Пульта: только уровень error, и только метод, путь без query,
 * сообщение и стек. Заголовки, тело запроса, ключи сборщика, cookie и адрес
 * вебхука в журнал не попадают: у pino нет доступа к сырому запросу, а
 * сообщение/стек ошибки дополнительно очищаются от известных секретов.
 */
export function createPultLoggerOptions(
  secrets: readonly (string | null | undefined)[] = [],
): PultFastifyLogger {
  const clean = (value: unknown): string =>
    redactSecrets(typeof value === "string" ? value : String(value), secrets);

  const serializers = {
    req(req: RequestLike) {
      const method = typeof req?.method === "string" ? req.method : "";
      const url = typeof req?.url === "string" ? req.url : "";
      return { method, url: maskInviteCodePath(url) };
    },
    res(res: ResponseLike) {
      return { statusCode: res?.statusCode };
    },
    err(error: unknown) {
      if (error instanceof Error) {
        return {
          type: clean(error.name),
          message: clean(error.message),
          stack: clean(error.stack ?? ""),
        };
      }
      if (error !== null && typeof error === "object") {
        const obj = error as ErrorLike;
        return {
          type: clean(obj.name ?? "Error"),
          message: clean(obj.message ?? ""),
          stack: clean(obj.stack ?? ""),
        };
      }
      return { type: "Error", message: clean(error), stack: "" };
    },
  };

  const cleanArg = (arg: unknown): unknown => {
    if (typeof arg === "string") return clean(arg);
    if (arg instanceof Error) return arg;
    if (arg !== null && typeof arg === "object" && !Array.isArray(arg)) {
      // Fastify может передать сообщение/поля ошибки в merge-объекте; чистим
      // строковые значения верхнего уровня, чтобы секрет не ушёл в `msg`.
      let changed = false;
      const copy: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(arg)) {
        if (typeof value === "string") {
          const next = clean(value);
          if (next !== value) changed = true;
          copy[key] = next;
        } else {
          copy[key] = value;
        }
      }
      return changed ? copy : arg;
    }
    return arg;
  };

  return {
    level: "error",
    serializers,
    hooks: {
      logMethod(inputArgs: unknown[], method: (...args: unknown[]) => unknown) {
        return method.apply(this, inputArgs.map(cleanArg));
      },
    },
  } as PultFastifyLogger;
}

export function resolvePultLogger(
  option: PultLoggerOption | undefined,
  secrets: readonly (string | null | undefined)[] = [],
): PultFastifyLogger {
  if (!option) return false;
  const base = createPultLoggerOptions(secrets) as {
    level: string;
    serializers: Record<string, unknown>;
  };
  if (option === true) return base as PultFastifyLogger;
  const { serializers: _ignored, ...rest } = option;
  return {
    ...base,
    ...rest,
    level: "error",
    serializers: base.serializers,
  } as PultFastifyLogger;
}
