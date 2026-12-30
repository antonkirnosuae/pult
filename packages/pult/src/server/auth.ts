import { createHash, randomBytes } from "node:crypto";
import type { FastifyRequest, onRequestHookHandler } from "fastify";
import type { PultDb } from "./db.js";
import { getHubSession, getPersonBySub } from "./hub.js";
import { SESSION_TTL_MS, type Session } from "./sessions.repo.js";

export {
  SESSION_MAX_AGE_SECONDS,
  SESSION_TTL_MS,
} from "./sessions.repo.js";

export const SESSION_COOKIE_NAME = "pult_session";

/** Короткая cookie привязки входа к браузеру: живёт 10 минут и только под /auth. */
export const LOGIN_BIND_COOKIE_PREFIX = "pult_login_";
export const LOGIN_BIND_MAX_AGE_SECONDS = 600;

export function hashLoginBindValue(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Имя cookie зависит от state: у двух вкладок входа одного браузера разные
 * cookie под общим Path=/auth, поэтому они не перезаписывают друг друга.
 */
export function loginBindCookieName(state: string): string {
  return `${LOGIN_BIND_COOKIE_PREFIX}${hashLoginBindValue(state).slice(0, 16)}`;
}

export function loginBindCookieHeader(name: string, value: string): string {
  return `${name}=${value}; Path=/auth; Max-Age=${LOGIN_BIND_MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearedLoginBindCookieHeader(name: string): string {
  return `${name}=; Path=/auth; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`;
}

/**
 * Как приложение узнаёт сессию запроса. По умолчанию — кука `pult_session`:
 * случайный ключ, в базе лежит только его SHA-256. В Taskless проверка входа
 * не ходит, поэтому Пульт открывается и при лежащем Taskless. Тесты могут
 * подменить проверку через `buildApp({ getSession })`.
 */
export type SessionLookup = (
  request: FastifyRequest,
) => Session | null | Promise<Session | null>;

export function createSessionKey(): string {
  return randomBytes(32).toString("base64url");
}

export function hashSessionKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const cookieName = part.slice(0, index).trim();
    if (cookieName !== name) continue;
    const value = part.slice(index + 1).trim();
    return value.length > 0 ? value : null;
  }
  return null;
}

export function readSessionCookie(cookieHeader: string | undefined): string | null {
  return readCookie(cookieHeader, SESSION_COOKIE_NAME);
}

/** Сериализация куки вручную: все три атрибута обязательны по спеке. */
export function sessionCookieHeader(key: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE_NAME}=${key}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearedSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`;
}

export const defaultSessionLookup: SessionLookup = (request) => {
  const key = readSessionCookie(request.headers.cookie);
  if (!key) return null;
  const now = request.server.pultNow();
  const session = getHubSession(request.server.pultHub, hashSessionKey(key), now);
  if (!session) return null;
  // Вход живёт ровно 30 дней от создания, даже если expires_at в строке длиннее.
  const createdMs = Date.parse(session.createdAt);
  if (!Number.isFinite(createdMs) || createdMs + SESSION_TTL_MS <= now.getTime()) return null;
  return session;
};

/** База пространства из сессии. Маршруты не имеют доступа к общей базе. */
export function spaceDbOf(request: FastifyRequest): PultDb {
  const db = request.pultSpaceDb;
  if (!db) throw new Error("Нет базы пространства: requireSession не отработал");
  return db;
}

/**
 * Запросы, которые меняют данные, принимаем только со своего Origin. Это
 * дополнительный барьер к SameSite=Lax: чужой сайт не может ни создать
 * ресурс, ни разлогинить владельца. GET/HEAD/OPTIONS не проверяем.
 */
export const requireSameOrigin: onRequestHookHandler = async (request, reply) => {
  const method = request.method.toUpperCase();
  if (method !== "POST" && method !== "PUT" && method !== "PATCH" && method !== "DELETE") {
    return;
  }
  // Приём замеров и оплат авторизуется ключом сборщика (не сессионной
  // cookie), поэтому браузерного Origin у него нет.
  if (
    request.url === "/ingest" ||
    request.url.startsWith("/ingest?") ||
    request.url === "/ingest/payment" ||
    request.url.startsWith("/ingest/payment?") ||
    request.url === "/ingest/balance" ||
    request.url.startsWith("/ingest/balance?")
  ) {
    return;
  }
  const ownOrigin = new URL(request.server.pultConfig.publicUrl).origin;
  const origin = request.headers.origin;
  // MCP-клиенты (Claude Code, Codex, Cursor) ходят без браузерного Origin и
  // авторизуются Bearer-ключом. Отсутствие Origin разрешаем, но чужой Origin
  // по-прежнему отклоняем.
  if (request.url === "/mcp" || request.url.startsWith("/mcp?")) {
    if (origin !== undefined && origin !== ownOrigin) {
      return reply.code(403).send({ error: "forbidden_origin" });
    }
    return;
  }
  if (typeof origin !== "string" || origin !== ownOrigin) {
    return reply.code(403).send({ error: "forbidden_origin" });
  }
};

export const requireSession: onRequestHookHandler = async (request, reply) => {
  const session = await request.server.pultGetSession(request);
  const person = session
    ? getPersonBySub(request.server.pultHub, session.sub)
    : null;
  if (!session || !person) {
    request.pultSession = null;
    request.pultSpaceDb = null;
    return reply.code(401).send({ error: "unauthorized" });
  }
  request.pultSession = session;
  try {
    request.pultSpaceDb = request.server.pultSpaces.open(person.spaceId);
  } catch (error) {
    request.pultSpaceDb = null;
    request.log.error({ err: error }, "Не удалось открыть пространство человека");
    return reply.code(500).send({ error: "space_unavailable" });
  }
};
