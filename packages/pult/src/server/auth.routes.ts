import type { FastifyPluginAsync, FastifyReply } from "fastify";
import {
  clearedSessionCookieHeader,
  createSessionKey,
  hashSessionKey,
  readSessionCookie,
  sessionCookieHeader,
  SESSION_MAX_AGE_SECONDS,
  SESSION_TTL_MS,
} from "./auth.js";
import {
  createOidcClient,
  OidcTokenError,
  OidcUnavailableError,
  pkceChallenge,
  randomOpaqueToken,
} from "./oidc.js";
import { createSession, deleteExpiredSessions, deleteSession } from "./sessions.repo.js";

/** Живёт 10 минут и сгорает при первом же callback (в том числе отмене). */
export const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;
export const LOGIN_RATE_LIMIT_MAX = 10;
export const LOGIN_RATE_WINDOW_MS = 60 * 1000;
export const MAX_PENDING_LOGINS = 200;

type PendingLogin = {
  nonce: string;
  codeVerifier: string;
  expiresAtMs: number;
  timer?: ReturnType<typeof setTimeout>;
};

type CallbackQuery = {
  code?: unknown;
  state?: unknown;
  error?: unknown;
  error_description?: unknown;
};

function queryString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export const authPlugin: FastifyPluginAsync = async (auth) => {
  const config = auth.pultConfig;
  const oidc = createOidcClient(config.oidcIssuer);
  const pending = new Map<string, PendingLogin>();
  const loginAttempts = new Map<string, number[]>();
  const redirectUri = new URL("/auth/callback", config.publicUrl).toString();

  function prunePending(nowMs: number): void {
    for (const [state, flow] of pending) {
      if (flow.expiresAtMs <= nowMs) {
        if (flow.timer !== undefined) clearTimeout(flow.timer);
        pending.delete(state);
      }
    }
  }

  /** Синхронно вынимаем state из map: повторный/параллельный callback его не найдёт. */
  function takePending(state: string, nowMs: number): PendingLogin | null {
    const flow = pending.get(state);
    if (flow) {
      if (flow.timer !== undefined) clearTimeout(flow.timer);
      pending.delete(state);
    }
    if (!flow || flow.expiresAtMs <= nowMs) return null;
    return flow;
  }

  function recentAttempts(address: string, nowMs: number): number[] {
    const cutoff = nowMs - LOGIN_RATE_WINDOW_MS;
    if (loginAttempts.size > 1000) {
      for (const [key, stamps] of loginAttempts) {
        const fresh = stamps.filter((stamp) => stamp > cutoff);
        if (fresh.length === 0) loginAttempts.delete(key);
        else loginAttempts.set(key, fresh);
      }
    }
    const fresh = (loginAttempts.get(address) ?? []).filter((stamp) => stamp > cutoff);
    if (fresh.length === 0) loginAttempts.delete(address);
    else loginAttempts.set(address, fresh);
    return fresh;
  }

  function tooManyRequests(reply: FastifyReply, message: string) {
    return reply
      .code(429)
      .header("retry-after", "60")
      .send({ error: "too_many_requests", message });
  }

  const RATE_LIMIT_MESSAGE =
    "Слишком много запросов на вход. Попробуйте снова через минуту.";

  /** Предел памяти: при 200 входах вытесняем самый старый, а не отказываем новому. */
  function evictOldestPending(): void {
    const oldest = pending.keys().next();
    if (oldest.done) return;
    const flow = pending.get(oldest.value);
    if (flow?.timer !== undefined) clearTimeout(flow.timer);
    pending.delete(oldest.value);
  }

  auth.addHook("onClose", async () => {
    for (const flow of pending.values()) {
      if (flow.timer !== undefined) clearTimeout(flow.timer);
    }
    pending.clear();
    loginAttempts.clear();
  });

  function redirectLogin(reply: FastifyReply, why?: "wrong" | "off") {
    return reply.code(302).redirect(why ? `/login?why=${why}` : "/login");
  }

  auth.get("/auth/login", async (request, reply) => {
    const nowMs = auth.pultNow().getTime();
    prunePending(nowMs);
    const address = request.ip || request.socket.remoteAddress || "unknown";
    const attempts = recentAttempts(address, nowMs);
    if (attempts.length >= LOGIN_RATE_LIMIT_MAX) {
      return tooManyRequests(reply, RATE_LIMIT_MESSAGE);
    }
    attempts.push(nowMs);
    loginAttempts.set(address, attempts);

    let endpoints;
    try {
      endpoints = await oidc.discover({ refresh: true });
    } catch {
      return redirectLogin(reply, "off");
    }

    let authorizeUrl: URL;
    try {
      authorizeUrl = new URL(endpoints.authorizationEndpoint);
    } catch {
      return redirectLogin(reply, "off");
    }

    const afterMs = auth.pultNow().getTime();
    prunePending(afterMs);
    while (pending.size >= MAX_PENDING_LOGINS) evictOldestPending();

    const state = randomOpaqueToken();
    const nonce = randomOpaqueToken();
    const codeVerifier = randomOpaqueToken(48);
    const flow: PendingLogin = {
      nonce,
      codeVerifier,
      expiresAtMs: afterMs + PENDING_LOGIN_TTL_MS,
    };
    const timer = setTimeout(() => {
      if (pending.get(state) === flow) pending.delete(state);
    }, PENDING_LOGIN_TTL_MS);
    if (typeof timer.unref === "function") timer.unref();
    flow.timer = timer;
    pending.set(state, flow);

    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", config.oidcClientId);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("scope", "openid profile email");
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("nonce", nonce);
    authorizeUrl.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
    authorizeUrl.searchParams.set("code_challenge_method", "S256");

    return reply.code(302).redirect(authorizeUrl.toString());
  });

  auth.get<{ Querystring: CallbackQuery }>("/auth/callback", async (request, reply) => {
    const query = request.query;
    const now = auth.pultNow();
    const state = queryString(query.state);
    const error = queryString(query.error);
    // Забираем state до любых сетевых вызовов: даже если обмен упадёт или
    // человек отменил вход, повторно этот callback уже ничего не создаст.
    const flow = state ? takePending(state, now.getTime()) : null;

    if (error) {
      if (error === "access_denied") return redirectLogin(reply);
      return redirectLogin(reply, "off");
    }

    const code = queryString(query.code);
    if (!code || !state || !flow) return redirectLogin(reply, "wrong");

    let idToken: string;
    try {
      const exchanged = await oidc.exchangeCode({
        code,
        redirectUri,
        codeVerifier: flow.codeVerifier,
        clientId: config.oidcClientId,
        clientSecret: config.oidcClientSecret,
      });
      idToken = exchanged.idToken;
    } catch (caught) {
      if (caught instanceof OidcUnavailableError) return redirectLogin(reply, "off");
      if (caught instanceof OidcTokenError) return redirectLogin(reply, "wrong");
      return redirectLogin(reply, "off");
    }

    let claims;
    try {
      claims = await oidc.verifyIdToken({
        idToken,
        clientId: config.oidcClientId,
        nonce: flow.nonce,
        now,
      });
    } catch (caught) {
      if (caught instanceof OidcUnavailableError) return redirectLogin(reply, "off");
      return redirectLogin(reply, "wrong");
    }

    if (claims.sub !== config.ownerSub) {
      return redirectLogin(reply, "wrong");
    }

    const key = createSessionKey();
    deleteExpiredSessions(auth.pultDb, now);
    createSession(auth.pultDb, {
      id: hashSessionKey(key),
      sub: claims.sub,
      name: claims.name ?? claims.email ?? claims.sub,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
    });

    reply.header("set-cookie", sessionCookieHeader(key, SESSION_MAX_AGE_SECONDS));
    return reply.code(302).redirect("/");
  });

  auth.post("/auth/logout", async (request, reply) => {
    const key = readSessionCookie(request.headers.cookie);
    if (key) deleteSession(auth.pultDb, hashSessionKey(key));
    reply.header("set-cookie", clearedSessionCookieHeader());
    return reply.code(204).send();
  });

  auth.get("/auth/me", async (request, reply) => {
    const session = await request.server.pultGetSession(request);
    if (!session || session.sub !== config.ownerSub) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    return { name: session.name ?? session.sub };
  });
};
