import { createHash, randomBytes } from "node:crypto";
import type { FastifyRequest, onRequestHookHandler } from "fastify";
import { getSession, type Session } from "./sessions.repo.js";

export const SESSION_COOKIE_NAME = "pult_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_MAX_AGE_SECONDS = Math.floor(SESSION_TTL_MS / 1000);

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
  const session = getSession(request.server.pultDb, hashSessionKey(key), now);
  if (!session) return null;
  // Вход живёт ровно 30 дней от создания, даже если expires_at в строке длиннее.
  const createdMs = Date.parse(session.createdAt);
  if (!Number.isFinite(createdMs) || createdMs + SESSION_TTL_MS <= now.getTime()) return null;
  return session;
};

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
  // Приём замеров авторизуется ключом сборщика (не сессионной cookie),
  // поэтому браузерного Origin у него нет.
  if (request.url === "/ingest" || request.url.startsWith("/ingest?")) {
    return;
  }
  const ownOrigin = new URL(request.server.pultConfig.publicUrl).origin;
  const origin = request.headers.origin;
  if (typeof origin !== "string" || origin !== ownOrigin) {
    return reply.code(403).send({ error: "forbidden_origin" });
  }
};

export const requireSession: onRequestHookHandler = async (request, reply) => {
  const session = await request.server.pultGetSession(request);
  if (!session || session.sub !== request.server.pultConfig.ownerSub) {
    request.pultSession = null;
    return reply.code(401).send({ error: "unauthorized" });
  }
  request.pultSession = session;
};
