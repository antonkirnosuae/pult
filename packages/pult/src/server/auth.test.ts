import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { buildApp, openDb, type PultConfig } from "./app.js";
import { LOGIN_BIND_COOKIE_PREFIX } from "./auth.js";
import {
  consumeInvitation,
  createInvitation,
  INVITE_TTL_MS,
  revokeInvitation,
} from "./invitations.repo.js";
import { getPersonBySub } from "./hub.js";
import { pkceChallenge } from "./oidc.js";
import type { PultDb } from "./db.js";
import { listResources } from "./resources.repo.js";
import { createSession } from "./sessions.repo.js";

const OWNER_SUB = "owner-sub";
const CLIENT_ID = "tl_pult";
const CLIENT_SECRET = "tlsec_pult_secret";
const ORIGIN = "http://127.0.0.1:3030";
const NOW_MS = Date.parse("2026-11-18T10:00:00.000Z");
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const KEY_ID = "test-signing-key";
const API_PREFIX = "/api";

const apps: Array<{ close(): Promise<unknown> }> = [];
const providers: FakeProvider[] = [];

type TokenOverrides = {
  sub?: string | null;
  nonce?: string | null;
  name?: string | null;
  email?: string | null;
  iss?: string | null;
  aud?: string | null;
  exp?: number;
  includeExp?: boolean;
  foreign?: boolean;
  kid?: string;
};

type ProviderRequest = {
  method: string;
  path: string;
  body: string;
};

type FakeProvider = {
  issuer: string;
  requests: ProviderRequest[];
  tokenRequests(): URLSearchParams[];
  setNextToken(idToken: string): void;
  setNextTokenFor(code: string, idToken: string): void;
  setTokenRaw(status: number, rawBody: string): void;
  setJwksStatus(status: number): void;
  setDiscoveryStatus(status: number): void;
  setDiscoveryIssuer(issuer: string): void;
  setDiscoveryPatch(patch: Record<string, unknown>): void;
  signToken(overrides?: TokenOverrides): Promise<string>;
  close(): Promise<void>;
};

async function startProvider(): Promise<FakeProvider> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const { privateKey: foreignPrivateKey } = await generateKeyPair("RS256");
  const publicJwk = {
    ...(await exportJWK(publicKey)),
    kid: KEY_ID,
    alg: "RS256",
    use: "sig",
  };

  let baseUrl = "";
  let tokenStatus = 200;
  let tokenRaw: string | null = null;
  let nextIdToken = "";
  const idTokensByCode = new Map<string, string>();
  let jwksStatus = 200;
  let discoveryStatus = 200;
  let discoveryIssuer: string | null = null;
  let discoveryPatch: Record<string, unknown> = {};
  let closed = false;
  const requests: ProviderRequest[] = [];

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
    const path = url.pathname;
    requests.push({ method: req.method ?? "", path, body });

    if (path === `${API_PREFIX}/.well-known/openid-configuration`) {
      res.writeHead(discoveryStatus, { "content-type": "application/json" });
      if (discoveryStatus !== 200) {
        res.end("{}");
        return;
      }
      res.end(
        JSON.stringify({
          issuer: discoveryIssuer ?? issuerUrl(),
          authorization_endpoint: `${issuerUrl()}/oauth/authorize`,
          token_endpoint: `${issuerUrl()}/oauth/token`,
          jwks_uri: `${issuerUrl()}/oauth/jwks`,
          ...discoveryPatch,
        }),
      );
      return;
    }

    if (path === `${API_PREFIX}/oauth/jwks`) {
      res.writeHead(jwksStatus, { "content-type": "application/json" });
      if (jwksStatus !== 200) {
        res.end("{}");
        return;
      }
      res.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }

    if (path === `${API_PREFIX}/oauth/token`) {
      const code = new URLSearchParams(body).get("code") ?? "";
      const codeToken = idTokensByCode.get(code);
      if (codeToken !== undefined) idTokensByCode.delete(code);
      res.writeHead(tokenStatus, { "content-type": "application/json" });
      res.end(
        tokenRaw ??
          JSON.stringify({
            access_token: "secret-access-token",
            refresh_token: "secret-refresh-token",
            token_type: "Bearer",
            expires_in: 3600,
            id_token: codeToken ?? nextIdToken,
          }),
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  }

  function issuerUrl(): string {
    return `${baseUrl}${API_PREFIX}`;
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;

  const provider: FakeProvider = {
    issuer: issuerUrl(),
    requests,
    tokenRequests() {
      return requests
        .filter((request) => request.path === `${API_PREFIX}/oauth/token`)
        .map((request) => new URLSearchParams(request.body));
    },
    setNextToken(idToken) {
      tokenStatus = 200;
      tokenRaw = null;
      nextIdToken = idToken;
    },
    setNextTokenFor(code, idToken) {
      tokenStatus = 200;
      tokenRaw = null;
      idTokensByCode.set(code, idToken);
    },
    setTokenRaw(status, rawBody) {
      tokenStatus = status;
      tokenRaw = rawBody;
    },
    setJwksStatus(status) {
      jwksStatus = status;
    },
    setDiscoveryStatus(status) {
      discoveryStatus = status;
    },
    setDiscoveryIssuer(issuer) {
      discoveryIssuer = issuer;
    },
    setDiscoveryPatch(patch) {
      discoveryPatch = patch;
    },
    async signToken(overrides = {}) {
      const payload: Record<string, unknown> = {};
      if (overrides.sub !== null) payload.sub = overrides.sub ?? OWNER_SUB;
      if (overrides.nonce !== null && overrides.nonce !== undefined) {
        payload.nonce = overrides.nonce;
      }
      if (overrides.name !== null) payload.name = overrides.name ?? "Илья";
      if (overrides.email !== null) payload.email = overrides.email ?? "owner@example.com";
      const jwt = new SignJWT(payload)
        .setProtectedHeader({ alg: "RS256", kid: overrides.kid ?? KEY_ID })
        .setIssuedAt(Math.floor(NOW_MS / 1000));
      if (overrides.iss !== null) jwt.setIssuer(overrides.iss ?? provider.issuer);
      if (overrides.aud !== null) jwt.setAudience(overrides.aud ?? CLIENT_ID);
      if (overrides.includeExp !== false) {
        jwt.setExpirationTime(overrides.exp ?? Math.floor(NOW_MS / 1000) + 3600);
      }
      const key = overrides.foreign ? foreignPrivateKey : privateKey;
      return jwt.sign(key);
    },
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  providers.push(provider);
  return provider;
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => {});
  for (const provider of providers.splice(0)) await provider.close();
});

type TestClock = {
  now(): Date;
  advance(ms: number): void;
};

function createClock(): TestClock {
  let current = NOW_MS;
  return {
    now: () => new Date(current),
    advance(ms: number) {
      current += ms;
    },
  };
}

async function makeApp(options: {
  issuer?: string;
  clock?: TestClock;
  db?: ReturnType<typeof openDb>;
  config?: Partial<PultConfig>;
} = {}) {
  const db = options.db ?? openDb(":memory:");
  const clock = options.clock ?? createClock();
  const app = await buildApp({
    db,
    config: {
      version: "0.1.0",
      webDir: join(tmpdir(), "pult-auth-no-web"),
      ownerSub: OWNER_SUB,
      oidcIssuer: options.issuer ?? "https://taskless.ru/api",
      oidcClientId: CLIENT_ID,
      oidcClientSecret: CLIENT_SECRET,
      publicUrl: ORIGIN,
      ...options.config,
    },
    now: () => clock.now(),
  });
  await app.ready();
  apps.push(app);
  return { app, db, hub: app.pultHub, spaces: app.pultSpaces, clock };
}

function setCookies(headers: Record<string, unknown>): string[] {
  const raw = headers["set-cookie"];
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string") return [raw];
  return [];
}

function sessionSetCookie(response: { headers: Record<string, unknown> }): string {
  const found = setCookies(response.headers).find((value) => value.startsWith("pult_session="));
  if (!found) throw new Error("В ответе нет Set-Cookie pult_session");
  return found;
}

function sessionKey(response: { headers: Record<string, unknown> }): string {
  const header = sessionSetCookie(response);
  const pair = header.split(";")[0]!;
  return pair.slice("pult_session=".length);
}

function cookieHeader(key: string): string {
  return `pult_session=${key}`;
}

function sessionCookies(response: { headers: Record<string, unknown> }): string[] {
  return setCookies(response.headers).filter((value) => value.startsWith("pult_session="));
}

function loginBindSetCookie(response: { headers: Record<string, unknown> }): string {
  const found = setCookies(response.headers).find((value) =>
    value.startsWith(LOGIN_BIND_COOKIE_PREFIX),
  );
  if (!found) throw new Error("В ответе нет Set-Cookie привязки входа");
  return found;
}

function loginBindCookiePair(response: { headers: Record<string, unknown> }): string {
  return loginBindSetCookie(response).split(";")[0]!;
}

function sessionCount(hub: PultDb): number {
  const row = hub.raw.prepare("SELECT COUNT(*) AS count FROM sessions").get() as { count: number };
  return Number(row.count);
}

async function startLogin(
  app: Awaited<ReturnType<typeof makeApp>>["app"],
  url = "/auth/login",
) {
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode).toBe(302);
  const location = new URL(String(response.headers.location));
  const state = location.searchParams.get("state");
  const nonce = location.searchParams.get("nonce");
  const challenge = location.searchParams.get("code_challenge");
  expect(state).toBeTruthy();
  expect(nonce).toBeTruthy();
  expect(challenge).toBeTruthy();
  const bindCookie = loginBindCookiePair(response);
  return { response, location, state: state!, nonce: nonce!, challenge: challenge!, bindCookie };
}

async function callback(
  app: Awaited<ReturnType<typeof makeApp>>["app"],
  input: { code?: string | null; state?: string | null; error?: string; cookie?: string | null },
) {
  const params = new URLSearchParams();
  if (input.code !== undefined && input.code !== null) params.set("code", input.code);
  if (input.state !== undefined && input.state !== null) params.set("state", input.state);
  if (input.error !== undefined) params.set("error", input.error);
  const headers: Record<string, string> = {};
  if (input.cookie) headers.cookie = input.cookie;
  return app.inject({
    method: "GET",
    url: `/auth/callback?${params.toString()}`,
    headers,
  });
}

async function loginSuccess(
  app: Awaited<ReturnType<typeof makeApp>>["app"],
  provider: FakeProvider,
  overrides: TokenOverrides = {},
  code = "code-1",
) {
  const started = await startLogin(app);
  const idToken = await provider.signToken({ nonce: started.nonce, ...overrides });
  provider.setNextToken(idToken);
  const response = await callback(app, {
    code,
    state: started.state,
    cookie: started.bindCookie,
  });
  return { started, response, idToken };
}

describe("server/auth: OIDC вход через Taskless", () => {
  it("успешный вход: discovery, PKCE S256, client_id в теле token, сессия 30 дней с хешем ключа, кука и /auth/me", async () => {
    const provider = await startProvider();
    const { app, hub } = await makeApp({ issuer: provider.issuer });

    const { started, response, idToken } = await loginSuccess(app, provider);

    expect(started.location.origin + started.location.pathname).toBe(
      `${provider.issuer}/oauth/authorize`,
    );
    expect(started.location.searchParams.get("response_type")).toBe("code");
    expect(started.location.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(started.location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(started.location.searchParams.get("scope")).toBe("openid profile email");
    expect(started.location.searchParams.get("scope")).not.toContain("taskless:full");
    expect(started.location.searchParams.get("code_challenge_method")).toBe("S256");

    const tokenRequests = provider.tokenRequests();
    expect(tokenRequests).toHaveLength(1);
    const body = tokenRequests[0]!;
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("code-1");
    expect(body.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(body.get("client_id")).toBe(CLIENT_ID);
    expect(body.get("client_secret")).toBe(CLIENT_SECRET);
    expect(body.get("code_verifier")).toBeTruthy();
    expect(pkceChallenge(body.get("code_verifier")!)).toBe(started.challenge);

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("/");
    const cookie = sessionSetCookie(response);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain(`Max-Age=${SESSION_TTL_MS / 1000}`);

    const key = sessionKey(response);
    expect(key.length).toBeGreaterThanOrEqual(40);
    const rows = hub.raw.prepare("SELECT * FROM sessions").all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(createHash("sha256").update(key, "utf8").digest("hex"));
    expect(rows[0]!.id).not.toBe(key);
    expect(rows[0]!.sub).toBe(OWNER_SUB);
    expect(rows[0]!.name).toBe("Илья");
    expect(rows[0]!.created_at).toBe(new Date(NOW_MS).toISOString());
    expect(rows[0]!.expires_at).toBe(new Date(NOW_MS + SESSION_TTL_MS).toISOString());
    // Токены Taskless после проверки не нужны и никуда не пишутся.
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain("secret-access-token");
    expect(dump).not.toContain("secret-refresh-token");
    expect(dump).not.toContain(idToken);

    const me = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: cookieHeader(key) },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ name: "Илья", isOwner: true });

    const state = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: cookieHeader(key) },
    });
    expect(state.statusCode).toBe(200);

    expect(provider.requests.some((r) => r.path === `${API_PREFIX}/.well-known/openid-configuration`)).toBe(true);
    expect(provider.requests.some((r) => r.path === `${API_PREFIX}/oauth/jwks`)).toBe(true);
  });

  it("при входе сохраняет язык браузера в hub рядом с человеком; последний вход главнее", async () => {
    const provider = await startProvider();
    const { app, hub } = await makeApp({ issuer: provider.issuer });

    const loginWithLanguage = async (acceptLanguage?: string): Promise<void> => {
      const started = await startLogin(app);
      provider.setNextToken(await provider.signToken({ nonce: started.nonce }));
      const params = new URLSearchParams({
        code: "code-locale",
        state: started.state,
      });
      const headers: Record<string, string> = { cookie: started.bindCookie };
      if (acceptLanguage !== undefined) headers["accept-language"] = acceptLanguage;
      const response = await app.inject({
        method: "GET",
        url: `/auth/callback?${params.toString()}`,
        headers,
      });
      expect(response.statusCode).toBe(302);
    };

    await loginWithLanguage("en-US,en;q=0.9");
    expect(getPersonBySub(hub, OWNER_SUB)?.locale).toBe("en");

    await loginWithLanguage("ru-RU,ru;q=0.9,en;q=0.8");
    expect(getPersonBySub(hub, OWNER_SUB)?.locale).toBe("ru");

    // Вход без Accept-Language не стирает уже записанный язык.
    await loginWithLanguage();
    expect(getPersonBySub(hub, OWNER_SUB)?.locale).toBe("ru");

    await loginWithLanguage("ru;q=0, en;q=0.9");
    expect(getPersonBySub(hub, OWNER_SUB)?.locale).toBe("en");
  });

  it("поддельный издатель: чужой sub, state, nonce, aud, iss, истёкший id_token и чужая подпись отклоняются без входа", async () => {
    const provider = await startProvider();
    const { app, hub } = await makeApp({ issuer: provider.issuer });

    const cases: Array<{
      name: string;
      run: (nonce: string, state: string) => Promise<{
        token: string;
        callbackState: string;
        expectTokenCall?: boolean;
      }>;
      location: string;
    }> = [
      {
        name: "чужой sub без приглашения",
        location: "/login?why=invite",
        run: async (nonce, state) => ({
          token: await provider.signToken({ nonce, sub: "another-person" }),
          callbackState: state,
        }),
      },
      {
        name: "неверный state",
        location: "/login?why=wrong",
        run: async (nonce) => ({
          token: await provider.signToken({ nonce }),
          callbackState: "foreign-state",
          expectTokenCall: false,
        }),
      },
      {
        name: "неверный nonce",
        location: "/login?why=wrong",
        run: async (_nonce, state) => ({
          token: await provider.signToken({ nonce: "wrong-nonce" }),
          callbackState: state,
        }),
      },
      {
        name: "чужой aud",
        location: "/login?why=wrong",
        run: async (nonce, state) => ({
          token: await provider.signToken({ nonce, aud: "another-client" }),
          callbackState: state,
        }),
      },
      {
        name: "чужой издатель (iss)",
        location: "/login?why=wrong",
        run: async (nonce, state) => ({
          token: await provider.signToken({ nonce, iss: "https://evil.example/api" }),
          callbackState: state,
        }),
      },
      {
        name: "истёкший id_token",
        location: "/login?why=wrong",
        run: async (nonce, state) => ({
          token: await provider.signToken({
            nonce,
            exp: Math.floor(NOW_MS / 1000) - 60,
          }),
          callbackState: state,
        }),
      },
      {
        name: "чужая подпись",
        location: "/login?why=wrong",
        run: async (nonce, state) => ({
          token: await provider.signToken({ nonce, foreign: true }),
          callbackState: state,
        }),
      },
      {
        name: "id_token без срока действия",
        location: "/login?why=wrong",
        run: async (nonce, state) => ({
          token: await provider.signToken({ nonce, includeExp: false }),
          callbackState: state,
        }),
      },
    ];

    for (const testCase of cases) {
      const started = await startLogin(app);
      const prepared = await testCase.run(started.nonce, started.state);
      provider.setNextToken(prepared.token);
      const beforeTokenCalls = provider.tokenRequests().length;
      const response = await callback(app, {
        code: "code-bad",
        state: prepared.callbackState,
        cookie: started.bindCookie,
      });
      expect(response.statusCode, testCase.name).toBe(302);
      expect(response.headers.location, testCase.name).toBe(testCase.location);
      expect(sessionCookies(response), testCase.name).toEqual([]);
      expect(sessionCount(hub), testCase.name).toBe(0);
      if (prepared.expectTokenCall === false) {
        expect(provider.tokenRequests().length, testCase.name).toBe(beforeTokenCalls);
      }
    }
  });

  it("издатель недоступен, кука действующая: /api/state отвечает 200, вход в Taskless не ходит", async () => {
    const provider = await startProvider();
    const { app, hub } = await makeApp({ issuer: provider.issuer });
    const { response } = await loginSuccess(app, provider);
    const key = sessionKey(response);
    const requestsBefore = provider.requests.length;

    await provider.close();

    const state = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: cookieHeader(key) },
    });
    expect(state.statusCode).toBe(200);
    const me = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: cookieHeader(key) },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ name: "Илья", isOwner: true });
    // Никаких запросов в Taskless при проверке сессии.
    expect(provider.requests.length).toBe(requestsBefore);
    expect(sessionCount(hub)).toBe(1);

    // А новый вход при лежащем Taskless не начинается, даже если discovery
    // уже был закэширован предыдущим входом.
    const relogin = await app.inject({ method: "GET", url: "/auth/login" });
    expect(relogin.statusCode).toBe(302);
    expect(relogin.headers.location).toBe("/login?why=off");
  });

  it("выход удаляет вход из базы, старая кука даёт 401; вход старше 30 дней тоже 401", async () => {
    const provider = await startProvider();
    const clock = createClock();
    const { app, hub } = await makeApp({ issuer: provider.issuer, clock });

    const first = await loginSuccess(app, provider, {}, "code-1");
    const oldKey = sessionKey(first.response);
    expect(sessionCount(hub)).toBe(1);

    const logout = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { origin: ORIGIN, cookie: cookieHeader(oldKey) },
    });
    expect(logout.statusCode).toBe(204);
    const cleared = sessionSetCookie(logout);
    expect(cleared).toContain("Max-Age=0");
    expect(cleared).toContain("HttpOnly");
    expect(cleared).toContain("Secure");
    expect(cleared).toContain("SameSite=Lax");
    expect(sessionCount(hub)).toBe(0);

    const afterLogout = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: cookieHeader(oldKey) },
    });
    expect(afterLogout.statusCode).toBe(401);
    const meAfterLogout = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: cookieHeader(oldKey) },
    });
    expect(meAfterLogout.statusCode).toBe(401);

    // Повторный logout без входа не падает.
    const again = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { origin: ORIGIN, cookie: cookieHeader(oldKey) },
    });
    expect(again.statusCode).toBe(204);

    const second = await loginSuccess(app, provider, {}, "code-2");
    const liveKey = sessionKey(second.response);
    clock.advance(SESSION_TTL_MS - 1000);
    const beforeExpiry = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: cookieHeader(liveKey) },
    });
    expect(beforeExpiry.statusCode).toBe(200);

    clock.advance(1000);
    const expired = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: cookieHeader(liveKey) },
    });
    expect(expired.statusCode).toBe(401);
    const expiredMe = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: cookieHeader(liveKey) },
    });
    expect(expiredMe.statusCode).toBe(401);

    const insertRow = hub.raw.prepare(
      "INSERT INTO sessions (id, sub, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    );
    const staleKey = "old-session-key";
    const oldInsert = insertRow.run(
      createHash("sha256").update(staleKey, "utf8").digest("hex"),
      OWNER_SUB,
      "Старый",
      new Date(NOW_MS - 40 * 24 * 60 * 60 * 1000).toISOString(),
      new Date(NOW_MS - 10 * 24 * 60 * 60 * 1000).toISOString(),
    );
    expect(Number(oldInsert.changes)).toBe(1);
    const oldSession = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: cookieHeader(staleKey) },
    });
    expect(oldSession.statusCode).toBe(401);

    // Строка, у которой created_at старше 30 дней, но expires_at ещё в будущем:
    // максимальный срок входа всё равно не даёт ею воспользоваться.
    const tooOldKey = "too-old-session-key";
    const nowMs = clock.now().getTime();
    insertRow.run(
      createHash("sha256").update(tooOldKey, "utf8").digest("hex"),
      OWNER_SUB,
      "Старый, но не истёкший",
      new Date(nowMs - 31 * 24 * 60 * 60 * 1000).toISOString(),
      new Date(nowMs + 24 * 60 * 60 * 1000).toISOString(),
    );
    const tooOld = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: cookieHeader(tooOldKey) },
    });
    expect(tooOld.statusCode).toBe(401);
  });

  it("POST с чужим (и пустым) Origin получает 403 и данные не меняются; свой Origin проходит", async () => {
    const provider = await startProvider();
    const { app, db, hub } = await makeApp({ issuer: provider.issuer });
    const { response } = await loginSuccess(app, provider);
    const key = sessionKey(response);
    const cookie = cookieHeader(key);

    const foreign = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: { cookie, origin: "https://evil.example" },
      payload: { kind: "server", name: "Чужой" },
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json()).toEqual({ error: "forbidden_origin" });
    expect(listResources(db)).toHaveLength(0);

    const missing = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: { cookie },
      payload: { kind: "server", name: "Без Origin" },
    });
    expect(missing.statusCode).toBe(403);
    expect(listResources(db)).toHaveLength(0);

    const foreignSettings = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: { cookie, origin: "https://evil.example" },
      payload: { showForeign: true },
    });
    expect(foreignSettings.statusCode).toBe(403);
    const settingsRow = db.raw.prepare("SELECT data FROM settings WHERE id = 1").get();
    expect(settingsRow).toBeUndefined();

    const foreignLogout = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { cookie, origin: "https://evil.example" },
    });
    expect(foreignLogout.statusCode).toBe(403);
    expect(sessionCount(hub)).toBe(1);

    const own = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: { cookie, origin: ORIGIN },
      payload: { kind: "server", name: "Свой" },
    });
    expect(own.statusCode).toBe(201);
    expect(listResources(db)).toHaveLength(1);
  });

  it("отмена входа возвращает на /login и сжигает state", async () => {
    const provider = await startProvider();
    const { app, hub } = await makeApp({ issuer: provider.issuer });
    const started = await startLogin(app);

    const cancelled = await callback(app, {
      error: "access_denied",
      state: started.state,
      cookie: started.bindCookie,
    });
    expect(cancelled.statusCode).toBe(302);
    expect(cancelled.headers.location).toBe("/login");
    expect(sessionCookies(cancelled)).toEqual([]);
    expect(loginBindSetCookie(cancelled)).toContain("Max-Age=0");
    expect(sessionCount(hub)).toBe(0);

    provider.setNextToken(await provider.signToken({ nonce: started.nonce }));
    const replay = await callback(app, {
      code: "code-after-cancel",
      state: started.state,
      cookie: started.bindCookie,
    });
    expect(replay.statusCode).toBe(302);
    expect(replay.headers.location).toBe("/login?why=wrong");
    expect(sessionCount(hub)).toBe(0);
  });

  it("state/nonce/PKCE живут 10 минут и одноразовые: просроченный и повторный callback вход не создают", async () => {
    const provider = await startProvider();
    const clock = createClock();
    const { app, hub } = await makeApp({ issuer: provider.issuer, clock });

    const expiredStarted = await startLogin(app);
    provider.setNextToken(await provider.signToken({ nonce: expiredStarted.nonce }));
    clock.advance(10 * 60 * 1000 + 1);
    const expired = await callback(app, {
      code: "code-expired",
      state: expiredStarted.state,
      cookie: expiredStarted.bindCookie,
    });
    expect(expired.statusCode).toBe(302);
    expect(expired.headers.location).toBe("/login?why=wrong");
    expect(sessionCookies(expired)).toEqual([]);
    expect(sessionCount(hub)).toBe(0);

    const freshStarted = await startLogin(app);
    provider.setNextToken(await provider.signToken({ nonce: freshStarted.nonce }));
    const first = await callback(app, {
      code: "code-once",
      state: freshStarted.state,
      cookie: freshStarted.bindCookie,
    });
    expect(first.statusCode).toBe(302);
    expect(first.headers.location).toBe("/");
    expect(sessionCount(hub)).toBe(1);

    const replay = await callback(app, {
      code: "code-once",
      state: freshStarted.state,
      cookie: freshStarted.bindCookie,
    });
    expect(replay.statusCode).toBe(302);
    expect(replay.headers.location).toBe("/login?why=wrong");
    expect(sessionCookies(replay)).toEqual([]);
    expect(sessionCount(hub)).toBe(1);
  });

  it("Taskless не ответил: discovery/токен/JWKS — /login?why=off без входа", async () => {
    const provider = await startProvider();
    const { app: discoveryApp, hub: discoveryHub } = await makeApp({ issuer: provider.issuer });
    provider.setDiscoveryStatus(500);
    const discoveryFailed = await discoveryApp.inject({ method: "GET", url: "/auth/login" });
    expect(discoveryFailed.statusCode).toBe(302);
    expect(discoveryFailed.headers.location).toBe("/login?why=off");
    expect(sessionCount(discoveryHub)).toBe(0);

    const provider2 = await startProvider();
    const { app: tokenApp, hub: tokenHub } = await makeApp({ issuer: provider2.issuer });
    const tokenStarted = await startLogin(tokenApp);
    provider2.setTokenRaw(503, "{}");
    const tokenFailed = await callback(tokenApp, {
      code: "code",
      state: tokenStarted.state,
      cookie: tokenStarted.bindCookie,
    });
    expect(tokenFailed.statusCode).toBe(302);
    expect(tokenFailed.headers.location).toBe("/login?why=off");
    expect(sessionCookies(tokenFailed)).toEqual([]);
    expect(sessionCount(tokenHub)).toBe(0);

    const provider3 = await startProvider();
    const { app: jwksApp, hub: jwksHub } = await makeApp({ issuer: provider3.issuer });
    const jwksStarted = await startLogin(jwksApp);
    provider3.setNextToken(await provider3.signToken({ nonce: jwksStarted.nonce }));
    provider3.setJwksStatus(500);
    const jwksFailed = await callback(jwksApp, {
      code: "code",
      state: jwksStarted.state,
      cookie: jwksStarted.bindCookie,
    });
    expect(jwksFailed.statusCode).toBe(302);
    expect(jwksFailed.headers.location).toBe("/login?why=off");
    expect(sessionCookies(jwksFailed)).toEqual([]);
    expect(sessionCount(jwksHub)).toBe(0);

    const provider4 = await startProvider();
    const { app: downApp, hub: downHub } = await makeApp({ issuer: provider4.issuer });
    await provider4.close();
    const down = await downApp.inject({ method: "GET", url: "/auth/login" });
    expect(down.statusCode).toBe(302);
    expect(down.headers.location).toBe("/login?why=off");
    expect(sessionCount(downHub)).toBe(0);
  });

  it("сессия с чужим sub в базе не пускает, а без настроек входа приложение не собирается", async () => {
    const provider = await startProvider();
    const { app, db } = await makeApp({ issuer: provider.issuer });
    const key = "foreign-session-key";
    createSession(db, {
      id: createHash("sha256").update(key, "utf8").digest("hex"),
      sub: "intruder",
      name: "Чужой",
      createdAt: new Date(NOW_MS).toISOString(),
      expiresAt: new Date(NOW_MS + SESSION_TTL_MS).toISOString(),
    });
    const denied = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: cookieHeader(key) },
    });
    expect(denied.statusCode).toBe(401);

    const brokenDb = openDb(":memory:");
    try {
      await expect(
        buildApp({
          db: brokenDb,
          config: {
            version: "0.1.0",
            webDir: join(tmpdir(), "pult-auth-no-web"),
            ownerSub: "",
            oidcIssuer: provider.issuer,
            oidcClientId: CLIENT_ID,
            oidcClientSecret: "",
            publicUrl: ORIGIN,
          },
        }),
      ).rejects.toThrow(/PULT_OWNER_SUB/);
    } finally {
      brokenDb.close();
    }
  });

  it("11-й запрос /auth/login за минуту получает 429 с русским текстом, после минуты снова пускает", async () => {
    const provider = await startProvider();
    const clock = createClock();
    const { app } = await makeApp({ issuer: provider.issuer, clock });
    for (let i = 0; i < 10; i += 1) {
      const response = await app.inject({ method: "GET", url: "/auth/login" });
      expect(response.statusCode, `запрос ${i + 1}`).toBe(302);
    }
    const limited = await app.inject({ method: "GET", url: "/auth/login" });
    expect(limited.statusCode).toBe(429);
    expect(limited.body).toMatch(/Слишком много/);
    expect(limited.body).toMatch(/Попробуйте/);

    clock.advance(60_001);
    const afterMinute = await app.inject({ method: "GET", url: "/auth/login" });
    expect(afterMinute.statusCode).toBe(302);
  });

  it("поддельный X-Forwarded-For не обходит лимит /auth/login: loopback, публичный адрес и цепочка за прокси", async () => {
    const provider = await startProvider();

    // Прямой запрос на loopback: X-Forwarded-For не должен создавать новый bucket.
    const loopback = await makeApp({ issuer: provider.issuer });
    for (let i = 0; i < 10; i += 1) {
      const response = await loopback.app.inject({
        method: "GET",
        url: "/auth/login",
        headers: { "x-forwarded-for": `203.0.113.${i + 1}` },
      });
      expect(response.statusCode, `loopback ${i + 1}`).toBe(302);
    }
    const loopbackLimited = await loopback.app.inject({
      method: "GET",
      url: "/auth/login",
      headers: { "x-forwarded-for": "203.0.113.99" },
    });
    expect(loopbackLimited.statusCode).toBe(429);

    // Прямой запрос с публичного адреса мимо Caddy: заголовок игнорируется.
    const direct = await makeApp({ issuer: provider.issuer });
    for (let i = 0; i < 10; i += 1) {
      const response = await direct.app.inject({
        method: "GET",
        url: "/auth/login",
        remoteAddress: "203.0.113.9",
        headers: { "x-forwarded-for": `198.51.100.${i + 1}` },
      });
      expect(response.statusCode, `direct ${i + 1}`).toBe(302);
    }
    const directLimited = await direct.app.inject({
      method: "GET",
      url: "/auth/login",
      remoteAddress: "203.0.113.9",
      headers: { "x-forwarded-for": "198.51.100.99" },
    });
    expect(directLimited.statusCode).toBe(429);

    // За Caddy (приватный адрес сокета) берётся правый реальный адрес,
    // а не подконтрольный клиенту левый префикс цепочки.
    const proxied = await makeApp({ issuer: provider.issuer });
    for (let i = 0; i < 10; i += 1) {
      const response = await proxied.app.inject({
        method: "GET",
        url: "/auth/login",
        remoteAddress: "172.18.0.5",
        headers: { "x-forwarded-for": `9.9.9.${i + 1}, 198.51.100.7` },
      });
      expect(response.statusCode, `proxied ${i + 1}`).toBe(302);
    }
    const proxiedLimited = await proxied.app.inject({
      method: "GET",
      url: "/auth/login",
      remoteAddress: "172.18.0.5",
      headers: { "x-forwarded-for": "9.9.9.99, 198.51.100.7" },
    });
    expect(proxiedLimited.statusCode).toBe(429);

    // Два разных клиента за одним Caddy имеют отдельные bucket'ы.
    const otherClient = await proxied.app.inject({
      method: "GET",
      url: "/auth/login",
      remoteAddress: "172.18.0.5",
      headers: { "x-forwarded-for": "198.51.100.8" },
    });
    expect(otherClient.statusCode).toBe(302);
  });

  it("200 незавершённых входов: новый адрес вытесняет самый старый и проходит, список остаётся 200", async () => {
    const provider = await startProvider();
    const clock = createClock();
    const { app } = await makeApp({ issuer: provider.issuer, clock });
    let oldestState = "";
    for (let bucket = 0; bucket < 20; bucket += 1) {
      const address = `198.51.100.${bucket + 1}`;
      for (let i = 0; i < 10; i += 1) {
        const response = await app.inject({
          method: "GET",
          url: "/auth/login",
          remoteAddress: address,
        });
        expect(response.statusCode, `${address} #${i + 1}`).toBe(302);
        if (bucket === 0 && i === 0) {
          oldestState = new URL(String(response.headers.location)).searchParams.get("state")!;
        }
      }
    }
    const requestsBefore = provider.requests.length;
    const next = await app.inject({
      method: "GET",
      url: "/auth/login",
      remoteAddress: "198.51.100.21",
    });
    expect(next.statusCode).toBe(302);
    expect(provider.requests.length).toBe(requestsBefore + 1);

    // Самый старый вход вытеснен: его callback уже не находит state и не идёт
    // в token endpoint Taskless.
    const tokenCallsBefore = provider.tokenRequests().length;
    const evicted = await callback(app, { code: "code-old", state: oldestState });
    expect(evicted.statusCode).toBe(302);
    expect(evicted.headers.location).toBe("/login?why=wrong");
    expect(provider.tokenRequests().length).toBe(tokenCallsBefore);

    // Ещё один новый адрес тоже проходит — значит список не разросся сверх 200.
    const another = await app.inject({
      method: "GET",
      url: "/auth/login",
      remoteAddress: "198.51.100.22",
    });
    expect(another.statusCode).toBe(302);

    clock.advance(10 * 60 * 1000 + 1);
    const afterTtl = await app.inject({
      method: "GET",
      url: "/auth/login",
      remoteAddress: "198.51.100.23",
    });
    expect(afterTtl.statusCode).toBe(302);
  });

  it("GET /auth/me и /api/state без куки отвечают 401", async () => {
    const provider = await startProvider();
    const { app } = await makeApp({ issuer: provider.issuer });
    expect((await app.inject({ method: "GET", url: "/auth/me" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/state" })).statusCode).toBe(401);
  });
});

describe("server/auth: приглашения и публичный клиент OIDC", () => {
  it("приглашение: владелец создаёт/смотрит/отзывает, друг входит один раз и получает пустое пространство", async () => {
    const provider = await startProvider();
    const clock = createClock();
    const { app, hub, spaces } = await makeApp({ issuer: provider.issuer, clock });
    const ownerLogin = await loginSuccess(app, provider);
    const ownerCookie = cookieHeader(sessionKey(ownerLogin.response));

    const created = await app.inject({
      method: "POST",
      url: "/api/invites",
      headers: { origin: ORIGIN, cookie: ownerCookie },
    });
    expect(created.statusCode).toBe(201);
    const invite = created.json() as {
      id: string;
      code: string;
      url: string;
      createdAt: string;
      expiresAt: string;
    };
    expect(invite.code.length).toBeGreaterThanOrEqual(32);
    expect(invite.url).toBe(`${ORIGIN}/invite/${encodeURIComponent(invite.code)}`);
    expect(Date.parse(invite.expiresAt) - Date.parse(invite.createdAt)).toBe(7 * 24 * 60 * 60 * 1000);

    const stored = hub.raw.prepare("SELECT * FROM invitations").get() as Record<string, unknown>;
    expect(stored.token_hash).toBe(
      createHash("sha256").update(invite.code, "utf8").digest("hex"),
    );
    expect(JSON.stringify(stored)).not.toContain(invite.code);

    const list = await app.inject({
      method: "GET",
      url: "/api/invites",
      headers: { cookie: ownerCookie },
    });
    expect(list.statusCode).toBe(200);
    const listed = list.json() as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: invite.id,
      usedBySub: null,
      usedAt: null,
      revokedAt: null,
    });
    expect(JSON.stringify(listed)).not.toContain(invite.code);
    expect(JSON.stringify(listed)).not.toContain(String(stored.token_hash));

    // Ссылка /invite/<код> теперь SPA-страница; вход начинается с /auth/login?invite=<код>.
    const loginUrl = `/auth/login?invite=${encodeURIComponent(invite.code)}`;
    const startedResponse = await app.inject({ method: "GET", url: loginUrl });
    expect(startedResponse.statusCode).toBe(302);
    const authorize = new URL(String(startedResponse.headers.location));
    const state = authorize.searchParams.get("state")!;
    const nonce = authorize.searchParams.get("nonce")!;
    const friendBindCookie = loginBindCookiePair(startedResponse);
    const friendSub = "friend-sub";
    provider.setNextToken(
      await provider.signToken({ nonce, sub: friendSub, name: "Друг", email: "friend@example.com" }),
    );
    const friendCallback = await callback(app, {
      code: "code-friend",
      state,
      cookie: friendBindCookie,
    });
    expect(friendCallback.statusCode).toBe(302);
    expect(friendCallback.headers.location).toBe("/");
    const friendKey = sessionKey(friendCallback);

    const person = getPersonBySub(hub, friendSub);
    expect(person).not.toBeNull();
    expect(person!.name).toBe("Друг");
    expect(existsSync(spaces.dbPath(person!.spaceId))).toBe(true);
    const used = hub.raw
      .prepare("SELECT used_by_sub, used_at FROM invitations WHERE id = ?")
      .get(invite.id) as { used_by_sub: string; used_at: string };
    expect(used).toEqual({
      used_by_sub: friendSub,
      used_at: new Date(NOW_MS).toISOString(),
    });
    const friendState = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: cookieHeader(friendKey) },
    });
    expect(friendState.statusCode).toBe(200);
    expect(friendState.json().resources).toEqual([]);

    // Чужому (без приглашения) — страница «Нужно приглашение», без сессии и человека.
    const noInviteStarted = await startLogin(app);
    provider.setNextToken(
      await provider.signToken({ nonce: noInviteStarted.nonce, sub: "stranger-sub" }),
    );
    const noInvite = await callback(app, {
      code: "code-stranger",
      state: noInviteStarted.state,
      cookie: noInviteStarted.bindCookie,
    });
    expect(noInvite.statusCode).toBe(302);
    expect(noInvite.headers.location).toBe("/login?why=invite");
    expect(sessionCookies(noInvite)).toEqual([]);
    expect(getPersonBySub(hub, "stranger-sub")).toBeNull();

    // Повторное использование того же кода другим человеком — «Ссылка не действует»,
    // человек и пространство не создаются.
    const peopleBeforeRepeat = Number(
      (hub.raw.prepare("SELECT COUNT(*) AS c FROM people").get() as { c: number }).c,
    );
    const repeatStartedResponse = await app.inject({ method: "GET", url: loginUrl });
    const repeatAuthorize = new URL(String(repeatStartedResponse.headers.location));
    const repeatBindCookie = loginBindCookiePair(repeatStartedResponse);
    provider.setNextToken(
      await provider.signToken({
        nonce: repeatAuthorize.searchParams.get("nonce")!,
        sub: "repeat-sub",
      }),
    );
    const repeated = await callback(app, {
      code: "code-repeat",
      state: repeatAuthorize.searchParams.get("state")!,
      cookie: repeatBindCookie,
    });
    expect(repeated.statusCode).toBe(302);
    expect(repeated.headers.location).toBe("/login?why=old");
    expect(sessionCookies(repeated)).toEqual([]);
    expect(getPersonBySub(hub, "repeat-sub")).toBeNull();
    expect(
      Number((hub.raw.prepare("SELECT COUNT(*) AS c FROM people").get() as { c: number }).c),
    ).toBe(peopleBeforeRepeat);

    // Просроченное приглашение (7 дней) — «Нужно приглашение».
    const expiring = await app.inject({
      method: "POST",
      url: "/api/invites",
      headers: { origin: ORIGIN, cookie: ownerCookie },
    });
    expect(expiring.statusCode).toBe(201);
    const expiringInvite = expiring.json() as { code: string };
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1);
    const expiredStart = await app.inject({
      method: "GET",
      url: `/auth/login?invite=${encodeURIComponent(expiringInvite.code)}`,
    });
    const expiredAuthorize = new URL(String(expiredStart.headers.location));
    const expiredBindCookie = loginBindCookiePair(expiredStart);
    provider.setNextToken(
      await provider.signToken({
        nonce: expiredAuthorize.searchParams.get("nonce")!,
        sub: "late-sub",
        exp: Math.floor(clock.now().getTime() / 1000) + 3600,
      }),
    );
    const expired = await callback(app, {
      code: "code-late",
      state: expiredAuthorize.searchParams.get("state")!,
      cookie: expiredBindCookie,
    });
    expect(expired.statusCode).toBe(302);
    expect(expired.headers.location).toBe("/login?why=old");
    expect(sessionCookies(expired)).toEqual([]);
    expect(getPersonBySub(hub, "late-sub")).toBeNull();

    // Отозванное приглашение — «Нужно приглашение», а отзыв доступен только владельцу.
    const revokable = await app.inject({
      method: "POST",
      url: "/api/invites",
      headers: { origin: ORIGIN, cookie: ownerCookie },
    });
    expect(revokable.statusCode).toBe(201);
    const revokableInvite = revokable.json() as { id: string; code: string };

    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/invites",
          headers: { cookie: cookieHeader(friendKey) },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/invites",
          headers: { origin: ORIGIN, cookie: cookieHeader(friendKey) },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/invites/${revokableInvite.id}`,
          headers: { origin: ORIGIN, cookie: cookieHeader(friendKey) },
        })
      ).statusCode,
    ).toBe(403);

    const revoked = await app.inject({
      method: "DELETE",
      url: `/api/invites/${revokableInvite.id}`,
      headers: { origin: ORIGIN, cookie: ownerCookie },
    });
    expect(revoked.statusCode).toBe(204);
    const revokedAgain = await app.inject({
      method: "DELETE",
      url: `/api/invites/${revokableInvite.id}`,
      headers: { origin: ORIGIN, cookie: ownerCookie },
    });
    expect(revokedAgain.statusCode).toBe(404);

    const revokedStart = await app.inject({
      method: "GET",
      url: `/auth/login?invite=${encodeURIComponent(revokableInvite.code)}`,
    });
    const revokedAuthorize = new URL(String(revokedStart.headers.location));
    const revokedBindCookie = loginBindCookiePair(revokedStart);
    provider.setNextToken(
      await provider.signToken({
        nonce: revokedAuthorize.searchParams.get("nonce")!,
        sub: "revoked-sub",
        exp: Math.floor(clock.now().getTime() / 1000) + 3600,
      }),
    );
    const revokedCallback = await callback(app, {
      code: "code-revoked",
      state: revokedAuthorize.searchParams.get("state")!,
      cookie: revokedBindCookie,
    });
    expect(revokedCallback.statusCode).toBe(302);
    expect(revokedCallback.headers.location).toBe("/login?why=old");
    expect(sessionCookies(revokedCallback)).toEqual([]);
    expect(getPersonBySub(hub, "revoked-sub")).toBeNull();
  });

  it("вход привязан к браузеру: без своей cookie или с чужой — wrong без сессии и без гашения приглашения", async () => {
    const provider = await startProvider();
    const clock = createClock();
    const { app, hub } = await makeApp({ issuer: provider.issuer, clock });
    const { code } = createInvitation(hub, { now: clock.now(), label: "Другу" });
    const friendSub = "browser-bound-friend";

    const startedResponse = await app.inject({
      method: "GET",
      url: `/auth/login?invite=${encodeURIComponent(code)}`,
    });
    expect(startedResponse.statusCode).toBe(302);
    const authorize = new URL(String(startedResponse.headers.location));
    const state = authorize.searchParams.get("state")!;
    const nonce = authorize.searchParams.get("nonce")!;
    const bindSetCookie = loginBindSetCookie(startedResponse);
    expect(bindSetCookie.startsWith(LOGIN_BIND_COOKIE_PREFIX)).toBe(true);
    expect(bindSetCookie).toContain("HttpOnly");
    expect(bindSetCookie).toContain("Secure");
    expect(bindSetCookie).toContain("SameSite=Lax");
    expect(bindSetCookie).toContain("Path=/auth");
    expect(bindSetCookie).toContain("Max-Age=600");
    expect(bindSetCookie).not.toContain("pult_session=");
    const friendBindCookie = loginBindCookiePair(startedResponse);
    expect(friendBindCookie.length).toBeGreaterThan(LOGIN_BIND_COOKIE_PREFIX.length + 40);

    provider.setNextToken(
      await provider.signToken({ nonce, sub: friendSub, name: "Друг" }),
    );

    // Верный state, но cookie нет: чужой браузер по подсмотренной ссылке.
    const noCookie = await callback(app, { code: "code-friend", state });
    expect(noCookie.statusCode).toBe(302);
    expect(noCookie.headers.location).toBe("/login?why=wrong");
    expect(sessionCookies(noCookie)).toEqual([]);
    expect(sessionCount(hub)).toBe(0);
    expect(getPersonBySub(hub, friendSub)).toBeNull();
    const untouched = hub.raw
      .prepare("SELECT used_by_sub, used_at FROM invitations WHERE token_hash = ?")
      .get(createHash("sha256").update(code, "utf8").digest("hex")) as {
      used_by_sub: string | null;
      used_at: string | null;
    };
    expect(untouched).toEqual({ used_by_sub: null, used_at: null });
    expect(provider.tokenRequests()).toEqual([]);

    // Cookie от другого входа (другая вкладка/сессия) тоже не подходит.
    const otherStarted = await startLogin(app);
    const foreignCookie = await callback(app, {
      code: "code-friend",
      state,
      cookie: otherStarted.bindCookie,
    });
    expect(foreignCookie.statusCode).toBe(302);
    expect(foreignCookie.headers.location).toBe("/login?why=wrong");
    expect(sessionCookies(foreignCookie)).toEqual([]);
    expect(sessionCount(hub)).toBe(0);
    const stillUntouched = hub.raw
      .prepare("SELECT used_by_sub, used_at FROM invitations WHERE token_hash = ?")
      .get(createHash("sha256").update(code, "utf8").digest("hex")) as {
      used_by_sub: string | null;
      used_at: string | null;
    };
    expect(stillUntouched).toEqual({ used_by_sub: null, used_at: null });
    expect(provider.tokenRequests()).toEqual([]);

    // Со своей cookie тот же вход проходит, приглашение гаснет, cookie снимается.
    const ok = await callback(app, {
      code: "code-friend",
      state,
      cookie: friendBindCookie,
    });
    expect(ok.statusCode).toBe(302);
    expect(ok.headers.location).toBe("/");
    expect(sessionCookies(ok)).toHaveLength(1);
    const bindSetCookies = setCookies(ok.headers).filter((value) =>
      value.startsWith(LOGIN_BIND_COOKIE_PREFIX),
    );
    expect(bindSetCookies).toHaveLength(1);
    const cleared = bindSetCookies[0]!;
    expect(cleared).toContain("Max-Age=0");
    expect(cleared).toContain("Path=/auth");
    expect(cleared).toContain("HttpOnly");
    expect(cleared).toContain("Secure");
    expect(cleared).toContain("SameSite=Lax");
    expect(cleared!.split("=")[0]).toBe(friendBindCookie.split("=")[0]);
    expect(sessionCount(hub)).toBe(1);
    expect(getPersonBySub(hub, friendSub)?.name).toBe("Друг");
    const used = hub.raw
      .prepare("SELECT used_by_sub, used_at FROM invitations WHERE token_hash = ?")
      .get(createHash("sha256").update(code, "utf8").digest("hex")) as {
      used_by_sub: string | null;
      used_at: string | null;
    };
    expect(used).toEqual({
      used_by_sub: friendSub,
      used_at: new Date(NOW_MS).toISOString(),
    });
  });

  it("две вкладки входа одного браузера проходят обе: у каждой своя cookie привязки, общий Cookie-заголовок не мешает", async () => {
    const provider = await startProvider();
    const { app, hub } = await makeApp({ issuer: provider.issuer });
    const tabA = await startLogin(app);
    const tabB = await startLogin(app);
    const cookieNameA = tabA.bindCookie.split("=")[0]!;
    const cookieNameB = tabB.bindCookie.split("=")[0]!;
    expect(cookieNameA).not.toBe(cookieNameB);

    provider.setNextTokenFor("code-tab-a", await provider.signToken({ nonce: tabA.nonce }));
    provider.setNextTokenFor("code-tab-b", await provider.signToken({ nonce: tabB.nonce }));
    // Браузер отправляет на /auth/callback обе живые cookie под Path=/auth.
    const browserCookies = `${tabA.bindCookie}; ${tabB.bindCookie}`;
    const [first, second] = await Promise.all([
      callback(app, { code: "code-tab-a", state: tabA.state, cookie: browserCookies }),
      callback(app, { code: "code-tab-b", state: tabB.state, cookie: browserCookies }),
    ]);
    expect(first.statusCode).toBe(302);
    expect(second.statusCode).toBe(302);
    expect(first.headers.location).toBe("/");
    expect(second.headers.location).toBe("/");
    expect(sessionCookies(first)).toHaveLength(1);
    expect(sessionCookies(second)).toHaveLength(1);
    expect(sessionKey(first)).not.toBe(sessionKey(second));
    expect(sessionCount(hub)).toBe(2);

    const clearA = setCookies(first.headers).find((value) =>
      value.startsWith(cookieNameA),
    );
    const clearB = setCookies(second.headers).find((value) =>
      value.startsWith(cookieNameB),
    );
    expect(clearA).toContain("Max-Age=0");
    expect(clearB).toContain("Max-Age=0");
  });

  it("имя приглашения: POST /api/invites принимает label до 60 символов, список показывает label, имя вошедшего и дату", async () => {
    const provider = await startProvider();
    const clock = createClock();
    const { app, hub } = await makeApp({ issuer: provider.issuer, clock });
    const ownerLogin = await loginSuccess(app, provider);
    const ownerCookie = cookieHeader(sessionKey(ownerLogin.response));

    const created = await app.inject({
      method: "POST",
      url: "/api/invites",
      headers: { origin: ORIGIN, cookie: ownerCookie },
      payload: { label: "  Вася из цеха  " },
    });
    expect(created.statusCode).toBe(201);
    const invite = created.json() as { id: string; code: string; label: string | null };
    expect(invite.label).toBe("Вася из цеха");

    const exact60 = "я".repeat(60);
    const created60 = await app.inject({
      method: "POST",
      url: "/api/invites",
      headers: { origin: ORIGIN, cookie: ownerCookie },
      payload: { label: exact60 },
    });
    expect(created60.statusCode).toBe(201);
    const invite60 = created60.json() as { id: string; code: string; label: string | null };
    expect(invite60.label).toBe(exact60);

    const countBeforeTooLong = (
      hub.raw.prepare("SELECT COUNT(*) AS c FROM invitations").get() as { c: number }
    ).c;
    const tooLong = await app.inject({
      method: "POST",
      url: "/api/invites",
      headers: { origin: ORIGIN, cookie: ownerCookie },
      payload: { label: "я".repeat(61) },
    });
    expect(tooLong.statusCode).toBe(400);
    expect(
      (hub.raw.prepare("SELECT COUNT(*) AS c FROM invitations").get() as { c: number }).c,
    ).toBe(Number(countBeforeTooLong));

    const listBefore = await app.inject({
      method: "GET",
      url: "/api/invites",
      headers: { cookie: ownerCookie },
    });
    expect(listBefore.statusCode).toBe(200);
    const listedBefore = listBefore.json() as Array<Record<string, unknown>>;
    expect(listedBefore.find((item) => item.id === invite.id)).toMatchObject({
      id: invite.id,
      label: "Вася из цеха",
      usedByName: null,
      usedAt: null,
    });
    expect(listedBefore.find((item) => item.id === invite60.id)).toMatchObject({
      label: exact60,
    });

    const startedResponse = await app.inject({
      method: "GET",
      url: `/auth/login?invite=${encodeURIComponent(invite.code)}`,
    });
    expect(startedResponse.statusCode).toBe(302);
    const authorize = new URL(String(startedResponse.headers.location));
    const friendSub = "labeled-friend";
    provider.setNextToken(
      await provider.signToken({
        nonce: authorize.searchParams.get("nonce")!,
        sub: friendSub,
        name: "Василий",
      }),
    );
    const friendCallback = await callback(app, {
      code: "code-labeled-friend",
      state: authorize.searchParams.get("state")!,
      cookie: loginBindCookiePair(startedResponse),
    });
    expect(friendCallback.statusCode).toBe(302);
    expect(friendCallback.headers.location).toBe("/");

    const listAfter = await app.inject({
      method: "GET",
      url: "/api/invites",
      headers: { cookie: ownerCookie },
    });
    expect(listAfter.statusCode).toBe(200);
    const listedAfter = listAfter.json() as Array<Record<string, unknown>>;
    expect(listedAfter.find((item) => item.id === invite.id)).toMatchObject({
      id: invite.id,
      label: "Вася из цеха",
      usedBySub: friendSub,
      usedByName: "Василий",
      usedAt: new Date(NOW_MS).toISOString(),
    });
    expect(listedAfter.find((item) => item.id === invite60.id)).toMatchObject({
      usedByName: null,
      usedAt: null,
    });
  });

  it("GET /invite/ без кода по-прежнему ведёт на /login?why=invite", async () => {
    const provider = await startProvider();
    const { app } = await makeApp({ issuer: provider.issuer });
    const response = await app.inject({ method: "GET", url: "/invite/" });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("/login?why=invite");
  });

  it("GET /auth/invite/:code: действующий код отдаёт имя владельца и не тратится; использованный, отозванный, просроченный и выдуманный — одинаковый dead", async () => {
    const provider = await startProvider();
    const clock = createClock();
    const { app, hub } = await makeApp({ issuer: provider.issuer, clock });
    hub.raw
      .prepare("UPDATE people SET name = ? WHERE sub = ?")
      .run("Илья Смуров", OWNER_SUB);

    const active = createInvitation(hub, { now: clock.now() });
    const used = createInvitation(hub, { now: clock.now() });
    expect(
      consumeInvitation(hub, {
        tokenHash: createHash("sha256").update(used.code, "utf8").digest("hex"),
        sub: OWNER_SUB,
        now: clock.now(),
      }),
    ).toBe(true);
    const revoked = createInvitation(hub, { now: clock.now() });
    expect(revokeInvitation(hub, revoked.invitation.id, clock.now())).toBe(true);
    const expired = createInvitation(hub, {
      now: new Date(clock.now().getTime() - INVITE_TTL_MS - 1000),
    });

    const ok = await app.inject({
      method: "GET",
      url: `/auth/invite/${encodeURIComponent(active.code)}`,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.json()).toEqual({ status: "ok", inviter: "Илья" });

    const stored = hub.raw
      .prepare("SELECT used_at, used_by_sub FROM invitations WHERE id = ?")
      .get(active.invitation.id) as { used_at: string | null; used_by_sub: string | null };
    expect(stored).toEqual({ used_at: null, used_by_sub: null });

    // После запроса статуса приглашение всё ещё можно использовать.
    const started = await startLogin(
      app,
      `/auth/login?invite=${encodeURIComponent(active.code)}`,
    );
    provider.setNextToken(
      await provider.signToken({ nonce: started.nonce, sub: "invite-ok-friend", name: "Друг" }),
    );
    const entered = await callback(app, {
      code: "code-invite-ok",
      state: started.state,
      cookie: started.bindCookie,
    });
    expect(entered.statusCode).toBe(302);
    expect(entered.headers.location).toBe("/");
    expect(getPersonBySub(hub, "invite-ok-friend")).not.toBeNull();

    const bodies: string[] = [];
    for (const code of [used.code, revoked.code, expired.code, "unknown-code-123"]) {
      const dead = await app.inject({
        method: "GET",
        url: `/auth/invite/${encodeURIComponent(code)}`,
      });
      expect(dead.statusCode).toBe(200);
      expect(dead.headers["cache-control"]).toBe("no-store");
      expect(dead.json()).toEqual({ status: "dead" });
      bodies.push(dead.body);
    }
    expect(new Set(bodies).size).toBe(1);

    hub.raw.prepare("UPDATE people SET name = NULL WHERE sub = ?").run(OWNER_SUB);
    const nameless = createInvitation(hub, { now: clock.now() });
    const noName = await app.inject({
      method: "GET",
      url: `/auth/invite/${encodeURIComponent(nameless.code)}`,
    });
    expect(noName.statusCode).toBe(200);
    expect(noName.json()).toEqual({ status: "ok", inviter: null });
  });

  it("GET /auth/invite/:code: свой предел 10 запросов в минуту с адреса, счётчик /auth/login не расходуется", async () => {
    const provider = await startProvider();
    const clock = createClock();
    const { app, hub } = await makeApp({ issuer: provider.issuer, clock });
    const { code } = createInvitation(hub, { now: clock.now() });
    for (let i = 0; i < 10; i += 1) {
      const response = await app.inject({
        method: "GET",
        url: `/auth/invite/${encodeURIComponent(code)}`,
      });
      expect(response.statusCode, `запрос ${i + 1}`).toBe(200);
    }
    const limited = await app.inject({
      method: "GET",
      url: `/auth/invite/${encodeURIComponent(code)}`,
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");
    expect(limited.headers["cache-control"]).toBe("no-store");
    expect(limited.body).toMatch(/Слишком много/);

    const login = await app.inject({ method: "GET", url: "/auth/login" });
    expect(login.statusCode).toBe(302);

    clock.advance(60_001);
    const afterMinute = await app.inject({
      method: "GET",
      url: `/auth/invite/${encodeURIComponent(code)}`,
    });
    expect(afterMinute.statusCode).toBe(200);
  });

  it("два одновременных входа по одному коду создают одного человека и одно пространство", async () => {
    const provider = await startProvider();
    const { app, hub, spaces } = await makeApp({ issuer: provider.issuer });
    const ownerLogin = await loginSuccess(app, provider);
    const ownerCookie = cookieHeader(sessionKey(ownerLogin.response));
    const created = await app.inject({
      method: "POST",
      url: "/api/invites",
      headers: { origin: ORIGIN, cookie: ownerCookie },
    });
    const invite = created.json() as { code: string };

    async function begin(code: string) {
      const response = await app.inject({
        method: "GET",
        url: `/auth/login?invite=${encodeURIComponent(code)}`,
      });
      expect(response.statusCode).toBe(302);
      const location = new URL(String(response.headers.location));
      return {
        state: location.searchParams.get("state")!,
        nonce: location.searchParams.get("nonce")!,
        bindCookie: loginBindCookiePair(response),
      };
    }

    const [flowA, flowB] = await Promise.all([begin(invite.code), begin(invite.code)]);
    provider.setNextTokenFor(
      "code-a",
      await provider.signToken({ nonce: flowA.nonce, sub: "friend-race", name: "Друг" }),
    );
    provider.setNextTokenFor(
      "code-b",
      await provider.signToken({ nonce: flowB.nonce, sub: "friend-race", name: "Друг" }),
    );
    // Один браузер: на callback уходят обе cookie привязки, как их шлёт браузер.
    const bothBindCookies = `${flowA.bindCookie}; ${flowB.bindCookie}`;
    const [first, second] = await Promise.all([
      callback(app, { code: "code-a", state: flowA.state, cookie: bothBindCookies }),
      callback(app, { code: "code-b", state: flowB.state, cookie: bothBindCookies }),
    ]);
    expect(first.statusCode).toBe(302);
    expect(second.statusCode).toBe(302);
    expect(first.headers.location).toBe("/");
    expect(second.headers.location).toBe("/");
    expect(sessionSetCookie(first)).toContain("pult_session=");
    expect(sessionSetCookie(second)).toContain("pult_session=");

    const people = hub.raw
      .prepare("SELECT * FROM people WHERE sub = ?")
      .all("friend-race") as Array<Record<string, unknown>>;
    expect(people).toHaveLength(1);
    const friend = getPersonBySub(hub, "friend-race")!;
    expect(existsSync(spaces.dbPath(friend.spaceId))).toBe(true);
    expect(hub.raw.prepare("SELECT COUNT(*) AS c FROM people").get()).toEqual({ c: 2 });

    // Один и тот же код двум разным людям одновременно: пространство создаёт только один.
    const createdTwo = await app.inject({
      method: "POST",
      url: "/api/invites",
      headers: { origin: ORIGIN, cookie: ownerCookie },
    });
    const inviteTwo = createdTwo.json() as { code: string };
    const [flowC, flowD] = await Promise.all([begin(inviteTwo.code), begin(inviteTwo.code)]);
    provider.setNextTokenFor(
      "code-c",
      await provider.signToken({ nonce: flowC.nonce, sub: "race-c" }),
    );
    provider.setNextTokenFor(
      "code-d",
      await provider.signToken({ nonce: flowD.nonce, sub: "race-d" }),
    );
    const [third, fourth] = await Promise.all([
      callback(app, { code: "code-c", state: flowC.state, cookie: flowC.bindCookie }),
      callback(app, { code: "code-d", state: flowD.state, cookie: flowD.bindCookie }),
    ]);
    const locations = [third.headers.location, fourth.headers.location].sort();
    expect(locations).toEqual(["/", "/login?why=old"]);
    expect(hub.raw.prepare("SELECT COUNT(*) AS c FROM people").get()).toEqual({ c: 3 });
    const winner = getPersonBySub(hub, "race-c") ?? getPersonBySub(hub, "race-d");
    const loser = getPersonBySub(hub, "race-c") ? "race-d" : "race-c";
    expect(winner).not.toBeNull();
    expect(getPersonBySub(hub, loser)).toBeNull();
  });

  it("обмен кода на токен без PULT_OIDC_CLIENT_SECRET идёт как публичный клиент с PKCE, с секретом — как раньше", async () => {
    const provider = await startProvider();
    const { app: publicApp, hub: publicHub } = await makeApp({
      issuer: provider.issuer,
      config: { oidcClientSecret: "" },
    });
    const publicLogin = await loginSuccess(publicApp, provider, {}, "code-public");
    expect(publicLogin.response.statusCode).toBe(302);
    expect(publicLogin.response.headers.location).toBe("/");
    expect(sessionCount(publicHub)).toBe(1);
    const publicBody = provider.tokenRequests().at(-1)!;
    expect(publicBody.get("client_id")).toBe(CLIENT_ID);
    expect(publicBody.has("client_secret")).toBe(false);
    const publicStarted = publicLogin.started;
    expect(pkceChallenge(publicBody.get("code_verifier")!)).toBe(publicStarted.challenge);

    const { app: secretApp, hub: secretHub } = await makeApp({
      issuer: provider.issuer,
      config: { oidcClientSecret: CLIENT_SECRET },
    });
    const secretLogin = await loginSuccess(secretApp, provider, {}, "code-secret");
    expect(secretLogin.response.statusCode).toBe(302);
    expect(sessionCount(secretHub)).toBe(1);
    const secretBody = provider.tokenRequests().at(-1)!;
    expect(secretBody.get("client_secret")).toBe(CLIENT_SECRET);
    expect(secretBody.get("client_id")).toBe(CLIENT_ID);
    expect(pkceChallenge(secretBody.get("code_verifier")!)).toBe(secretLogin.started.challenge);
  });
});

