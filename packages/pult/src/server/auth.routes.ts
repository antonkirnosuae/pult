import type { FastifyPluginAsync, FastifyReply } from "fastify";
import {
  clearedLoginBindCookieHeader,
  clearedSessionCookieHeader,
  createSessionKey,
  hashLoginBindValue,
  hashSessionKey,
  loginBindCookieHeader,
  loginBindCookieName,
  readCookie,
  readSessionCookie,
  sessionCookieHeader,
  SESSION_MAX_AGE_SECONDS,
  SESSION_TTL_MS,
} from "./auth.js";
import { transaction } from "./db.js";
import { createPerson, getPersonBySub, setPersonLocale } from "./hub.js";
import { localeFromAcceptLanguage } from "./localize.js";
import {
  consumeInvitation,
  getInvitationByHash,
  hashInvitationCode,
  isInvitationUsable,
} from "./invitations.repo.js";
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
  /** SHA-256 случайного значения cookie привязки входа к браузеру. */
  bindHash: string;
  /** SHA-256 кода приглашения, если вход начат по ссылке `/invite/<код>`. */
  inviteHash: string | null;
  expiresAtMs: number;
  timer?: ReturnType<typeof setTimeout>;
};

class InvitationRaceError extends Error {
  constructor() {
    super("Приглашение уже использовано");
    this.name = "InvitationRaceError";
  }
}

type CallbackQuery = {
  code?: unknown;
  state?: unknown;
  error?: unknown;
  error_description?: unknown;
};

function queryString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Первое слово имени владельца для заголовка «Илья зовёт в Пульт». */
function firstWord(name: string | null | undefined): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (trimmed.length === 0) return null;
  const word = trimmed.split(/\s+/)[0];
  return word && word.length > 0 ? word : null;
}

export const authPlugin: FastifyPluginAsync = async (auth) => {
  const config = auth.pultConfig;
  const oidc = createOidcClient(config.oidcIssuer);
  const pending = new Map<string, PendingLogin>();
  const loginAttempts = new Map<string, number[]>();
  const inviteAttempts = new Map<string, number[]>();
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

  function recentAttempts(
    store: Map<string, number[]>,
    address: string,
    nowMs: number,
  ): number[] {
    const cutoff = nowMs - LOGIN_RATE_WINDOW_MS;
    if (store.size > 1000) {
      for (const [key, stamps] of store) {
        const fresh = stamps.filter((stamp) => stamp > cutoff);
        if (fresh.length === 0) store.delete(key);
        else store.set(key, fresh);
      }
    }
    const fresh = (store.get(address) ?? []).filter((stamp) => stamp > cutoff);
    if (fresh.length === 0) store.delete(address);
    else store.set(address, fresh);
    return fresh;
  }

  function takeAttempt(store: Map<string, number[]>, address: string, nowMs: number): boolean {
    const attempts = recentAttempts(store, address, nowMs);
    if (attempts.length >= LOGIN_RATE_LIMIT_MAX) return false;
    attempts.push(nowMs);
    store.set(address, attempts);
    return true;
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
    inviteAttempts.clear();
  });

  function redirectLogin(reply: FastifyReply, why?: "wrong" | "off") {
    return reply.code(302).redirect(why ? `/login?why=${why}` : "/login");
  }

  // Старая ссылка без кода — как раньше: «Нужно приглашение».
  auth.get("/invite/", async (_request, reply) => {
    return reply.code(302).redirect("/login?why=invite");
  });

  // Статус приглашения для экрана /invite/<код>. Без входа, ничего не тратит
  // и не раскрывает разницы между использованным, отозванным, просроченным и
  // несуществующим кодом. Свой счётчик запросов, отдельный от /auth/login.
  auth.get<{ Params: { code: string } }>("/auth/invite/:code", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const nowMs = auth.pultNow().getTime();
    const address = request.ip || request.socket.remoteAddress || "unknown";
    if (!takeAttempt(inviteAttempts, address, nowMs)) {
      return tooManyRequests(reply, RATE_LIMIT_MESSAGE);
    }
    const code = queryString(request.params.code);
    if (!code) return { status: "dead" };
    const invitation = getInvitationByHash(auth.pultHub, hashInvitationCode(code));
    if (!invitation || !isInvitationUsable(invitation, auth.pultNow())) {
      return { status: "dead" };
    }
    const owner = getPersonBySub(auth.pultHub, config.ownerSub);
    return { status: "ok", inviter: firstWord(owner?.name) };
  });

  auth.get<{ Querystring: { invite?: unknown } }>("/auth/login", async (request, reply) => {
    const nowMs = auth.pultNow().getTime();
    const inviteRaw = queryString(request.query.invite);
    const inviteHash = inviteRaw ? hashInvitationCode(inviteRaw) : null;
    prunePending(nowMs);
    const address = request.ip || request.socket.remoteAddress || "unknown";
    if (!takeAttempt(loginAttempts, address, nowMs)) {
      return tooManyRequests(reply, RATE_LIMIT_MESSAGE);
    }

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
    const bindValue = randomOpaqueToken();
    const flow: PendingLogin = {
      nonce,
      codeVerifier,
      bindHash: hashLoginBindValue(bindValue),
      inviteHash,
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

    reply.header(
      "set-cookie",
      loginBindCookieHeader(loginBindCookieName(state), bindValue),
    );
    return reply.code(302).redirect(authorizeUrl.toString());
  });

  auth.get<{ Querystring: CallbackQuery }>("/auth/callback", async (request, reply) => {
    const query = request.query;
    const now = auth.pultNow();
    const state = queryString(query.state);
    const error = queryString(query.error);
    const bindCookieName = state ? loginBindCookieName(state) : null;
    const clearBindCookie = bindCookieName
      ? clearedLoginBindCookieHeader(bindCookieName)
      : null;
    // После любого callback cookie привязки этого state снимается, даже если
    // вход отклонён: повторно та же cookie больше не нужна.
    if (clearBindCookie) reply.header("set-cookie", clearBindCookie);

    let flow: PendingLogin | null = null;
    if (state) {
      const candidate = pending.get(state);
      if (candidate) {
        // Пока вход не подтверждён cookie этого же браузера, state не
        // вынимаем: чужая ссылка не должна гасить вход владельца и приглашение.
        const bindValue = readCookie(request.headers.cookie, bindCookieName!);
        if (
          !bindValue ||
          hashLoginBindValue(bindValue) !== candidate.bindHash
        ) {
          return redirectLogin(reply, "wrong");
        }
        // Забираем state до любых сетевых вызовов: даже если обмен упадёт или
        // человек отменил вход, повторно этот callback уже ничего не создаст.
        flow = takePending(state, now.getTime());
      }
    }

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

    const hub = auth.pultHub;
    const nowIso = now.toISOString();
    const displayName = claims.name ?? claims.email ?? claims.sub;
    const acceptLanguage = request.headers["accept-language"];
    const hasAcceptLanguage =
      typeof acceptLanguage === "string" && acceptLanguage.trim().length > 0;
    const browserLocale = hasAcceptLanguage
      ? localeFromAcceptLanguage(acceptLanguage)
      : null;
    let outcome:
      | { kind: "ok"; key: string }
      | { kind: "need_invite" }
      | { kind: "old_invite" };
    try {
      outcome = transaction(hub, () => {
        let person = getPersonBySub(hub, claims.sub);
        if (!person) {
          if (!flow.inviteHash) return { kind: "need_invite" as const };
          const invitation = getInvitationByHash(hub, flow.inviteHash);
          if (!invitation || !isInvitationUsable(invitation, now)) {
            return { kind: "old_invite" as const };
          }
          // Человек, приглашение и пустое пространство — одной транзакцией:
          // повторный/параллельный вход не создаст второго пространства.
          person = createPerson(hub, {
            sub: claims.sub,
            name: displayName,
            createdAt: nowIso,
          });
          if (
            !consumeInvitation(hub, {
              tokenHash: flow.inviteHash,
              sub: claims.sub,
              now,
            })
          ) {
            throw new InvitationRaceError();
          }
          auth.pultSpaces.open(person.spaceId);
        }
        if (browserLocale !== null) setPersonLocale(hub, person.sub, browserLocale);
        const key = createSessionKey();
        deleteExpiredSessions(hub, now);
        createSession(hub, {
          id: hashSessionKey(key),
          sub: claims.sub,
          name: displayName,
          createdAt: nowIso,
          expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
        });
        return { kind: "ok" as const, key };
      });
    } catch (caught) {
      if (caught instanceof InvitationRaceError) {
        return reply.code(302).redirect("/login?why=old");
      }
      throw caught;
    }

    if (outcome.kind === "need_invite") {
      return reply.code(302).redirect("/login?why=invite");
    }
    if (outcome.kind === "old_invite") {
      return reply.code(302).redirect("/login?why=old");
    }

    // Снятие cookie привязки уже выставлено в начале callback (Fastify
    // дописывает Set-Cookie), здесь добавляем только сессию.
    reply.header(
      "set-cookie",
      sessionCookieHeader(outcome.key, SESSION_MAX_AGE_SECONDS),
    );
    return reply.code(302).redirect("/");
  });

  auth.post("/auth/logout", async (request, reply) => {
    const key = readSessionCookie(request.headers.cookie);
    if (key) deleteSession(auth.pultHub, hashSessionKey(key));
    reply.header("set-cookie", clearedSessionCookieHeader());
    return reply.code(204).send();
  });

  auth.get("/auth/me", async (request, reply) => {
    const session = await request.server.pultGetSession(request);
    if (!session || !getPersonBySub(auth.pultHub, session.sub)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    return {
      name: session.name ?? session.sub,
      isOwner: session.sub === config.ownerSub,
    };
  });
};
