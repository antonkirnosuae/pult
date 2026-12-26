import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { buildApp, openDb, type PultConfig } from "./app.js";
import { pkceChallenge } from "./oidc.js";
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
      res.writeHead(tokenStatus, { "content-type": "application/json" });
      res.end(
        tokenRaw ??
          JSON.stringify({
            access_token: "secret-access-token",
            refresh_token: "secret-refresh-token",
            token_type: "Bearer",
            expires_in: 3600,
            id_token: nextIdToken,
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
  return { app, db, clock };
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

function sessionCount(db: ReturnType<typeof openDb>): number {
  const row = db.raw.prepare("SELECT COUNT(*) AS count FROM sessions").get() as { count: number };
  return Number(row.count);
}

async function startLogin(app: Awaited<ReturnType<typeof makeApp>>["app"]) {
  const response = await app.inject({ method: "GET", url: "/auth/login" });
  expect(response.statusCode).toBe(302);
  const location = new URL(String(response.headers.location));
  const state = location.searchParams.get("state");
  const nonce = location.searchParams.get("nonce");
  const challenge = location.searchParams.get("code_challenge");
  expect(state).toBeTruthy();
  expect(nonce).toBeTruthy();
  expect(challenge).toBeTruthy();
  return { response, location, state: state!, nonce: nonce!, challenge: challenge! };
}

async function callback(
  app: Awaited<ReturnType<typeof makeApp>>["app"],
  input: { code?: string | null; state?: string | null; error?: string },
) {
  const params = new URLSearchParams();
  if (input.code !== undefined && input.code !== null) params.set("code", input.code);
  if (input.state !== undefined && input.state !== null) params.set("state", input.state);
  if (input.error !== undefined) params.set("error", input.error);
  return app.inject({ method: "GET", url: `/auth/callback?${params.toString()}` });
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
  const response = await callback(app, { code, state: started.state });
  return { started, response, idToken };
}

describe("server/auth: OIDC вход через Taskless", () => {
  it("успешный вход: discovery, PKCE S256, client_id в теле token, сессия 30 дней с хешем ключа, кука и /auth/me", async () => {
    const provider = await startProvider();
    const { app, db } = await makeApp({ issuer: provider.issuer });

    const { started, response, idToken } = await loginSuccess(app, provider);

    expect(started.location.origin + started.location.pathname).toBe(
      `${provider.issuer}/oauth/authorize`,
    );
    expect(started.location.searchParams.get("response_type")).toBe("code");
    expect(started.location.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(started.location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(started.location.searchParams.get("scope")).toContain("openid");
    expect(started.location.searchParams.get("scope")).toContain("profile");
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
    const rows = db.raw.prepare("SELECT * FROM sessions").all() as Array<Record<string, unknown>>;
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
    expect(me.json()).toEqual({ name: "Илья" });

    const state = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: cookieHeader(key) },
    });
    expect(state.statusCode).toBe(200);

    expect(provider.requests.some((r) => r.path === `${API_PREFIX}/.well-known/openid-configuration`)).toBe(true);
    expect(provider.requests.some((r) => r.path === `${API_PREFIX}/oauth/jwks`)).toBe(true);
  });

  it("поддельный издатель: чужой sub, state, nonce, aud, iss, истёкший id_token и чужая подпись отклоняются без входа", async () => {
    const provider = await startProvider();
    const { app, db } = await makeApp({ issuer: provider.issuer });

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
        name: "чужой sub",
        location: "/login?why=wrong",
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
      });
      expect(response.statusCode, testCase.name).toBe(302);
      expect(response.headers.location, testCase.name).toBe(testCase.location);
      expect(setCookies(response.headers), testCase.name).toEqual([]);
      expect(sessionCount(db), testCase.name).toBe(0);
      if (prepared.expectTokenCall === false) {
        expect(provider.tokenRequests().length, testCase.name).toBe(beforeTokenCalls);
      }
    }
  });

  it("издатель недоступен, кука действующая: /api/state отвечает 200, вход в Taskless не ходит", async () => {
    const provider = await startProvider();
    const { app, db } = await makeApp({ issuer: provider.issuer });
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
    expect(me.json()).toEqual({ name: "Илья" });
    // Никаких запросов в Taskless при проверке сессии.
    expect(provider.requests.length).toBe(requestsBefore);
    expect(sessionCount(db)).toBe(1);

    // А новый вход при лежащем Taskless не начинается, даже если discovery
    // уже был закэширован предыдущим входом.
    const relogin = await app.inject({ method: "GET", url: "/auth/login" });
    expect(relogin.statusCode).toBe(302);
    expect(relogin.headers.location).toBe("/login?why=off");
  });

  it("выход удаляет вход из базы, старая кука даёт 401; вход старше 30 дней тоже 401", async () => {
    const provider = await startProvider();
    const clock = createClock();
    const { app, db } = await makeApp({ issuer: provider.issuer, clock });

    const first = await loginSuccess(app, provider, {}, "code-1");
    const oldKey = sessionKey(first.response);
    expect(sessionCount(db)).toBe(1);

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
    expect(sessionCount(db)).toBe(0);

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

    const insertRow = db.raw.prepare(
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
    const { app, db } = await makeApp({ issuer: provider.issuer });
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
    expect(sessionCount(db)).toBe(1);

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
    const { app, db } = await makeApp({ issuer: provider.issuer });
    const started = await startLogin(app);

    const cancelled = await callback(app, {
      error: "access_denied",
      state: started.state,
    });
    expect(cancelled.statusCode).toBe(302);
    expect(cancelled.headers.location).toBe("/login");
    expect(setCookies(cancelled.headers)).toEqual([]);
    expect(sessionCount(db)).toBe(0);

    provider.setNextToken(await provider.signToken({ nonce: started.nonce }));
    const replay = await callback(app, { code: "code-after-cancel", state: started.state });
    expect(replay.statusCode).toBe(302);
    expect(replay.headers.location).toBe("/login?why=wrong");
    expect(sessionCount(db)).toBe(0);
  });

  it("state/nonce/PKCE живут 10 минут и одноразовые: просроченный и повторный callback вход не создают", async () => {
    const provider = await startProvider();
    const clock = createClock();
    const { app, db } = await makeApp({ issuer: provider.issuer, clock });

    const expiredStarted = await startLogin(app);
    provider.setNextToken(await provider.signToken({ nonce: expiredStarted.nonce }));
    clock.advance(10 * 60 * 1000 + 1);
    const expired = await callback(app, {
      code: "code-expired",
      state: expiredStarted.state,
    });
    expect(expired.statusCode).toBe(302);
    expect(expired.headers.location).toBe("/login?why=wrong");
    expect(setCookies(expired.headers)).toEqual([]);
    expect(sessionCount(db)).toBe(0);

    const freshStarted = await startLogin(app);
    provider.setNextToken(await provider.signToken({ nonce: freshStarted.nonce }));
    const first = await callback(app, { code: "code-once", state: freshStarted.state });
    expect(first.statusCode).toBe(302);
    expect(first.headers.location).toBe("/");
    expect(sessionCount(db)).toBe(1);

    const replay = await callback(app, { code: "code-once", state: freshStarted.state });
    expect(replay.statusCode).toBe(302);
    expect(replay.headers.location).toBe("/login?why=wrong");
    expect(setCookies(replay.headers)).toEqual([]);
    expect(sessionCount(db)).toBe(1);
  });

  it("Taskless не ответил: discovery/токен/JWKS — /login?why=off без входа", async () => {
    const provider = await startProvider();
    const { app: discoveryApp, db: discoveryDb } = await makeApp({ issuer: provider.issuer });
    provider.setDiscoveryStatus(500);
    const discoveryFailed = await discoveryApp.inject({ method: "GET", url: "/auth/login" });
    expect(discoveryFailed.statusCode).toBe(302);
    expect(discoveryFailed.headers.location).toBe("/login?why=off");
    expect(sessionCount(discoveryDb)).toBe(0);

    const provider2 = await startProvider();
    const { app: tokenApp, db: tokenDb } = await makeApp({ issuer: provider2.issuer });
    const tokenStarted = await startLogin(tokenApp);
    provider2.setTokenRaw(503, "{}");
    const tokenFailed = await callback(tokenApp, { code: "code", state: tokenStarted.state });
    expect(tokenFailed.statusCode).toBe(302);
    expect(tokenFailed.headers.location).toBe("/login?why=off");
    expect(setCookies(tokenFailed.headers)).toEqual([]);
    expect(sessionCount(tokenDb)).toBe(0);

    const provider3 = await startProvider();
    const { app: jwksApp, db: jwksDb } = await makeApp({ issuer: provider3.issuer });
    const jwksStarted = await startLogin(jwksApp);
    provider3.setNextToken(await provider3.signToken({ nonce: jwksStarted.nonce }));
    provider3.setJwksStatus(500);
    const jwksFailed = await callback(jwksApp, { code: "code", state: jwksStarted.state });
    expect(jwksFailed.statusCode).toBe(302);
    expect(jwksFailed.headers.location).toBe("/login?why=off");
    expect(setCookies(jwksFailed.headers)).toEqual([]);
    expect(sessionCount(jwksDb)).toBe(0);

    const provider4 = await startProvider();
    const { app: downApp, db: downDb } = await makeApp({ issuer: provider4.issuer });
    await provider4.close();
    const down = await downApp.inject({ method: "GET", url: "/auth/login" });
    expect(down.statusCode).toBe(302);
    expect(down.headers.location).toBe("/login?why=off");
    expect(sessionCount(downDb)).toBe(0);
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
      ).rejects.toThrow(/PULT_OWNER_SUB.*PULT_OIDC_CLIENT_SECRET|PULT_OIDC_CLIENT_SECRET.*PULT_OWNER_SUB/);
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
