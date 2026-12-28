import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resourceSchema, type Resource } from "../contract/index.js";
import { buildSpaceAlertRuntime, runAlertTick, startAlertScheduler } from "./alerts.js";
import type { AlertConfig } from "./alerts.config.js";
import { listAlerts } from "./alerts.repo.js";
import { buildApp, openDb, type PultDb } from "./app.js";
import { hashSessionKey } from "./auth.js";
import {
  bootstrapOwnerSpace,
  createPerson,
  getHubMeta,
  hubDbPath,
  openHubDb,
  type HubDb,
  type Person,
} from "./hub.js";
import { upsertResource } from "./resources.repo.js";
import { isBlockedAddress } from "./safeFetch.js";
import { createSession } from "./sessions.repo.js";
import { setWebhookUrl } from "./settings.repo.js";
import { Spaces } from "./spaces.js";
import {
  buildTelegramAlertBody,
  buildTelegramChannel,
  consumeTelegramCode,
  createTelegramCode,
  createTelegramFetch,
  createTelegramService,
  getTelegramLink,
  hashTelegramCode,
  TELEGRAM_API_BASE,
  TELEGRAM_LONG_POLL_TIMEOUT_SEC,
  TELEGRAM_START_EXPIRED,
  TELEGRAM_START_NO_CODE,
  TELEGRAM_START_OK,
  TELEGRAM_STOP_OK,
  TELEGRAM_UPDATE_OFFSET_KEY,
  upsertTelegramLink,
} from "./telegram.js";
import { insertMeasurement } from "./telemetry.repo.js";

const OWNER = "owner-sub";
const FRIEND_A = "friend-a-sub";
const FRIEND_B = "friend-b-sub";
const ORIGIN = "http://127.0.0.1:3030";
const NOW = new Date("2026-11-18T10:00:00.000Z");
const DAY_MS = 86_400_000;
const TOKEN = "123456:SECRET_pult_bot_token";
const BOT_USERNAME = "pult_test_bot";

const AUTH = {
  version: "0.1.0",
  webDir: join(tmpdir(), "pult-tg-no-web"),
  ownerSub: OWNER,
  oidcIssuer: "https://taskless.ru/api",
  oidcClientId: "tl_pult",
  oidcClientSecret: "",
  publicUrl: ORIGIN,
};

const originalTelegramToken = process.env.PULT_TELEGRAM_BOT_TOKEN;
const dirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];
const servers: http.Server[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (originalTelegramToken === undefined) delete process.env.PULT_TELEGRAM_BOT_TOKEN;
  else process.env.PULT_TELEGRAM_BOT_TOKEN = originalTelegramToken;
});

const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDNDCCAhygAwIBAgIUVb8KE9GYKsH0oGX6RZY6Cwb09GwwDQYJKoZIhvcNAQEL
BQAwGzEZMBcGA1UEAwwQYXBpLnRlbGVncmFtLm9yZzAeFw0yNjEyMjgwNzU1MDla
Fw0zNjEyMjUwNzU1MDlaMBsxGTAXBgNVBAMMEGFwaS50ZWxlZ3JhbS5vcmcwggEi
MA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCekrLUZCwPt732LB9wCu5vkvCm
1l3gXhpdMewRLQZ0GLxiOt36BJuRaeaxvzc0KCaDDNltaUgsDGWuo0cTZLx7DDTC
4XTqWqy4Wq9Lr/Jem5SFEtXLiekyUVwn7mMQWanQiXHGKq7Y1HmyiUxGHdSQif/g
zvKt7+eP+g8OOK20KKoaCJ3T2qFboLqoGXk/N+A1y20awo5uZZkT4kgyG1UrCT0/
fNwvLHTlGZmRDA0OTCiEDn6qvBzM3jAvBGBKn1QRYSH4hzca6btyLAfoButYbOG0
6tg5YP9TfcbaawLt5QCF7wgDRoc1lLFVb/1+i+mnLiSTMSmHPrZt/Xg/2+bbAgMB
AAGjcDBuMB0GA1UdDgQWBBR620abvnBXdpf7a4VXwTf2alTDPjAfBgNVHSMEGDAW
gBR620abvnBXdpf7a4VXwTf2alTDPjAPBgNVHRMBAf8EBTADAQH/MBsGA1UdEQQU
MBKCEGFwaS50ZWxlZ3JhbS5vcmcwDQYJKoZIhvcNAQELBQADggEBAIMyxnyZfMuL
QKyopUO1WBa3sQeWQalqwXdye6AprmYCpAab4wE7BprvCbyU3eDSJxjidmr1n7gU
s2111+ngncrNJHZYfnh9AucytFn3XTeyyHUOnZdgvUO5fnf4rEHkVdrg5D5O9ec4
9W/EbmEm5Y1lq8JwLJUaWbn/OQpeMQ0jPpjXuysQ+GGq5anjrE3GnXF5gt7m8Zv4
Kc7guAoZ0x5DBbKAM35Edi7xjpSB0wHioZ80byBlkCVYnedpnLFiEMhhK78fh+MR
e7B+qrfq251P0AWkVzEN3Sw30o1pMHrxG5efKVmJgLa4FclwFjBA6pOWS1VHmBey
W85Y83ggEi0=
-----END CERTIFICATE-----`;

const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCekrLUZCwPt732
LB9wCu5vkvCm1l3gXhpdMewRLQZ0GLxiOt36BJuRaeaxvzc0KCaDDNltaUgsDGWu
o0cTZLx7DDTC4XTqWqy4Wq9Lr/Jem5SFEtXLiekyUVwn7mMQWanQiXHGKq7Y1Hmy
iUxGHdSQif/gzvKt7+eP+g8OOK20KKoaCJ3T2qFboLqoGXk/N+A1y20awo5uZZkT
4kgyG1UrCT0/fNwvLHTlGZmRDA0OTCiEDn6qvBzM3jAvBGBKn1QRYSH4hzca6bty
LAfoButYbOG06tg5YP9TfcbaawLt5QCF7wgDRoc1lLFVb/1+i+mnLiSTMSmHPrZt
/Xg/2+bbAgMBAAECggEAFD4J0g8PiNodx8UOJlFe6qNJUSLgTPn2R5tN1Ut4HW3i
7m8xUu8vpLpuFpagR2owsF39i3f7HJRgjpCNTC552QNP4OjC8f+tOMNqyTCmsekO
ZoZnAFqUiDXWm8pUnwuzH8nL2k4sj8Vf26inMfQw5FqZbWs9k3KijsCPF3OoyOyM
iUITH4+4Sgv5I1QxYrZYbUhuQczkzA+qEiFolPiw5ZnNBgnyhFV28ChfrpjBu2Nx
U5+Sxi+wlOy56Zp0s24fhgc5hAWAMBFPhHNL0VDoXOOgDBCY653JYVpSQfuOQEyf
+WLqFWy2GBKPy7H4T+qMfIVHAUXxDg2AbexBD10WYQKBgQDLAVFzzsAQ0k6tByp5
cx7D1dB1I/mfkDxYXCwE6UVXfvYzYo0beHwdgtJkF1m5Xz19/Vgo7x+IXDbix3zw
ultuF0DNwOyg/Eci1+li/bM06XOyG1RSMs8lwsIi8ldCveLbCZk3SBVu6E0qdl5R
BDaey0KWY7GrXeI3L5CCMwPiqQKBgQDH+AQUu8Kf558wt7hytA3/rvajMd51DOdl
v/1qr41KCnwZmKsxEYKlq53vMB7iw+P83nIVqekeHxhQNaPDGutfswzR8fz9YJ/L
KUKTJgk978zJhxX5IvHnTO6xbCcVMutPd/Z7WMH4ZIPvdFfeugQg9ylSIaNI6uuR
cBlklthz4wKBgGT6P+DiC6mSYu4wbVFCESCKf4l1HprfLRUqq/65ZfOSxLZkpBnx
AZPQWgTNlKTfmf/MgAjEgSPb8rU1U5GOsSH+0Q5Hk6y0MFJFoeLKnVSJdzI14+iL
O3zl9plZgExDlc8sZBkacwba6F9hx6J2/RBZvMJ/zoWWSor2zuPkql8ZAoGBALN5
QhBpxHBILnRHMGCigb3thqdJ5uMfRb/o5MWP8jt11ZQTlfJgSOXwdbtrcQ0Ny930
uGgBK51BQ00aF3TRAFfQF72Gdw3iXwi0a3AuPzU7uI1XlL0aRArY3ZKYAyvfm5qj
jLGAI/eQH2oW/ZaFVZdQveFdF3QmhG7wMZo6WOMJAoGAFlgY0Ao4LqgQm3dU9o62
E1xGj/GxWN6XLNQ7dWZYLCf8GVOztbgGtgrX0rWhy+gwt103iMQ0anIhKvv0HVUd
pq/1JdidGqh4bfEFF+e6PHvHPlxo07VaxkSqyXnSTWG9REt1N/IdnbNYCQOpj2KX
pfqjOHE/PPfLet/nh4DAwOE=
-----END PRIVATE KEY-----`;

const allowLocalAddress = (address: string): boolean =>
  address === "127.0.0.1" || !isBlockedAddress(address);

const localResolver = async () => [{ address: "127.0.0.1", family: 4 as const }];

async function listenServer(
  server: http.Server | https.Server,
): Promise<{ url: string; port: number }> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, port };
}

function serverResource(id: string, name = id): Resource {
  return resourceSchema.parse({
    id,
    kind: "server",
    name,
    price: null,
    currency: null,
    period: "month",
    paidUntil: "2026-12-01",
    payment: "manual",
    ownership: "own",
  });
}

function measurement(resourceId: string, measuredAt: string) {
  return {
    id: `m-${resourceId}-${measuredAt}`,
    resourceId,
    measuredAt,
    cpuPercent: 10,
    memoryUsedGb: 1,
    memoryTotalGb: 2,
    diskPercent: 20,
    containers: null,
    startedAt: null,
    rebootPending: false,
  };
}

function addSession(hub: HubDb, sub: string, cookieKey: string): void {
  createSession(hub, {
    id: hashSessionKey(cookieKey),
    sub,
    name: sub,
    createdAt: new Date(NOW.getTime() - 60_000).toISOString(),
    expiresAt: new Date(NOW.getTime() + 30 * DAY_MS).toISOString(),
  });
}

function cookie(key: string): Record<string, string> {
  return { cookie: `pult_session=${key}`, origin: ORIGIN };
}

type World = {
  dir: string;
  ownerDb: PultDb;
  hub: HubDb;
  spaces: Spaces;
  owner: Person;
  friendA: Person;
  friendB: Person;
  dbA: PultDb;
  dbB: PultDb;
};

function setupWorld(): World {
  const dir = mkdtempSync(join(tmpdir(), "pult-tg-"));
  dirs.push(dir);
  const legacyPath = join(dir, "pult.sqlite");
  const ownerDb = openDb(legacyPath);
  const hub = openHubDb(hubDbPath(legacyPath));
  const boot = bootstrapOwnerSpace({
    hub,
    legacyDb: ownerDb,
    ownerSub: OWNER,
    now: NOW,
  });
  const friendA = createPerson(hub, {
    sub: FRIEND_A,
    name: "Друг A",
    createdAt: NOW.toISOString(),
  });
  const friendB = createPerson(hub, {
    sub: FRIEND_B,
    name: "Друг B",
    createdAt: NOW.toISOString(),
  });
  const spaces = new Spaces({
    baseDir: dir,
    legacy: { spaceId: boot.person.spaceId, dbPath: legacyPath },
  });
  const dbA = spaces.open(friendA.spaceId);
  const dbB = spaces.open(friendB.spaceId);
  closers.push(() => {
    spaces.closeAll();
    hub.close();
    ownerDb.close();
  });
  return { dir, ownerDb, hub, spaces, owner: boot.person, friendA, friendB, dbA, dbB };
}

async function makeApp(
  world: World,
  options: {
    fetch?: typeof fetch;
    now?: () => Date;
    logger?: { level: string; stream: NodeJS.WritableStream };
    alerts?: Record<string, unknown>;
  } = {},
) {
  const app = await buildApp({
    db: world.ownerDb,
    hub: world.hub,
    spaces: world.spaces,
    config: AUTH,
    now: options.now ?? (() => NOW),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.fetch || options.alerts
      ? {
          alerts: {
            ...(options.fetch ? { fetch: options.fetch } : {}),
            ...(options.alerts ?? {}),
          } as never,
        }
      : {}),
  });
  await app.ready();
  closers.push(async () => {
    await app.close();
  });
  return app;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function hanging(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    signal?.addEventListener("abort", () => reject(abortError()), { once: true });
  });
}

type BotCall = {
  method: string;
  url: string;
  body: Record<string, unknown>;
};

function createTelegramBotMock(options: {
  username?: string;
  sendStatus?: number | (() => number);
  failSend?: Error;
} = {}) {
  const calls: BotCall[] = [];
  const queue: unknown[] = [];
  const waiters: Array<(updates: unknown[]) => void> = [];

  const enqueue = (update: unknown) => {
    const waiter = waiters.shift();
    if (waiter) waiter([update]);
    else queue.push(update);
  };

  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = url.slice(url.lastIndexOf("/") + 1);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method, url, body });
    if (method === "getMe") {
      return jsonResponse({
        ok: true,
        result: { id: 1, is_bot: true, username: options.username ?? BOT_USERNAME },
      });
    }
    if (method === "getUpdates") {
      if (queue.length > 0) return jsonResponse({ ok: true, result: [queue.shift()] });
      return await new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(abortError());
          return;
        }
        signal?.addEventListener("abort", () => reject(abortError()), { once: true });
        waiters.push((updates) => resolve(jsonResponse({ ok: true, result: updates })));
      });
    }
    if (method === "sendMessage") {
      if (options.failSend) throw options.failSend;
      const status =
        typeof options.sendStatus === "function"
          ? options.sendStatus()
          : (options.sendStatus ?? 200);
      if (status >= 200 && status < 300) {
        return jsonResponse({ ok: true, result: { message_id: calls.length } }, status);
      }
      return jsonResponse({ ok: false, error_code: status, description: "error" }, status);
    }
    return jsonResponse({ ok: false, description: "unknown method" }, 404);
  }) as typeof fetch;

  return {
    fn,
    calls,
    enqueue,
    sendMessages: () => calls.filter((call) => call.method === "sendMessage"),
  };
}

async function waitForBotReady(bot: ReturnType<typeof createTelegramBotMock>) {
  await vi.waitFor(() => {
    expect(bot.calls.some((call) => call.method === "getUpdates")).toBe(true);
  });
}

describe("server/telegram", () => {
  it("критерий 1: человек A получает ссылку, /start с кодом A из личного чата привязывает; повтор из другого чата не меняет A и отвечает «Ссылка устарела»", async () => {
    process.env.PULT_TELEGRAM_BOT_TOKEN = TOKEN;
    const world = setupWorld();
    addSession(world.hub, OWNER, "cookie-owner");
    addSession(world.hub, FRIEND_A, "cookie-a");
    addSession(world.hub, FRIEND_B, "cookie-b");
    const bot = createTelegramBotMock();
    const app = await makeApp(world, { fetch: bot.fn });
    await waitForBotReady(bot);

    const linkResponse = await app.inject({
      method: "POST",
      url: "/api/telegram/link",
      headers: cookie("cookie-a"),
    });
    expect(linkResponse.statusCode).toBe(201);
    expect(linkResponse.headers["cache-control"]).toBe("no-store");
    const created = linkResponse.json() as { url: string; expiresAt: string };
    expect(created.url).toMatch(new RegExp(`^https://t\\.me/${BOT_USERNAME}\\?start=`));
    expect(created.expiresAt).toBe(new Date(NOW.getTime() + 15 * 60_000).toISOString());
    const code = new URL(created.url).searchParams.get("start") ?? "";
    expect(code.length).toBeGreaterThan(0);
    expect(code.length).toBeLessThanOrEqual(64);

    // В базе только SHA-256 кода, не сам код.
    const rows = world.hub.raw.prepare("SELECT * FROM telegram_codes").all() as Array<{
      code_hash: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.code_hash).toBe(hashTelegramCode(code));
    expect(JSON.stringify(rows)).not.toContain(code);

    bot.enqueue({
      update_id: 1,
      message: {
        message_id: 1,
        chat: { id: 111, type: "private", username: "user_a" },
        from: { id: 111, username: "user_a" },
        text: `/start ${code}`,
      },
    });
    await vi.waitFor(() => {
      expect(bot.sendMessages().some((call) => String(call.body.chat_id) === "111")).toBe(true);
    });
    expect(bot.sendMessages().find((call) => String(call.body.chat_id) === "111")?.body.text).toBe(
      TELEGRAM_START_OK,
    );

    const getA = await app.inject({
      method: "GET",
      url: "/api/telegram",
      headers: cookie("cookie-a"),
    });
    expect(getA.statusCode).toBe(200);
    expect(getA.json()).toEqual({
      available: true,
      link: { username: "user_a", linkedAt: NOW.toISOString() },
    });
    const getB = await app.inject({
      method: "GET",
      url: "/api/telegram",
      headers: cookie("cookie-b"),
    });
    expect(getB.json()).toEqual({ available: true, link: null });

    bot.enqueue({
      update_id: 2,
      message: {
        message_id: 2,
        chat: { id: 222, type: "private", username: "user_b" },
        from: { id: 222, username: "user_b" },
        text: `/start ${code}`,
      },
    });
    await vi.waitFor(() => {
      expect(bot.sendMessages().some((call) => String(call.body.chat_id) === "222")).toBe(true);
    });
    expect(bot.sendMessages().find((call) => String(call.body.chat_id) === "222")?.body.text).toBe(
      TELEGRAM_START_EXPIRED,
    );
    expect(getTelegramLink(world.hub, world.friendA.spaceId)).toMatchObject({
      chatId: "111",
      username: "user_a",
    });
    expect(getTelegramLink(world.hub, world.friendB.spaceId)).toBeNull();
  });

  it("ответы бота /start и /stop идут на языке пространства", async () => {
    process.env.PULT_TELEGRAM_BOT_TOKEN = TOKEN;
    const world = setupWorld();
    world.hub.raw.prepare("UPDATE people SET locale = 'en' WHERE sub = ?").run(FRIEND_A);
    const bot = createTelegramBotMock();
    const app = await makeApp(world, { fetch: bot.fn });
    await waitForBotReady(bot);
    const { code } = createTelegramCode(world.hub, {
      spaceId: world.friendA.spaceId,
      now: NOW,
    });
    bot.enqueue({
      update_id: 1,
      message: {
        message_id: 1,
        chat: { id: 444, type: "private", username: "user_a" },
        from: { id: 444, username: "user_a" },
        text: `/start ${code}`,
      },
    });
    await vi.waitFor(() => {
      expect(bot.sendMessages().some((call) => String(call.body.chat_id) === "444")).toBe(true);
    });
    const startReply = bot.sendMessages().find((call) => String(call.body.chat_id) === "444");
    expect(startReply?.body.text).toBe("Done. Pult alerts will arrive here.");

    bot.enqueue({
      update_id: 2,
      message: {
        message_id: 2,
        chat: { id: 444, type: "private", username: "user_a" },
        from: { id: 444, username: "user_a" },
        text: "/stop",
      },
    });
    await vi.waitFor(() => {
      expect(
        bot
          .sendMessages()
          .some(
            (call) =>
              String(call.body.chat_id) === "444" &&
              String(call.body.text).includes("Disconnected"),
          ),
      ).toBe(true);
    });
    expect(getTelegramLink(world.hub, world.friendA.spaceId)).toBeNull();
    expect(app).toBeDefined();
  });

  it("критерий 2: у A Telegram, у B свой вебхук, у владельца вебхук из окружения — каждая тревога уходит в свой канал", async () => {
    const world = setupWorld();
    upsertTelegramLink(world.hub, {
      spaceId: world.friendA.spaceId,
      chatId: "111",
      username: "user_a",
      linkedAt: NOW.toISOString(),
    });
    // Владелец тоже привязал Telegram, но вебхук окружения важнее.
    upsertTelegramLink(world.hub, {
      spaceId: world.owner.spaceId,
      chatId: "999",
      username: "owner_tg",
      linkedAt: NOW.toISOString(),
    });
    setWebhookUrl(world.dbB, "https://hooks-b.example/secret-b");

    for (const [db, id, name] of [
      [world.ownerDb, "owner-srv", "Сервер владельца"],
      [world.dbA, "a-srv", "Сервер A"],
      [world.dbB, "b-srv", "Сервер B"],
    ] as const) {
      upsertResource(db, serverResource(id, name));
      insertMeasurement(db, measurement(id, "2026-11-18T09:50:00.000Z"));
    }

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};
      calls.push({ url, body });
      if (url.includes("api.telegram.org")) {
        return jsonResponse({ ok: true, result: { message_id: 1 } });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const config: AlertConfig = {
      webhookUrl: "https://owner-env.example/hook",
      publicUrl: "https://pult.example",
      smtp: null,
      mailTo: null,
      telegramBotToken: TOKEN,
    };
    const stop = startAlertScheduler({
      hub: world.hub,
      spaces: world.spaces,
      ownerSub: OWNER,
      config,
      overrides: { fetch: fetchFn },
      now: () => NOW,
      intervalMs: 10,
      onError: () => {},
    });
    try {
      await vi.waitFor(() => {
        expect(
          calls.some(
            (call) => call.url.includes("/sendMessage") && String(call.body.chat_id) === "111",
          ),
        ).toBe(true);
        expect(calls.some((call) => call.url === "https://hooks-b.example/secret-b")).toBe(true);
        expect(calls.some((call) => call.url === "https://owner-env.example/hook")).toBe(true);
      });
    } finally {
      stop();
    }

    const telegramCalls = calls.filter((call) => call.url.includes("/sendMessage"));
    expect(telegramCalls).toHaveLength(1);
    expect(telegramCalls[0]!.body.chat_id).toBe("111");
    expect(telegramCalls[0]!.body.text).toContain("Сервер A");
    expect(telegramCalls[0]!.body.text).not.toContain("Сервер B");
    expect(telegramCalls[0]!.body.parse_mode).toBeUndefined();
    expect(telegramCalls[0]!.body.reply_markup).toEqual({
      inline_keyboard: [[{ text: "Открыть Пульт", url: "https://pult.example" }]],
    });
    expect(calls.some((call) => String(call.body.chat_id) === "999")).toBe(false);

    const hookB = calls.filter((call) => call.url === "https://hooks-b.example/secret-b");
    expect(hookB).toHaveLength(1);
    expect(hookB[0]!.body.text).toContain("Сервер B");
    expect(hookB[0]!.body.text).not.toContain("Сервер A");

    const ownerCall = calls.filter((call) => call.url === "https://owner-env.example/hook");
    expect(ownerCall).toHaveLength(1);
    expect(ownerCall[0]!.body.text).toContain("Сервер владельца");
  });

  it("язык тревоги без выбора в настройках берётся из последнего входа человека в hub", async () => {
    const world = setupWorld();
    world.hub.raw.prepare("UPDATE people SET locale = 'en' WHERE sub = ?").run(FRIEND_A);
    setWebhookUrl(world.dbA, "https://hooks-a.example/hook");
    upsertResource(world.dbA, serverResource("shop-alpha", "shop-alpha"));
    insertMeasurement(world.dbA, measurement("shop-alpha", "2026-11-18T09:50:00.000Z"));

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({
        url,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const config: AlertConfig = {
      webhookUrl: null,
      publicUrl: "https://pult.example",
      smtp: null,
      mailTo: null,
    };
    const stop = startAlertScheduler({
      hub: world.hub,
      spaces: world.spaces,
      ownerSub: OWNER,
      config,
      overrides: { fetch: fetchFn },
      now: () => NOW,
      intervalMs: 10,
      onError: () => {},
    });
    try {
      await vi.waitFor(() => {
        expect(calls.some((call) => call.url === "https://hooks-a.example/hook")).toBe(true);
      });
    } finally {
      stop();
    }
    const call = calls.find((item) => item.url === "https://hooks-a.example/hook")!;
    expect(call.body.title).toBe("Server is not responding");
    expect(String(call.body.text)).toContain("shop-alpha has not responded for");
    expect(String(call.body.text)).not.toMatch(/[а-яё]/i);
    expect(call.body.link).toEqual({ url: "https://pult.example", label: "Open Pult" });
  });

  it("критерий 3: просроченный код и группа не привязывают; /stop и 403 снимают привязку, следующая тревога в чат не идёт", async () => {
    process.env.PULT_TELEGRAM_BOT_TOKEN = TOKEN;
    const world = setupWorld();
    addSession(world.hub, FRIEND_A, "cookie-a");
    const bot = createTelegramBotMock();
    let clock = new Date(NOW);
    const app = await makeApp(world, { fetch: bot.fn, now: () => clock });
    await waitForBotReady(bot);

    // Код старше 15 минут.
    const firstLink = await app.inject({
      method: "POST",
      url: "/api/telegram/link",
      headers: cookie("cookie-a"),
    });
    const expiredCode = new URL((firstLink.json() as { url: string }).url).searchParams.get(
      "start",
    )!;
    clock = new Date(NOW.getTime() + 15 * 60_000 + 1);
    bot.enqueue({
      update_id: 1,
      message: {
        message_id: 1,
        chat: { id: 111, type: "private" },
        from: { id: 111, username: "user_a" },
        text: `/start ${expiredCode}`,
      },
    });
    await vi.waitFor(() => {
      expect(bot.sendMessages().some((call) => String(call.body.chat_id) === "111")).toBe(true);
    });
    expect(bot.sendMessages()[0]?.body.text).toBe(TELEGRAM_START_EXPIRED);
    expect(getTelegramLink(world.hub, world.friendA.spaceId)).toBeNull();

    // Свежий код: из группы не привязываем, из личного чата — привязываем.
    const secondLink = await app.inject({
      method: "POST",
      url: "/api/telegram/link",
      headers: cookie("cookie-a"),
    });
    const freshCode = new URL((secondLink.json() as { url: string }).url).searchParams.get(
      "start",
    )!;
    bot.enqueue({
      update_id: 2,
      message: {
        message_id: 2,
        chat: { id: -100, type: "group", title: "Группа" },
        from: { id: 111, username: "user_a" },
        text: `/start ${freshCode}`,
      },
    });
    await vi.waitFor(() => {
      expect(getHubMeta(world.hub, TELEGRAM_UPDATE_OFFSET_KEY)).toBe("3");
    });
    expect(bot.sendMessages().some((call) => String(call.body.chat_id) === "-100")).toBe(false);
    expect(getTelegramLink(world.hub, world.friendA.spaceId)).toBeNull();

    const beforePrivate = bot.sendMessages().length;
    bot.enqueue({
      update_id: 3,
      message: {
        message_id: 3,
        chat: { id: 111, type: "private", username: "user_a" },
        from: { id: 111, username: "user_a" },
        text: `/start ${freshCode}`,
      },
    });
    await vi.waitFor(() => {
      expect(bot.sendMessages().length).toBeGreaterThan(beforePrivate);
    });
    expect(bot.sendMessages().at(-1)?.body.text).toBe(TELEGRAM_START_OK);
    expect(getTelegramLink(world.hub, world.friendA.spaceId)).toMatchObject({ chatId: "111" });

    // /stop снимает привязку и отвечает.
    const beforeStop = bot.sendMessages().length;
    bot.enqueue({
      update_id: 4,
      message: {
        message_id: 4,
        chat: { id: 111, type: "private", username: "user_a" },
        from: { id: 111, username: "user_a" },
        text: "/stop",
      },
    });
    await vi.waitFor(() => {
      expect(bot.sendMessages().length).toBeGreaterThan(beforeStop);
    });
    expect(bot.sendMessages().at(-1)?.body.text).toBe(TELEGRAM_STOP_OK);
    expect(getTelegramLink(world.hub, world.friendA.spaceId)).toBeNull();

    // После /stop тревога в этот чат не отправляется (канала нет — skipped).
    upsertResource(world.dbA, serverResource("srv-a", "Сервер A"));
    insertMeasurement(world.dbA, measurement("srv-a", "2026-11-18T09:50:00.000Z"));
    const alertCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const alertFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      alertCalls.push({
        url,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const config: AlertConfig = {
      webhookUrl: null,
      publicUrl: "https://pult.example",
      smtp: null,
      mailTo: null,
      telegramBotToken: TOKEN,
    };
    clock = new Date(NOW);
    await runAlertTick(
      world.dbA,
      NOW,
      buildSpaceAlertRuntime({
        config,
        isOwner: false,
        spaceWebhookUrl: null,
        telegram: buildTelegramChannel(world.hub, world.friendA.spaceId, TOKEN),
        overrides: { fetch: alertFetch },
      }),
    );
    expect(alertCalls).toEqual([]);
    expect(listAlerts(world.dbA)[0]).toMatchObject({ status: "skipped", attempts: 0 });

    // Снова привязываем чат 111 и получаем 403 от sendMessage.
    const thirdLink = await app.inject({
      method: "POST",
      url: "/api/telegram/link",
      headers: cookie("cookie-a"),
    });
    const thirdCode = new URL((thirdLink.json() as { url: string }).url).searchParams.get("start")!;
    const beforeRelink = bot.sendMessages().length;
    bot.enqueue({
      update_id: 5,
      message: {
        message_id: 5,
        chat: { id: 111, type: "private", username: "user_a" },
        from: { id: 111, username: "user_a" },
        text: `/start ${thirdCode}`,
      },
    });
    await vi.waitFor(() => {
      expect(bot.sendMessages().length).toBeGreaterThan(beforeRelink);
    });
    expect(getTelegramLink(world.hub, world.friendA.spaceId)).toMatchObject({ chatId: "111" });

    const forbiddenCalls: Array<{ body: Record<string, unknown> }> = [];
    const forbiddenFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes("/sendMessage")) {
        forbiddenCalls.push({ body });
        return jsonResponse({ ok: false, error_code: 403, description: "Forbidden" }, 403);
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    upsertResource(world.dbA, serverResource("srv-2", "Сервер 2"));
    insertMeasurement(world.dbA, measurement("srv-2", "2026-11-18T09:50:00.000Z"));
    await runAlertTick(
      world.dbA,
      new Date(NOW.getTime() + 60_000),
      buildSpaceAlertRuntime({
        config,
        isOwner: false,
        spaceWebhookUrl: null,
        telegram: buildTelegramChannel(world.hub, world.friendA.spaceId, TOKEN),
        overrides: { fetch: forbiddenFetch },
      }),
    );
    expect(forbiddenCalls).toHaveLength(1);
    expect(forbiddenCalls[0]!.body.chat_id).toBe("111");
    expect(getTelegramLink(world.hub, world.friendA.spaceId)).toBeNull();
    expect(listAlerts(world.dbA).find((alert) => alert.lastError !== null)?.lastError).toBe(
      "Telegram отключён: бот заблокирован",
    );

    // Следующая тревога в этот чат уже не отправляется.
    upsertResource(world.dbA, serverResource("srv-3", "Сервер 3"));
    insertMeasurement(world.dbA, measurement("srv-3", "2026-11-18T09:50:00.000Z"));
    const callsAfter403 = forbiddenCalls.length;
    await runAlertTick(
      world.dbA,
      new Date(NOW.getTime() + 120_000),
      buildSpaceAlertRuntime({
        config,
        isOwner: false,
        spaceWebhookUrl: null,
        telegram: buildTelegramChannel(world.hub, world.friendA.spaceId, TOKEN),
        overrides: { fetch: forbiddenFetch },
      }),
    );
    expect(forbiddenCalls).toHaveLength(callsAfter403);
  });

  it("критерий 4: ошибка fetch с полным адресом и токеном не попадает в журнал, error тревоги и ответ /api/alerts/test", async () => {
    process.env.PULT_TELEGRAM_BOT_TOKEN = TOKEN;
    const world = setupWorld();
    addSession(world.hub, OWNER, "cookie-owner");
    upsertTelegramLink(world.hub, {
      spaceId: world.owner.spaceId,
      chatId: "555",
      username: "owner_tg",
      linkedAt: NOW.toISOString(),
    });
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    const failingFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      throw new Error(`fetch failed: ${url}`);
    }) as typeof fetch;
    const app = await buildApp({
      db: world.ownerDb,
      hub: world.hub,
      spaces: world.spaces,
      config: AUTH,
      now: () => NOW,
      logger: { level: "error", stream },
      alerts: {
        webhookUrl: null,
        publicUrl: "https://pult.example",
        fetch: failingFetch,
        mailer: null,
      },
    });
    closers.push(async () => {
      await app.close();
    });
    app.get("/boom", async () => {
      throw new Error(`boom: https://api.telegram.org/bot${TOKEN}/sendMessage`);
    });
    await app.ready();
    await vi.waitFor(() => {
      expect(chunks.join("")).toContain("getMe");
    });
    const boom = await app.inject({ method: "GET", url: "/boom" });
    expect(boom.statusCode).toBe(500);

    // error тревоги при доставке в Telegram.
    upsertResource(world.ownerDb, serverResource("owner-srv", "Сервер владельца"));
    insertMeasurement(world.ownerDb, measurement("owner-srv", "2026-11-18T09:50:00.000Z"));
    const config: AlertConfig = {
      webhookUrl: null,
      publicUrl: "https://pult.example",
      smtp: null,
      mailTo: null,
      telegramBotToken: TOKEN,
    };
    await runAlertTick(
      world.ownerDb,
      NOW,
      buildSpaceAlertRuntime({
        config,
        isOwner: true,
        spaceWebhookUrl: null,
        telegram: buildTelegramChannel(world.hub, world.owner.spaceId, TOKEN),
        overrides: { fetch: failingFetch },
      }),
    );
    const failedAlert = listAlerts(world.ownerDb).find((alert) => alert.lastError !== null);
    expect(failedAlert?.lastError).toBe("Telegram недоступен");
    expect(failedAlert?.lastError ?? "").not.toContain(TOKEN);

    // Ответ /api/alerts/test тоже без токена и адреса.
    const testResponse = await app.inject({
      method: "POST",
      url: "/api/alerts/test",
      headers: cookie("cookie-owner"),
    });
    expect(testResponse.statusCode).toBe(200);
    expect(testResponse.json()).toEqual({
      delivered: false,
      ok: false,
      error: "Telegram недоступен",
    });
    expect(testResponse.body).not.toContain(TOKEN);
    expect(testResponse.body).not.toContain("api.telegram.org");

    const journal = chunks.join("");
    expect(journal.length).toBeGreaterThan(0);
    expect(journal).not.toContain(TOKEN);
    expect(journal).not.toContain("api.telegram.org");
  });

  it("критерий 5: без PULT_TELEGRAM_BOT_TOKEN к Telegram нет ни одного запроса, GET available=false, POST link 503", async () => {
    delete process.env.PULT_TELEGRAM_BOT_TOKEN;
    const world = setupWorld();
    addSession(world.hub, FRIEND_A, "cookie-a");
    const fetchMock = vi.fn(async () => {
      throw new Error("к Telegram ходить нельзя");
    });
    const app = await makeApp(world, { fetch: fetchMock as unknown as typeof fetch });

    const getResponse = await app.inject({
      method: "GET",
      url: "/api/telegram",
      headers: cookie("cookie-a"),
    });
    expect(getResponse.statusCode).toBe(200);
    expect(getResponse.json()).toEqual({ available: false, link: null });

    const linkResponse = await app.inject({
      method: "POST",
      url: "/api/telegram/link",
      headers: cookie("cookie-a"),
    });
    expect(linkResponse.statusCode).toBe(503);
    expect(linkResponse.json()).toEqual({ error: "telegram_unavailable" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("код одноразовый, новый отменяет прежний, DELETE снимает привязку и неиспользованные коды", async () => {
    process.env.PULT_TELEGRAM_BOT_TOKEN = TOKEN;
    const world = setupWorld();
    addSession(world.hub, FRIEND_A, "cookie-a");
    const bot = createTelegramBotMock();
    const app = await makeApp(world, { fetch: bot.fn });
    await waitForBotReady(bot);

    const first = await app.inject({
      method: "POST",
      url: "/api/telegram/link",
      headers: cookie("cookie-a"),
    });
    const code1 = new URL((first.json() as { url: string }).url).searchParams.get("start")!;
    const second = await app.inject({
      method: "POST",
      url: "/api/telegram/link",
      headers: cookie("cookie-a"),
    });
    const code2 = new URL((second.json() as { url: string }).url).searchParams.get("start")!;
    expect(code1).not.toBe(code2);
    const codes = world.hub.raw.prepare("SELECT * FROM telegram_codes").all();
    expect(codes).toHaveLength(1);
    expect(consumeTelegramCode(world.hub, code1, NOW)).toBeNull();
    expect(consumeTelegramCode(world.hub, code2, NOW)).toBe(world.friendA.spaceId);
    expect(consumeTelegramCode(world.hub, code2, NOW)).toBeNull();

    upsertTelegramLink(world.hub, {
      spaceId: world.friendA.spaceId,
      chatId: "111",
      username: "user_a",
      linkedAt: NOW.toISOString(),
    });
    createTelegramCode(world.hub, { spaceId: world.friendA.spaceId, now: NOW });
    const del = await app.inject({
      method: "DELETE",
      url: "/api/telegram",
      headers: cookie("cookie-a"),
    });
    expect(del.statusCode).toBe(204);
    expect(getTelegramLink(world.hub, world.friendA.spaceId)).toBeNull();
    const leftCodes = world.hub.raw
      .prepare("SELECT COUNT(*) AS c FROM telegram_codes WHERE space_id = ?")
      .get(world.friendA.spaceId) as { c: number };
    expect(Number(leftCodes.c)).toBe(0);
  });

  it("offset getUpdates хранится в hub_meta и переживает перезапуск; /start без кода отвечает подсказкой", async () => {
    const world = setupWorld();
    const updateBodies: Array<Record<string, unknown>> = [];
    let firstPoll = true;
    const fetch1 = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = url.slice(url.lastIndexOf("/") + 1);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (method === "getMe") {
        return jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: BOT_USERNAME } });
      }
      if (method === "getUpdates") {
        updateBodies.push(body);
        if (firstPoll) {
          firstPoll = false;
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 41,
                message: {
                  message_id: 1,
                  chat: { id: 333, type: "private" },
                  from: { id: 333, username: "no_code" },
                  text: "/start",
                },
              },
            ],
          });
        }
        return await hanging(init?.signal);
      }
      if (method === "sendMessage") {
        return jsonResponse({ ok: true, result: { message_id: 1 } });
      }
      return jsonResponse({ ok: false }, 404);
    }) as typeof fetch;
    const service1 = createTelegramService({
      hub: world.hub,
      token: TOKEN,
      fetchImpl: fetch1,
      now: () => NOW,
      initialBackoffMs: 5,
    });
    service1.start();
    await vi.waitFor(() => {
      expect(getHubMeta(world.hub, TELEGRAM_UPDATE_OFFSET_KEY)).toBe("42");
    });
    await service1.stop();
    expect(updateBodies[0]?.offset).toBeUndefined();
    expect(updateBodies[0]?.timeout).toBe(TELEGRAM_LONG_POLL_TIMEOUT_SEC);
    expect(updateBodies[0]?.allowed_updates).toEqual(["message", "my_chat_member"]);

    let secondBody: Record<string, unknown> | null = null;
    const fetch2 = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = url.slice(url.lastIndexOf("/") + 1);
      if (method === "getMe") {
        return jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: BOT_USERNAME } });
      }
      if (method === "getUpdates") {
        secondBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        return await hanging(init?.signal);
      }
      return jsonResponse({ ok: true, result: { message_id: 1 } });
    }) as typeof fetch;
    const service2 = createTelegramService({
      hub: world.hub,
      token: TOKEN,
      fetchImpl: fetch2,
      now: () => NOW,
      initialBackoffMs: 5,
    });
    service2.start();
    await vi.waitFor(() => {
      expect(secondBody).not.toBeNull();
    });
    expect(secondBody!.offset).toBe(42);
    await service2.stop();
  });

  it("ссылка не https (localhost) уходит строкой в тексте без inline_keyboard; https — кнопкой", () => {
    const http = buildTelegramAlertBody({
      title: "Заголовок",
      text: "Текст",
      link: { url: "http://127.0.0.1:3030", label: "Открыть Пульт" },
    });
    expect(http.replyMarkup).toBeUndefined();
    expect(http.text).toContain("Заголовок");
    expect(http.text).toContain("Текст");
    expect(http.text).toContain("http://127.0.0.1:3030");

    const https = buildTelegramAlertBody({
      title: "Заголовок",
      text: "Текст",
      link: { url: "https://pult.example/app", label: "Открыть Пульт" },
    });
    expect(https.text).toBe("Заголовок\nТекст");
    expect(https.replyMarkup).toEqual({
      inline_keyboard: [[{ text: "Открыть Пульт", url: "https://pult.example/app" }]],
    });
  });

  it("POST /api/alerts/test приглашённого: 403 без каналов, с Telegram — отправляет в sendMessage", async () => {
    process.env.PULT_TELEGRAM_BOT_TOKEN = TOKEN;
    const world = setupWorld();
    addSession(world.hub, FRIEND_A, "cookie-a");
    addSession(world.hub, FRIEND_B, "cookie-b");
    const bot = createTelegramBotMock();
    const app = await makeApp(world, { fetch: bot.fn });
    await waitForBotReady(bot);

    const noChannel = await app.inject({
      method: "POST",
      url: "/api/alerts/test",
      headers: cookie("cookie-b"),
    });
    expect(noChannel.statusCode).toBe(403);
    expect(noChannel.json()).toEqual({ error: "forbidden" });

    upsertTelegramLink(world.hub, {
      spaceId: world.friendA.spaceId,
      chatId: "111",
      username: "user_a",
      linkedAt: NOW.toISOString(),
    });
    const sent = await app.inject({
      method: "POST",
      url: "/api/alerts/test",
      headers: cookie("cookie-a"),
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toEqual({ delivered: true, ok: true });
    const testMessage = bot.sendMessages().find((call) => String(call.body.chat_id) === "111");
    expect(testMessage?.body.text).toContain("Проверка Пульта");
  });

  it("getMe повторяется после ошибки, а getUpdates переживает 409/5xx и 429 retry_after", async () => {
    const world = setupWorld();
    let getMeCalls = 0;
    const pollStatuses = [409, 500, 429];
    let getUpdatesCalls = 0;
    let stopped = false;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = url.slice(url.lastIndexOf("/") + 1);
      if (method === "getMe") {
        getMeCalls += 1;
        if (getMeCalls === 1) return jsonResponse({ ok: false, error_code: 500 }, 500);
        return jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: BOT_USERNAME } });
      }
      if (method === "getUpdates") {
        getUpdatesCalls += 1;
        const status = pollStatuses[getUpdatesCalls - 1];
        if (status === 409) return jsonResponse({ ok: false, error_code: 409 }, 409);
        if (status === 500) return jsonResponse({ ok: false, error_code: 500 }, 500);
        if (status === 429) {
          return jsonResponse(
            { ok: false, error_code: 429, parameters: { retry_after: 1 } },
            429,
          );
        }
        stopped = true;
        return await hanging(init?.signal);
      }
      return jsonResponse({ ok: true, result: { message_id: 1 } });
    }) as typeof fetch;
    const service = createTelegramService({
      hub: world.hub,
      token: TOKEN,
      fetchImpl,
      now: () => NOW,
      initialBackoffMs: 5,
    });
    service.start();
    await vi.waitFor(
      () => {
        expect(stopped).toBe(true);
      },
      { timeout: 4000 },
    );
    expect(getMeCalls).toBe(2);
    expect(getUpdatesCalls).toBe(4);
    await service.stop();
  });

  it("сообщения бота: /start без кода и прочий текст молчит, my_chat_member kicked снимает привязку", async () => {
    const world = setupWorld();
    upsertTelegramLink(world.hub, {
      spaceId: world.friendA.spaceId,
      chatId: "777",
      username: "user_a",
      linkedAt: NOW.toISOString(),
    });
    const sent: Array<Record<string, unknown>> = [];
    const updates = [
      {
        update_id: 1,
        message: {
          message_id: 1,
          chat: { id: 777, type: "private" },
          from: { id: 777, username: "user_a" },
          text: "/start",
        },
      },
      {
        update_id: 2,
        message: {
          message_id: 2,
          chat: { id: 777, type: "private" },
          from: { id: 777, username: "user_a" },
          text: "просто текст",
        },
      },
      {
        update_id: 3,
        my_chat_member: {
          chat: { id: 777, type: "private" },
          new_chat_member: { status: "kicked" },
        },
      },
    ];
    let polled = false;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = url.slice(url.lastIndexOf("/") + 1);
      if (method === "getMe") {
        return jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: BOT_USERNAME } });
      }
      if (method === "getUpdates") {
        if (!polled) {
          polled = true;
          return jsonResponse({ ok: true, result: updates });
        }
        return await hanging(init?.signal);
      }
      if (method === "sendMessage") {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return jsonResponse({ ok: true, result: { message_id: 1 } });
      }
      return jsonResponse({ ok: false }, 404);
    }) as typeof fetch;
    const service = createTelegramService({
      hub: world.hub,
      token: TOKEN,
      fetchImpl,
      now: () => NOW,
      initialBackoffMs: 5,
    });
    service.start();
    await vi.waitFor(() => {
      expect(getHubMeta(world.hub, TELEGRAM_UPDATE_OFFSET_KEY)).toBe("4");
    });
    await service.stop();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe(TELEGRAM_START_NO_CODE);
    expect(getTelegramLink(world.hub, world.friendA.spaceId)).toBeNull();
  });

  it("production-путь: buildApp с настоящим safeFetch читает getMe, available=true, POST /api/telegram/link — 201", async () => {
    process.env.PULT_TELEGRAM_BOT_TOKEN = TOKEN;
    const world = setupWorld();
    addSession(world.hub, FRIEND_A, "cookie-a");
    const methods: string[] = [];
    let markUpdatesStarted!: () => void;
    const updatesStarted = new Promise<void>((resolve) => {
      markUpdatesStarted = resolve;
    });
    const server = https.createServer(
      { cert: TEST_TLS_CERT, key: TEST_TLS_KEY },
      (request, response) => {
        let raw = "";
        request.on("data", (chunk: Buffer) => {
          raw += chunk.toString();
        });
        request.on("end", () => {
          const method = (request.url ?? "").split("/").pop() ?? "";
          methods.push(method);
          if (method === "getMe") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
              JSON.stringify({
                ok: true,
                result: { id: 1, is_bot: true, username: BOT_USERNAME },
              }),
            );
            return;
          }
          if (method === "getUpdates") {
            markUpdatesStarted();
            request.socket.on("close", () => {
              try {
                response.end();
              } catch {
                // соединение уже закрыто
              }
            });
            return;
          }
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
        });
      },
    );
    const { port } = await listenServer(server);
    // safeFetch сам не ходит на loopback: в тесте разрешаем локальный адрес,
    // а порт подменяем на местный сервер (api.telegram.org в URL остаётся).
    const originalRequest = https.request;
    vi.spyOn(https, "request").mockImplementation(((
      input: unknown,
      options: unknown,
      callback: unknown,
    ) => {
      if (input instanceof URL) {
        const rewritten = new URL(input.href);
        rewritten.port = String(port);
        return originalRequest.call(https, rewritten, options as https.RequestOptions, callback as never);
      }
      return (originalRequest as unknown as (...args: unknown[]) => http.ClientRequest).call(
        https,
        input,
        options,
        callback,
      );
    }) as typeof https.request);

    const fetchImpl = createTelegramFetch({
      checkAddress: allowLocalAddress,
      resolve: localResolver,
      ca: TEST_TLS_CERT,
    });
    const app = await buildApp({
      db: world.ownerDb,
      hub: world.hub,
      spaces: world.spaces,
      config: AUTH,
      now: () => NOW,
      alerts: { telegramFetch: fetchImpl },
    });
    await app.ready();
    closers.push(async () => {
      await app.close();
    });
    await updatesStarted;
    expect(methods).toContain("getMe");
    expect(methods).toContain("getUpdates");

    const getResponse = await app.inject({
      method: "GET",
      url: "/api/telegram",
      headers: cookie("cookie-a"),
    });
    expect(getResponse.statusCode).toBe(200);
    expect(getResponse.json()).toEqual({ available: true, link: null });

    const linkResponse = await app.inject({
      method: "POST",
      url: "/api/telegram/link",
      headers: cookie("cookie-a"),
    });
    expect(linkResponse.statusCode).toBe(201);
    expect((linkResponse.json() as { url: string }).url).toMatch(
      new RegExp(`^https://t\\.me/${BOT_USERNAME}\\?start=`),
    );
  });

  it("Telegram-fetch читает JSON и не режет длинный опрос 10-секундным таймаутом safeFetch", async () => {
    const server = http.createServer((request, response) => {
      const method = (request.url ?? "").split("/").pop() ?? "";
      if (method === "getMe") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: BOT_USERNAME } }),
        );
        return;
      }
      setTimeout(() => {
        if (response.writableEnded) return;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, result: [] }));
      }, 10_200);
    });
    const { url } = await listenServer(server);
    const fetchImpl = createTelegramFetch({ checkAddress: allowLocalAddress });

    const me = await fetchImpl(`${url}/bot${TOKEN}/getMe`, {
      method: "POST",
      body: "{}",
      signal: AbortSignal.timeout(15_000),
    });
    expect(await me.json()).toEqual({
      ok: true,
      result: { id: 1, is_bot: true, username: BOT_USERNAME },
    });

    const started = Date.now();
    const slow = await fetchImpl(`${url}/bot${TOKEN}/getUpdates`, {
      method: "POST",
      body: "{}",
      signal: AbortSignal.timeout(15_000),
    });
    expect(slow.status).toBe(200);
    expect(await slow.json()).toEqual({ ok: true, result: [] });
    expect(Date.now() - started).toBeGreaterThan(10_000);
  }, 20_000);

  it("Telegram-fetch читает getUpdates больше 64 КБ, сервис сдвигает offset и не клинит long poll", async () => {
    const world = setupWorld();
    const updates = Array.from({ length: 100 }, (_, index) => ({
      update_id: index + 1,
      message: {
        message_id: index + 1,
        chat: { id: 777, type: "private" },
        from: { id: 777, username: "user_a" },
        text: "x".repeat(2000),
      },
    }));
    const payload = JSON.stringify({ ok: true, result: updates });
    expect(payload.length).toBeGreaterThan(64 * 1024);
    let getUpdatesCalls = 0;
    const updateBodies: Array<Record<string, unknown>> = [];
    const server = http.createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk: Buffer) => {
        raw += chunk.toString();
      });
      request.on("end", () => {
        const method = (request.url ?? "").split("/").pop() ?? "";
        if (method === "getMe") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: BOT_USERNAME } }),
          );
          return;
        }
        if (method === "getUpdates") {
          getUpdatesCalls += 1;
          if (getUpdatesCalls === 1) {
            updateBodies.push(JSON.parse(raw) as Record<string, unknown>);
            response.writeHead(200, { "content-type": "application/json" });
            response.end(payload);
            return;
          }
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
      });
    });
    const { url } = await listenServer(server);
    const telegramFetchImpl = createTelegramFetch({ checkAddress: allowLocalAddress });
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return telegramFetchImpl(target.replace(TELEGRAM_API_BASE, url), init);
    }) as typeof fetch;
    const service = createTelegramService({
      hub: world.hub,
      token: TOKEN,
      fetchImpl,
      now: () => NOW,
      initialBackoffMs: 5,
    });
    service.start();
    await vi.waitFor(
      () => {
        expect(getHubMeta(world.hub, TELEGRAM_UPDATE_OFFSET_KEY)).toBe("101");
      },
      { timeout: 5000 },
    );
    await vi.waitFor(() => {
      expect(getUpdatesCalls).toBe(2);
    });
    await service.stop();
    expect(updateBodies[0]?.limit).toBe(100);
    expect(url).toContain("127.0.0.1");
  }, 15_000);

  it("обрезанное/невалидное тело 200 от getUpdates не считается успешным ответом", async () => {
    const world = setupWorld();
    const reports: string[] = [];
    let getUpdatesCalls = 0;
    let reportsAfterSecondCall: string[] | null = null;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = url.slice(url.lastIndexOf("/") + 1);
      if (method === "getMe") {
        return jsonResponse({ ok: true, result: { id: 1, is_bot: true, username: BOT_USERNAME } });
      }
      if (method === "getUpdates") {
        getUpdatesCalls += 1;
        if (getUpdatesCalls === 1) {
          return new Response('{"ok":true,"result":[{"update_id":', {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (getUpdatesCalls === 2) {
          reportsAfterSecondCall = [...reports];
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 7,
                message: {
                  message_id: 1,
                  chat: { id: 777, type: "private" },
                  from: { id: 777, username: "user_a" },
                  text: "просто текст",
                },
              },
            ],
          });
        }
        return await hanging(init?.signal);
      }
      return jsonResponse({ ok: true, result: { message_id: 1 } });
    }) as typeof fetch;
    const service = createTelegramService({
      hub: world.hub,
      token: TOKEN,
      fetchImpl,
      now: () => NOW,
      onError: (message) => reports.push(message),
      initialBackoffMs: 5,
    });
    service.start();
    await vi.waitFor(() => {
      expect(getHubMeta(world.hub, TELEGRAM_UPDATE_OFFSET_KEY)).toBe("8");
    });
    await service.stop();
    expect(getUpdatesCalls).toBeGreaterThanOrEqual(2);
    expect(reportsAfterSecondCall).toContain("Telegram: ответ getUpdates не разобран, повторю позже");
  });

  it("Telegram-тревога идёт через telegramFetch, а не через вебхуковый fetch", async () => {
    const world = setupWorld();
    upsertTelegramLink(world.hub, {
      spaceId: world.friendA.spaceId,
      chatId: "111",
      username: "user_a",
      linkedAt: NOW.toISOString(),
    });
    upsertResource(world.dbA, serverResource("a-srv", "Сервер A"));
    insertMeasurement(world.dbA, measurement("a-srv", "2026-11-18T09:50:00.000Z"));
    const webhookCalls: string[] = [];
    const telegramCalls: string[] = [];
    const webhookFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      webhookCalls.push(url);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const telegramFetchMock = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      telegramCalls.push(url);
      return jsonResponse({ ok: true, result: { message_id: 1 } });
    }) as typeof fetch;
    const config: AlertConfig = {
      webhookUrl: null,
      publicUrl: "https://pult.example",
      smtp: null,
      mailTo: null,
      telegramBotToken: TOKEN,
    };
    await runAlertTick(
      world.dbA,
      NOW,
      buildSpaceAlertRuntime({
        config,
        isOwner: false,
        spaceWebhookUrl: null,
        telegram: buildTelegramChannel(world.hub, world.friendA.spaceId, TOKEN),
        overrides: { fetch: webhookFetch, telegramFetch: telegramFetchMock },
      }),
    );
    expect(telegramCalls).toHaveLength(1);
    expect(telegramCalls[0]).toContain("/sendMessage");
    expect(webhookCalls).toEqual([]);
  });

  it("GET /auth/me отдаёт isOwner: true владельцу и isOwner: false приглашённому", async () => {
    const world = setupWorld();
    addSession(world.hub, OWNER, "cookie-owner");
    addSession(world.hub, FRIEND_A, "cookie-a");
    const app = await makeApp(world);

    const owner = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: cookie("cookie-owner"),
    });
    expect(owner.statusCode).toBe(200);
    expect(owner.json()).toEqual({ name: OWNER, isOwner: true });

    const friend = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: cookie("cookie-a"),
    });
    expect(friend.statusCode).toBe(200);
    expect(friend.json()).toEqual({ name: FRIEND_A, isOwner: false });
  });

  it("webhookSource: у приглашённого space, у владельца env; адреса нет в /api/state и PUT /api/settings", async () => {
    const world = setupWorld();
    addSession(world.hub, OWNER, "cookie-owner");
    addSession(world.hub, FRIEND_A, "cookie-a");
    const friendHook = "https://hooks-friend.example/secret-friend";
    const ownerEnvHook = "https://hooks-owner-env.example/secret-owner";
    setWebhookUrl(world.dbA, friendHook);
    const app = await makeApp(world, {
      alerts: { webhookUrl: ownerEnvHook, publicUrl: ORIGIN },
    });

    const ownerState = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: cookie("cookie-owner"),
    });
    expect(ownerState.statusCode).toBe(200);
    expect(ownerState.json().settings).toMatchObject({
      webhookConfigured: true,
      webhookSource: "env",
      webhookKind: "custom",
    });
    expect(ownerState.body).not.toContain(ownerEnvHook);
    expect(ownerState.body).not.toContain(friendHook);

    const friendState = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: cookie("cookie-a"),
    });
    expect(friendState.statusCode).toBe(200);
    expect(friendState.json().settings).toMatchObject({
      webhookConfigured: true,
      webhookSource: "space",
      webhookKind: "custom",
    });
    expect(friendState.body).not.toContain(friendHook);
    expect(friendState.body).not.toContain(ownerEnvHook);

    const friendPut = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: cookie("cookie-a"),
      payload: { webhookUrl: "https://hooks-friend.example/secret-friend-2" },
    });
    expect(friendPut.statusCode).toBe(200);
    expect(friendPut.json()).toMatchObject({
      webhookConfigured: true,
      webhookSource: "space",
      webhookKind: "custom",
    });
    expect(friendPut.body).not.toContain("secret-friend");

    const ownerPut = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: cookie("cookie-owner"),
      payload: { showForeign: false },
    });
    expect(ownerPut.statusCode).toBe(200);
    expect(ownerPut.json()).toMatchObject({
      webhookConfigured: true,
      webhookSource: "env",
      webhookKind: "custom",
    });
    expect(ownerPut.body).not.toContain(ownerEnvHook);
  });

  it("webhookKind: адрес Taskless по пути /api/hooks/tlhook_… даёт taskless, чужой https — custom; самого адреса нет в ответах", async () => {
    const world = setupWorld();
    addSession(world.hub, OWNER, "cookie-owner");
    addSession(world.hub, FRIEND_A, "cookie-a");
    const app = await makeApp(world);

    const taskless = "https://taskless.ru/api/hooks/tlhook_friend_secret_1";
    const setTaskless = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: cookie("cookie-a"),
      payload: { webhookUrl: taskless },
    });
    expect(setTaskless.statusCode).toBe(200);
    expect(setTaskless.json()).toMatchObject({
      webhookConfigured: true,
      webhookSource: "space",
      webhookKind: "taskless",
    });
    expect(setTaskless.body).not.toContain("tlhook_friend_secret_1");
    expect(setTaskless.body).not.toContain("taskless.ru");

    const stateTaskless = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: cookie("cookie-a"),
    });
    expect(stateTaskless.json().settings.webhookKind).toBe("taskless");
    expect(stateTaskless.body).not.toContain(taskless);

    const custom = "https://hooks.example/secret-custom-2";
    const setCustom = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: cookie("cookie-a"),
      payload: { webhookUrl: custom },
    });
    expect(setCustom.statusCode).toBe(200);
    expect(setCustom.json()).toMatchObject({
      webhookConfigured: true,
      webhookKind: "custom",
    });
    expect(setCustom.body).not.toContain("secret-custom-2");

    const stateCustom = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: cookie("cookie-a"),
    });
    expect(stateCustom.json().settings.webhookKind).toBe("custom");
    expect(stateCustom.body).not.toContain(custom);

    const cleared = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: cookie("cookie-a"),
      payload: { webhookUrl: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({
      webhookConfigured: false,
      webhookSource: null,
      webhookKind: null,
    });
  });
});
