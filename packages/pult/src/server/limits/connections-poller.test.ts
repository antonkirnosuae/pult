import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectionServiceEnabled,
  resourceSchema,
  type ConnectionService,
  type Resource,
} from "../../contract/index.js";
import { deleteConnection, listConnections, saveConnection } from "../connections.repo.js";
import { openDb, type PultDb } from "../db.js";
import {
  bootstrapOwnerSpace,
  createPerson,
  hubDbPath,
  openHubDb,
  type HubDb,
} from "../hub.js";
import { getResource, upsertResource } from "../resources.repo.js";
import { parseMasterKey, seal } from "../sealed-box.js";
import { Spaces } from "../spaces.js";
import {
  RECORDED_APIFY_LIMITS,
  RECORDED_ANYMODEL,
  RECORDED_DATAIMPULSE,
  RECORDED_DEEPGRAM_BALANCES,
  RECORDED_DEEPGRAM_PROJECTS,
  RECORDED_DEEPSEEK,
  RECORDED_FAL,
  RECORDED_MOBILPROXY_BALANCE,
  RECORDED_MOBILPROXY_PROXY,
  RECORDED_OPENROUTER,
  RECORDED_PROXYAPI,
  RECORDED_TWOCAPTCHA,
  RECORDED_UPCLOUD,
} from "./fixtures.js";
import { MAX_DEEPGRAM_PROJECTS } from "./deepgram.js";
import { MAX_LIMITS_RESPONSE_BYTES, createLimitsPoller } from "./poller.js";

const OWNER = "owner-sub";
const FRIEND = "friend-sub";
const NOW = new Date("2026-11-18T07:00:00.000Z");

const closers: Array<() => void> = [];

afterEach(() => {
  for (const close of closers.splice(0).reverse()) close();
});

type World = {
  dir: string;
  ownerDb: PultDb;
  friendDb: PultDb;
  hub: HubDb;
  spaces: Spaces;
  ownerSpaceId: string;
  friendSpaceId: string;
  master: Buffer;
};

function makeWorld(): World {
  const dir = mkdtempSync(join(tmpdir(), "pult-limits-conn-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const legacyPath = join(dir, "pult.sqlite");
  const ownerDb = openDb(legacyPath);
  const hub = openHubDb(hubDbPath(legacyPath));
  const boot = bootstrapOwnerSpace({ hub, legacyDb: ownerDb, ownerSub: OWNER, now: NOW });
  const friend = createPerson(hub, { sub: FRIEND, name: "Друг", createdAt: NOW.toISOString() });
  const spaces = new Spaces({
    baseDir: dir,
    legacy: { spaceId: boot.person.spaceId, dbPath: legacyPath, db: ownerDb },
  });
  const friendDb = spaces.open(friend.spaceId);
  closers.push(() => {
    spaces.closeAll();
    hub.close();
    ownerDb.close();
  });
  const master = parseMasterKey(randomBytes(32).toString("base64"));
  if (!master) throw new Error("не удалось разобрать главный ключ");
  return {
    dir,
    ownerDb,
    friendDb,
    hub,
    spaces,
    ownerSpaceId: boot.person.spaceId,
    friendSpaceId: friend.spaceId,
    master,
  };
}

function randomKey(): string {
  return `test-${randomBytes(16).toString("hex")}`;
}

function balanceResource(
  id: string,
  name = id,
  overrides: Record<string, unknown> = {},
): Resource {
  return resourceSchema.parse({
    id,
    kind: "balance",
    name,
    price: null,
    currency: null,
    period: null,
    paidUntil: null,
    payment: "manual",
    ownership: "own",
    ...overrides,
  });
}

type TestService = ConnectionService;

async function withServiceEnabled<T>(
  service: ConnectionService,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = connectionServiceEnabled[service];
  connectionServiceEnabled[service] = true;
  try {
    return await fn();
  } finally {
    connectionServiceEnabled[service] = previous;
  }
}

async function withServiceDisabled<T>(
  service: ConnectionService,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = connectionServiceEnabled[service];
  connectionServiceEnabled[service] = false;
  try {
    return await fn();
  } finally {
    connectionServiceEnabled[service] = previous;
  }
}

function connect(
  world: World,
  db: PultDb,
  spaceId: string,
  service: TestService,
  resourceId: string,
  key: string,
  master: Buffer = world.master,
  rate?: number,
): void {
  saveConnection(db, {
    secretsKey: master,
    spaceId,
    service,
    resourceId,
    key,
    now: NOW,
    ...(rate === undefined ? {} : { rate }),
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createPoller(
  world: World,
  fetchImpl: typeof fetch,
  options: {
    secretsKey?: Buffer | null;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    intervalMs?: number;
    now?: () => Date;
  } = {},
) {
  const warn = vi.fn();
  const poller = createLimitsPoller({
    hub: world.hub,
    spaces: world.spaces,
    ownerSub: OWNER,
    secretsKey: options.secretsKey === undefined ? world.master : options.secretsKey,
    env: options.env ?? {},
    fetch: fetchImpl,
    now: options.now ?? (() => NOW),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
    logger: { warn },
  });
  return { poller, warn };
}

function logText(warn: ReturnType<typeof vi.fn>): string {
  return warn.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
}

function connectionOf(world: World, db: PultDb, service: TestService) {
  return listConnections(db).find((connection) => connection.service === service);
}

describe("server/limits: балансы OpenRouter и DeepSeek по подключениям", () => {
  it("два пространства: каждый ключ меняет только баланс своего пространства, таймер идёт без ключей окружения", async () => {
    const world = makeWorld();
    upsertResource(world.ownerDb, balanceResource("owner-bal", "OpenRouter"));
    upsertResource(world.friendDb, balanceResource("friend-bal", "OpenRouter"));
    const ownerKey = randomKey();
    const friendKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-bal", ownerKey);
    connect(world, world.friendDb, world.friendSpaceId, "openrouter", "friend-bal", friendKey);

    const seen: Array<{ url: string; authorization: string | null; redirect: RequestRedirect | undefined }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const authorization = headers.get("authorization");
      seen.push({ url, authorization, redirect: init?.redirect });
      if (authorization === `Bearer ${ownerKey}`) return jsonResponse(RECORDED_OPENROUTER);
      if (authorization === `Bearer ${friendKey}`) {
        return jsonResponse({ data: { total_credits: 20, total_usage: 5 } });
      }
      throw new Error(`неожиданный ключ ${authorization}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
      env: {},
      intervalMs: 60_000,
    });

    poller.start();
    await vi.waitFor(() => {
      expect(getResource(world.ownerDb, "owner-bal")?.balance?.amount).toBe(6.75);
      expect(getResource(world.friendDb, "friend-bal")?.balance?.amount).toBe(15);
    });
    await poller.stop();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(
      expect.arrayContaining([
        {
          url: "https://openrouter.ai/api/v1/credits",
          authorization: `Bearer ${ownerKey}`,
          redirect: "error",
        },
        {
          url: "https://openrouter.ai/api/v1/credits",
          authorization: `Bearer ${friendKey}`,
          redirect: "error",
        },
      ]),
    );
    expect(getResource(world.ownerDb, "owner-bal")?.balance).toEqual({
      amount: 6.75,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "openrouter",
    });
    expect(getResource(world.ownerDb, "owner-bal")?.currency).toBe("USD");
    expect(getResource(world.friendDb, "friend-bal")?.balance).toEqual({
      amount: 15,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "openrouter",
    });
    expect(connectionOf(world, world.ownerDb, "openrouter")).toMatchObject({
      polledAt: NOW.toISOString(),
      pollResult: "ok",
      pollReason: "ok",
    });
    expect(connectionOf(world, world.friendDb, "openrouter")).toMatchObject({
      polledAt: NOW.toISOString(),
      pollResult: "ok",
      pollReason: "ok",
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("пишет остаток в выбранный ресурс по id, а не в первый ресурс с тем же названием", async () => {
    const world = makeWorld();
    upsertResource(world.ownerDb, balanceResource("first", "OpenRouter"));
    upsertResource(world.ownerDb, balanceResource("second", "OpenRouter"));
    const key = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "second", key);

    const fetchMock = vi.fn(async () => jsonResponse(RECORDED_OPENROUTER));
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "second")?.balance?.amount).toBe(6.75);
    expect(getResource(world.ownerDb, "first")?.balance).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("401: прошлый баланс сохраняется, причина в pollResult, другой сервис опрашивается, ключа и тела нет в журнале", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(
      world.ownerDb,
      balanceResource("owner-or", "OpenRouter", { currency: "USD", balance: previous }),
    );
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek", { currency: "USD" }));
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", dsKey);

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const authorization = new Headers(init?.headers).get("authorization");
      if (url === "https://openrouter.ai/api/v1/credits" && authorization === `Bearer ${orKey}`) {
        return jsonResponse(
          { error: `denied ${orKey} body-secret-marker` },
          401,
        );
      }
      if (url === "https://api.deepseek.com/user/balance" && authorization === `Bearer ${dsKey}`) {
        return jsonResponse(RECORDED_DEEPSEEK);
      }
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    expect(getResource(world.ownerDb, "owner-ds")?.balance).toEqual({
      amount: 8,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "deepseek",
    });
    const failed = connectionOf(world, world.ownerDb, "openrouter");
    expect(failed).toMatchObject({ polledAt: NOW.toISOString() });
    expect(failed?.pollResult).toContain("401");
    expect(failed?.pollResult).not.toContain(orKey);
    expect(failed?.pollResult).not.toContain("body-secret-marker");
    const log = logText(warn);
    expect(log).toContain("401");
    expect(log).not.toContain(orKey);
    expect(log).not.toContain(dsKey);
    expect(log).not.toContain("body-secret-marker");
  });

  it("таймаут: прошлый баланс сохраняется, причина таймаут, другой сервис опрашивается, ключа нет в журнале", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", dsKey);

    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
      }
      if (url === "https://api.deepseek.com/user/balance") {
        return Promise.resolve(jsonResponse(RECORDED_DEEPSEEK));
      }
      return Promise.reject(new Error(`неожиданный запрос ${url}`));
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
      timeoutMs: 20,
    });
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    expect(getResource(world.ownerDb, "owner-ds")?.balance?.amount).toBe(8);
    const failed = connectionOf(world, world.ownerDb, "openrouter");
    expect(failed?.pollResult).toContain("таймаут");
    expect(failed?.pollResult).not.toContain(orKey);
    const log = logText(warn);
    expect(log).toContain("таймаут");
    expect(log).not.toContain(orKey);
    expect(log).not.toContain(dsKey);
  });

  it("переход на другой адрес запрещён: 3xx не принимается, redirect: error, прошлый баланс цел, другой сервис опрашивается", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", dsKey);

    let redirectOption: RequestRedirect | undefined;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") {
        redirectOption = init?.redirect;
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/steal" },
        });
      }
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(redirectOption).toBe("error");
    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    expect(getResource(world.ownerDb, "owner-ds")?.balance?.amount).toBe(8);
    const failed = connectionOf(world, world.ownerDb, "openrouter");
    expect(failed?.pollResult).toContain("переход на другой адрес запрещён");
    expect(failed?.pollResult).not.toContain(orKey);
    const log = logText(warn);
    expect(log).toContain("переход на другой адрес запрещён");
    expect(log).not.toContain(orKey);
    expect(log).not.toContain(dsKey);
  });

  it("непонятный ответ: прошлый баланс сохраняется, причина понятная, другой сервис опрашивается, тела и ключа нет в журнале", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", dsKey);

    let phase = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") {
        if (phase === 0) {
          return new Response(`not-json ${orKey} body-secret-marker`, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return jsonResponse({
          data: { total_credits: "bad", total_usage: 0, echo: `${orKey} body-secret-marker` },
        });
      }
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);

    await poller.pollOnce();
    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    expect(getResource(world.ownerDb, "owner-ds")?.balance?.amount).toBe(8);
    expect(connectionOf(world, world.ownerDb, "openrouter")?.pollResult).toContain(
      "непонятный ответ",
    );

    phase = 1;
    await poller.pollOnce();
    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    const failed = connectionOf(world, world.ownerDb, "openrouter");
    expect(failed?.pollResult).toContain("OpenRouter");
    expect(failed?.pollResult).not.toContain(orKey);
    expect(failed?.pollResult).not.toContain("body-secret-marker");
    const log = logText(warn);
    expect(log).not.toContain(orKey);
    expect(log).not.toContain(dsKey);
    expect(log).not.toContain("body-secret-marker");
  });

  it("слишком большой ответ: прошлый баланс цел, причина в pollResult, другой сервис опрашивается", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", dsKey);

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") {
        return new Response(`"${"x".repeat(MAX_LIMITS_RESPONSE_BYTES + 10)}"`, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    expect(getResource(world.ownerDb, "owner-ds")?.balance?.amount).toBe(8);
    const failed = connectionOf(world, world.ownerDb, "openrouter");
    expect(failed?.pollResult).toContain("слишком большой");
    expect(logText(warn)).not.toContain(orKey);
  });

  it("ресурс перестал быть балансом до опроса и во время запроса: не опрашиваем/не пишем, причина в pollResult", async () => {
    const world = makeWorld();
    const beforeBalance = {
      amount: 10,
      dailySpend: null,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual" as const,
    };
    const raceBalance = {
      amount: 11,
      dailySpend: null,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual" as const,
    };
    upsertResource(
      world.ownerDb,
      balanceResource("not-balance", "OpenRouter", { balance: beforeBalance }),
    );
    upsertResource(
      world.ownerDb,
      balanceResource("race", "DeepSeek", { balance: raceBalance }),
    );
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "not-balance", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "race", dsKey);

    // PATCH сменил вид на server, а подключение осталось.
    upsertResource(world.ownerDb, {
      ...getResource(world.ownerDb, "not-balance")!,
      kind: "server",
    });

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const authorization = new Headers(init?.headers).get("authorization");
      if (url === "https://api.deepseek.com/user/balance" && authorization === `Bearer ${dsKey}`) {
        // Вид ресурса меняется, пока идёт запрос к сервису.
        upsertResource(world.ownerDb, {
          ...getResource(world.ownerDb, "race")!,
          kind: "server",
        });
        return jsonResponse(RECORDED_DEEPSEEK);
      }
      throw new Error(`неожиданный запрос ${url} ${authorization}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getResource(world.ownerDb, "not-balance")?.balance).toEqual(beforeBalance);
    expect(getResource(world.ownerDb, "race")?.balance).toEqual(raceBalance);
    expect(connectionOf(world, world.ownerDb, "openrouter")?.pollResult).toContain(
      "больше не является балансом",
    );
    expect(connectionOf(world, world.ownerDb, "deepseek")?.pollResult).toContain(
      "больше не является балансом",
    );
    expect(logText(warn)).toContain("больше не является балансом");
  });

  it("чужой главный ключ не расшифровывает одно подключение: причина в pollResult, остаток цел, остальные опрашиваются", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    const orKey = randomKey();
    const dsKey = randomKey();
    // OpenRouter сохранён под текущим главным ключом, DeepSeek — под старым.
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    const oldMaster = parseMasterKey(randomBytes(32).toString("base64"))!;
    connect(
      world,
      world.ownerDb,
      world.ownerSpaceId,
      "deepseek",
      "owner-ds",
      dsKey,
      oldMaster,
    );

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const authorization = new Headers(init?.headers).get("authorization");
      if (url === "https://openrouter.ai/api/v1/credits" && authorization === `Bearer ${orKey}`) {
        return jsonResponse(RECORDED_OPENROUTER);
      }
      throw new Error(`неожиданный запрос ${url} ${authorization}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getResource(world.ownerDb, "owner-or")?.balance?.amount).toBe(6.75);
    expect(getResource(world.ownerDb, "owner-ds")?.balance).toBeUndefined();
    const failed = connectionOf(world, world.ownerDb, "deepseek");
    expect(failed?.pollResult).toContain("расшифровать");
    expect(failed?.pollResult).not.toContain(dsKey);
    expect(logText(warn)).toContain("расшифровать");
    expect(logText(warn)).not.toContain(dsKey);
  });

  it("сохранённый dailySpend не затирается опросом, а новый баланс получает null", async () => {
    const world = makeWorld();
    upsertResource(
      world.ownerDb,
      balanceResource("owner-or", "OpenRouter", {
        currency: "USD",
        balance: {
          amount: 5,
          dailySpend: 2,
          recordedAt: "2026-11-18T06:00:00.000Z",
          source: "manual",
        },
      }),
    );
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", randomKey());
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", randomKey());

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") return jsonResponse(RECORDED_OPENROUTER);
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual({
      amount: 6.75,
      dailySpend: 2,
      recordedAt: NOW.toISOString(),
      source: "openrouter",
    });
    expect(getResource(world.ownerDb, "owner-ds")?.balance).toEqual({
      amount: 8,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "deepseek",
    });
  });

  it("смена валюты при успешном опросе сбрасывает дневной расход", async () => {
    const world = makeWorld();
    upsertResource(
      world.ownerDb,
      balanceResource("owner-or", "OpenRouter", {
        currency: "RUB",
        balance: {
          amount: 500,
          dailySpend: 100,
          recordedAt: "2026-11-18T06:00:00.000Z",
          source: "manual",
        },
      }),
    );
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", randomKey());
    const fetchMock = vi.fn(async () => jsonResponse(RECORDED_OPENROUTER));
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    const resource = getResource(world.ownerDb, "owner-or");
    expect(resource?.currency).toBe("USD");
    expect(resource?.balance).toEqual({
      amount: 6.75,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "openrouter",
    });
  });

  it("если валюта раньше была null, опрос сбрасывает дневной расход", async () => {
    const world = makeWorld();
    upsertResource(
      world.ownerDb,
      balanceResource("owner-or", "OpenRouter", {
        currency: null,
        balance: {
          amount: 5,
          dailySpend: 2,
          recordedAt: "2026-11-18T06:00:00.000Z",
          source: "manual",
        },
      }),
    );
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", randomKey());
    const fetchMock = vi.fn(async () => jsonResponse(RECORDED_OPENROUTER));
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    const resource = getResource(world.ownerDb, "owner-or");
    expect(resource?.currency).toBe("USD");
    expect(resource?.balance).toEqual({
      amount: 6.75,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "openrouter",
    });
  });

  it("опрос, начатый до отключения, не пишет ни остаток, ни ошибку", async () => {
    for (const outcome of ["ok", "unauthorized"] as const) {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual",
      };
      upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
      connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", randomKey());
      let resolveFetch!: (value: Response) => void;
      const fetchMock = vi.fn(
        () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
      );
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      const polling = poller.pollOnce();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      deleteConnection(world.ownerDb, "openrouter");
      resolveFetch(
        outcome === "ok" ? jsonResponse(RECORDED_OPENROUTER) : jsonResponse({ error: "denied" }, 401),
      );
      await polling;

      expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
      expect(connectionOf(world, world.ownerDb, "openrouter")).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it("опрос, начатый до замены ключа, не пишет ни остаток, ни ошибку", async () => {
    for (const outcome of ["ok", "unauthorized"] as const) {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual",
      };
      upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
      const firstKey = randomKey();
      const secondKey = randomKey();
      connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", firstKey);
      let resolveFetch!: (value: Response) => void;
      const fetchMock = vi.fn(
        () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
      );
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      const polling = poller.pollOnce();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", secondKey);
      resolveFetch(
        outcome === "ok" ? jsonResponse(RECORDED_OPENROUTER) : jsonResponse({ error: "denied" }, 401),
      );
      await polling;

      expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
      expect(connectionOf(world, world.ownerDb, "openrouter")).toMatchObject({
        resourceId: "owner-or",
        polledAt: null,
        pollResult: null,
        pollReason: null,
      });
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it("опрос, начатый до переноса подключения на другой ресурс, не пишет ни остаток, ни ошибку", async () => {
    for (const outcome of ["ok", "unauthorized"] as const) {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual",
      };
      upsertResource(world.ownerDb, balanceResource("owner-a", "OpenRouter", { balance: previous }));
      upsertResource(world.ownerDb, balanceResource("owner-b", "OpenRouter"));
      connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-a", randomKey());
      let resolveFetch!: (value: Response) => void;
      const fetchMock = vi.fn(
        () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
      );
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      const polling = poller.pollOnce();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      // Подключение переносят на другой ресурс, пока запрос ещё в полёте
      // (например, старая запись или гонка вне обычного saveConnection).
      const movedSecret = seal(
        world.master,
        { spaceId: world.ownerSpaceId, service: "openrouter" },
        randomKey(),
      );
      world.ownerDb.raw
        .prepare(
          "UPDATE connections SET resource_id = ?, secret = ?, polled_at = NULL, poll_result = NULL, poll_reason = NULL WHERE service = 'openrouter'",
        )
        .run("owner-b", movedSecret);
      resolveFetch(
        outcome === "ok" ? jsonResponse(RECORDED_OPENROUTER) : jsonResponse({ error: "denied" }, 401),
      );
      await polling;

      expect(getResource(world.ownerDb, "owner-a")?.balance).toEqual(previous);
      expect(getResource(world.ownerDb, "owner-b")?.balance).toBeUndefined();
      expect(connectionOf(world, world.ownerDb, "openrouter")).toMatchObject({
        resourceId: "owner-b",
        polledAt: null,
        pollResult: null,
        pollReason: null,
      });
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it("ошибка записи в базу при опросе попадает в журнал без ключа", async () => {
    for (const outcome of ["ok", "unauthorized"] as const) {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual",
      };
      upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
      const key = randomKey();
      connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", key);
      world.ownerDb.raw.exec(
        "CREATE TRIGGER fail_connection_poll BEFORE UPDATE ON connections BEGIN SELECT RAISE(ABORT, 'сбой записи'); END",
      );
      const fetchMock = vi.fn(async () =>
        outcome === "ok" ? jsonResponse(RECORDED_OPENROUTER) : jsonResponse({ error: "denied" }, 401),
      );
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
      const log = logText(warn);
      expect(log).toContain("сбой записи");
      expect(log).not.toContain(key);
    }
  });

  it("Timeweb по личному ключу: остаток и расход из ответа меняют только баланс своего пространства", async () => {
    const world = makeWorld();
    upsertResource(
      world.ownerDb,
      balanceResource("owner-tw", "Timeweb Cloud", { currency: "RUB" }),
    );
    upsertResource(
      world.friendDb,
      balanceResource("friend-tw", "Timeweb Cloud", { currency: "RUB" }),
    );
    const ownerKey = randomKey();
    const friendKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "timeweb", "owner-tw", ownerKey);
    connect(world, world.friendDb, world.friendSpaceId, "timeweb", "friend-tw", friendKey);

    const seen: Array<{ url: string; authorization: string | null }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const authorization = new Headers(init?.headers).get("authorization");
      seen.push({ url, authorization });
      if (authorization === `Bearer ${ownerKey}`) {
        return jsonResponse({
          finances: { balance: 4450, currency: "RUB", hourly_fee: 12 },
        });
      }
      if (authorization === `Bearer ${friendKey}`) {
        return jsonResponse({
          finances: { balance: 1000, currency: "RUB", hourly_cost: 5 },
        });
      }
      throw new Error(`неожиданный ключ ${authorization}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
      env: {},
    });
    await poller.pollOnce();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(
      expect.arrayContaining([
        {
          url: "https://api.timeweb.cloud/api/v1/account/finances",
          authorization: `Bearer ${ownerKey}`,
        },
        {
          url: "https://api.timeweb.cloud/api/v1/account/finances",
          authorization: `Bearer ${friendKey}`,
        },
      ]),
    );
    const owner = getResource(world.ownerDb, "owner-tw");
    expect(owner?.currency).toBe("RUB");
    expect(owner?.balance).toEqual({
      amount: 4450,
      dailySpend: 288,
      recordedAt: NOW.toISOString(),
      source: "timeweb",
    });
    expect(owner?.paidUntil).toBe("2026-12-03");
    const friend = getResource(world.friendDb, "friend-tw");
    expect(friend?.currency).toBe("RUB");
    expect(friend?.balance).toEqual({
      amount: 1000,
      dailySpend: 120,
      recordedAt: NOW.toISOString(),
      source: "timeweb",
    });
    expect(friend?.paidUntil).toBe("2026-11-26");
    expect(connectionOf(world, world.ownerDb, "timeweb")).toMatchObject({
      resourceId: "owner-tw",
      polledAt: NOW.toISOString(),
      pollResult: "ok",
      pollReason: "ok",
    });
    expect(connectionOf(world, world.friendDb, "timeweb")).toMatchObject({
      resourceId: "friend-tw",
      polledAt: NOW.toISOString(),
      pollResult: "ok",
      pollReason: "ok",
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("Timeweb по личному ключу: нераспознанная валюта не меняет валюту ресурса, распознанная — меняет", async () => {
    const world = makeWorld();
    upsertResource(
      world.ownerDb,
      balanceResource("owner-tw", "Timeweb Cloud", { currency: "USD" }),
    );
    const key = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "timeweb", "owner-tw", key);

    let currency = "GBP";
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        finances: { balance: 300, currency, hourly_fee: 5 },
      }),
    );
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    let resource = getResource(world.ownerDb, "owner-tw");
    expect(resource?.currency).toBe("USD");
    expect(resource?.balance).toEqual({
      amount: 300,
      dailySpend: 120,
      recordedAt: NOW.toISOString(),
      source: "timeweb",
    });

    currency = "RUB";
    await poller.pollOnce();
    resource = getResource(world.ownerDb, "owner-tw");
    expect(resource?.currency).toBe("RUB");
    expect(resource?.balance?.amount).toBe(300);
    expect(resource?.balance?.dailySpend).toBe(120);
  });

  it("ключ Timeweb из окружения не трогает ресурс с личным ключом; после отключения снова обновляет", async () => {
    const world = makeWorld();
    upsertResource(
      world.ownerDb,
      balanceResource("owner-personal", "Timeweb Cloud (личный)", { currency: "RUB" }),
    );
    upsertResource(
      world.ownerDb,
      balanceResource("owner-env", "Timeweb Cloud (общий)", { currency: "RUB" }),
    );
    const envToken = randomKey();
    const personalKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "timeweb", "owner-personal", personalKey);

    let envBalance = 999;
    let envDaily = 24;
    let releaseEnv!: () => void;
    let envGate = new Promise<void>((resolve) => {
      releaseEnv = resolve;
    });
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.timeweb.cloud/api/v1/account/finances");
      const authorization = new Headers(init?.headers).get("authorization");
      if (authorization === `Bearer ${envToken}`) {
        await envGate;
        return jsonResponse({
          finances: { balance: envBalance, currency: "RUB", hourly_fee: envDaily / 24 },
        });
      }
      if (authorization === `Bearer ${personalKey}`) {
        return jsonResponse({
          finances: { balance: 4450, currency: "RUB", hourly_fee: 12 },
        });
      }
      throw new Error(`неожиданный ключ ${authorization}`);
    });
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch, {
      env: { TIMEWEB_CLOUD_TOKEN: envToken },
    });

    const firstPoll = poller.pollOnce();
    await vi.waitFor(() => {
      expect(getResource(world.ownerDb, "owner-personal")?.balance?.amount).toBe(4450);
    });
    // Ключ окружения ответил позже личного: ресурс с личным ключом всё равно
    // не перезаписывается, а несвязанный ресурс обновляется как раньше.
    expect(getResource(world.ownerDb, "owner-env")?.balance).toBeUndefined();
    releaseEnv();
    await firstPoll;

    expect(getResource(world.ownerDb, "owner-personal")?.balance).toEqual({
      amount: 4450,
      dailySpend: 288,
      recordedAt: NOW.toISOString(),
      source: "timeweb",
    });
    expect(getResource(world.ownerDb, "owner-env")?.balance).toEqual({
      amount: 999,
      dailySpend: 24,
      recordedAt: NOW.toISOString(),
      source: "timeweb",
    });

    deleteConnection(world.ownerDb, "timeweb");
    envBalance = 777;
    envDaily = 48;
    envGate = Promise.resolve();
    releaseEnv = () => {};
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-personal")?.balance).toEqual({
      amount: 777,
      dailySpend: 48,
      recordedAt: NOW.toISOString(),
      source: "timeweb",
    });
    expect(getResource(world.ownerDb, "owner-env")?.balance).toEqual({
      amount: 777,
      dailySpend: 48,
      recordedAt: NOW.toISOString(),
      source: "timeweb",
    });
  });

  it("выключенное подключение Timeweb не опрашивается и не блокирует ключ окружения", async () => {
    await withServiceDisabled("timeweb", async () => {
      const world = makeWorld();
      const recordedAt = "2026-11-18T06:00:00.000Z";
      upsertResource(
        world.ownerDb,
        balanceResource("owner-tw", "Timeweb Cloud (выключенный)", {
          currency: "RUB",
          balance: { amount: 111, dailySpend: 1, recordedAt, source: "manual" },
        }),
      );
      connect(world, world.ownerDb, world.ownerSpaceId, "timeweb", "owner-tw", randomKey());
      const envToken = randomKey();
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        expect(String(input)).toBe("https://api.timeweb.cloud/api/v1/account/finances");
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${envToken}`);
        return jsonResponse({ finances: { balance: 777, currency: "RUB", hourly_fee: 12 } });
      });
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch, {
        env: { TIMEWEB_CLOUD_TOKEN: envToken },
      });
      await poller.pollOnce();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getResource(world.ownerDb, "owner-tw")?.balance).toEqual({
        amount: 777,
        dailySpend: 288,
        recordedAt: NOW.toISOString(),
        source: "timeweb",
      });
      expect(connectionOf(world, world.ownerDb, "timeweb")).toMatchObject({
        polledAt: null,
        pollResult: null,
        pollReason: null,
      });
    });
  });

  it("Timeweb по личному ключу: без платы в ответе сохраняется прежний расход, настоящий ноль — ноль", async () => {
    const world = makeWorld();
    const recordedAt = "2026-11-18T06:00:00.000Z";
    upsertResource(
      world.ownerDb,
      balanceResource("owner-tw", "Timeweb Cloud", {
        currency: "RUB",
        balance: { amount: 200, dailySpend: 42, recordedAt, source: "timeweb" },
      }),
    );
    const key = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "timeweb", "owner-tw", key);

    let body: Record<string, unknown> = {
      finances: { balance: 300, currency: "RUB" },
    };
    const fetchMock = vi.fn(async () => jsonResponse(body));
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);

    await poller.pollOnce();
    let resource = getResource(world.ownerDb, "owner-tw");
    expect(resource?.balance).toEqual({
      amount: 300,
      dailySpend: 42,
      recordedAt: NOW.toISOString(),
      source: "timeweb",
    });

    body = { finances: { balance: 250, currency: "RUB", hourly_fee: 0, monthly_fee: 0 } };
    await poller.pollOnce();
    resource = getResource(world.ownerDb, "owner-tw");
    expect(resource?.balance).toEqual({
      amount: 250,
      dailySpend: 0,
      recordedAt: NOW.toISOString(),
      source: "timeweb",
    });
  });

  it("личный ключ Timeweb, подключённый во время запроса ключа окружения, не даёт перезаписать ресурс", async () => {
    const world = makeWorld();
    const recordedAt = "2026-11-18T06:00:00.000Z";
    upsertResource(
      world.ownerDb,
      balanceResource("owner-tw", "Timeweb Cloud", {
        currency: "RUB",
        balance: { amount: 111, dailySpend: 1, recordedAt, source: "manual" },
      }),
    );
    const envToken = randomKey();
    const personalKey = randomKey();
    let releaseEnv!: () => void;
    const envGate = new Promise<void>((resolve) => {
      releaseEnv = resolve;
    });
    let envStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      envStarted = resolve;
    });
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization");
      if (authorization === `Bearer ${envToken}`) {
        envStarted();
        await envGate;
        return jsonResponse({
          finances: { balance: 999, currency: "RUB", hourly_fee: 24 },
        });
      }
      if (authorization === `Bearer ${personalKey}`) {
        return jsonResponse({
          finances: { balance: 4450, currency: "RUB", hourly_fee: 12 },
        });
      }
      throw new Error(`неожиданный ключ ${authorization}`);
    });
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch, {
      env: { TIMEWEB_CLOUD_TOKEN: envToken },
    });

    const polling = poller.pollOnce();
    await started;
    connect(world, world.ownerDb, world.ownerSpaceId, "timeweb", "owner-tw", personalKey);
    releaseEnv();
    await polling;

    expect(getResource(world.ownerDb, "owner-tw")?.balance).toEqual({
      amount: 111,
      dailySpend: 1,
      recordedAt,
      source: "manual",
    });
  });

  it("Deepgram выключен: подключение в базе есть, но запроса нет и поля опроса пустые", async () => {
    await withServiceDisabled("deepgram", async () => {
      const world = makeWorld();
      upsertResource(world.ownerDb, balanceResource("owner-dg", "Deepgram"));
      connect(world, world.ownerDb, world.ownerSpaceId, "deepgram", "owner-dg", randomKey());
      const fetchMock = vi.fn(async () => jsonResponse({}));
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(getResource(world.ownerDb, "owner-dg")?.balance).toBeUndefined();
      expect(connectionOf(world, world.ownerDb, "deepgram")).toMatchObject({
        polledAt: null,
        pollResult: null,
        pollReason: null,
      });
    });
  });

  it("Deepgram включён флагом: проекты и балансы по Token, остаток — сумма, единицы только USD", async () => {
    await withServiceEnabled("deepgram", async () => {
      const world = makeWorld();
      upsertResource(world.ownerDb, balanceResource("owner-dg", "Deepgram"));
      const key = randomKey();
      connect(world, world.ownerDb, world.ownerSpaceId, "deepgram", "owner-dg", key);
      const seen: Array<{
        url: string;
        authorization: string | null;
        redirect: RequestRedirect | undefined;
      }> = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const authorization = new Headers(init?.headers).get("authorization");
        seen.push({ url, authorization, redirect: init?.redirect });
        if (url === "https://api.deepgram.com/v1/projects") {
          return jsonResponse(RECORDED_DEEPGRAM_PROJECTS);
        }
        if (url === "https://api.deepgram.com/v1/projects/project-1/balances") {
          return jsonResponse(RECORDED_DEEPGRAM_BALANCES);
        }
        if (url === "https://api.deepgram.com/v1/projects/project-2/balances") {
          return jsonResponse({ balances: [{ amount: 1, units: "usd" }] });
        }
        throw new Error(`неожиданный запрос ${url}`);
      });
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(seen).toEqual([
        {
          url: "https://api.deepgram.com/v1/projects",
          authorization: `Token ${key}`,
          redirect: "error",
        },
        {
          url: "https://api.deepgram.com/v1/projects/project-1/balances",
          authorization: `Token ${key}`,
          redirect: "error",
        },
        {
          url: "https://api.deepgram.com/v1/projects/project-2/balances",
          authorization: `Token ${key}`,
          redirect: "error",
        },
      ]);
      expect(getResource(world.ownerDb, "owner-dg")?.currency).toBe("USD");
      expect(getResource(world.ownerDb, "owner-dg")?.balance).toEqual({
        amount: 4.75,
        dailySpend: null,
        recordedAt: NOW.toISOString(),
        source: "deepgram",
      });
      expect(connectionOf(world, world.ownerDb, "deepgram")).toMatchObject({
        polledAt: NOW.toISOString(),
        pollResult: "ok",
        pollReason: "ok",
      });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("Deepgram: ошибка ключа (401) сохраняет прошлый остаток, причина unauthorized, ключа нет в журнале", async () => {
    await withServiceEnabled("deepgram", async () => {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-dg", "Deepgram", { currency: "USD", balance: previous }),
      );
      const key = randomKey();
      connect(world, world.ownerDb, world.ownerSpaceId, "deepgram", "owner-dg", key);
      const fetchMock = vi.fn(async () =>
        jsonResponse({ error: `denied ${key} body-secret-marker` }, 401),
      );
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(getResource(world.ownerDb, "owner-dg")?.balance).toEqual(previous);
      const failed = connectionOf(world, world.ownerDb, "deepgram");
      expect(failed?.pollReason).toBe("unauthorized");
      expect(failed?.pollResult).toContain("401");
      expect(failed?.pollResult).not.toContain(key);
      expect(failed?.pollResult).not.toContain("body-secret-marker");
      const log = logText(warn);
      expect(log).toContain("401");
      expect(log).not.toContain(key);
      expect(log).not.toContain("body-secret-marker");
    });
  });

  it("Deepgram: больше предела проектов — bad_response, балансы не запрашиваются, прошлый остаток остаётся", async () => {
    await withServiceEnabled("deepgram", async () => {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-dg", "Deepgram", { currency: "USD", balance: previous }),
      );
      connect(world, world.ownerDb, world.ownerSpaceId, "deepgram", "owner-dg", randomKey());
      const projects = Array.from({ length: MAX_DEEPGRAM_PROJECTS + 1 }, (_, index) => ({
        project_id: `project-${index + 1}`,
      }));
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://api.deepgram.com/v1/projects") {
          return jsonResponse({ projects });
        }
        throw new Error(`неожиданный запрос ${url}`);
      });
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getResource(world.ownerDb, "owner-dg")?.balance).toEqual(previous);
      const failed = connectionOf(world, world.ownerDb, "deepgram");
      expect(failed?.pollReason).toBe("bad_response");
      expect(failed?.pollResult).toContain("много проектов");
    });
  });

  it("Deepgram: общий срок на ключ — медленные проекты не получают отдельный таймаут каждый", async () => {
    await withServiceEnabled("deepgram", async () => {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-dg", "Deepgram", { currency: "USD", balance: previous }),
      );
      connect(world, world.ownerDb, world.ownerSpaceId, "deepgram", "owner-dg", randomKey());
      const startedAt = Date.now();
      const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://api.deepgram.com/v1/projects") {
          return Promise.resolve(
            jsonResponse({
              projects: [{ project_id: "project-1" }, { project_id: "project-2" }],
            }),
          );
        }
        if (url === "https://api.deepgram.com/v1/projects/project-1/balances") {
          return new Promise<Response>((resolve) => {
            setTimeout(() => {
              resolve(jsonResponse({ balances: [{ amount: 1, units: "usd" }] }));
            }, 150);
          });
        }
        if (url === "https://api.deepgram.com/v1/projects/project-2/balances") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            });
          });
        }
        return Promise.reject(new Error(`неожиданный запрос ${url}`));
      });
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch, {
        timeoutMs: 200,
      });
      await poller.pollOnce();
      const elapsed = Date.now() - startedAt;

      // Общий бюджет 200мс: первый проект занял ~150мс, второй должен упасть
      // по остатку (~50мс), а не получить ещё свои 200мс (итого ~350мс).
      expect(elapsed).toBeLessThan(320);
      expect(getResource(world.ownerDb, "owner-dg")?.balance).toEqual(previous);
      const failed = connectionOf(world, world.ownerDb, "deepgram");
      expect(failed?.pollReason).toBe("unreachable");
      expect(failed?.pollResult).toContain("таймаут");
    });
  });

  it("Deepgram: ответ без balances — ошибка bad_response, прошлый остаток остаётся", async () => {
    await withServiceEnabled("deepgram", async () => {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-dg", "Deepgram", { currency: "USD", balance: previous }),
      );
      connect(world, world.ownerDb, world.ownerSpaceId, "deepgram", "owner-dg", randomKey());
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://api.deepgram.com/v1/projects") {
          return jsonResponse({ projects: [{ project_id: "project-1" }] });
        }
        return jsonResponse({});
      });
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(getResource(world.ownerDb, "owner-dg")?.balance).toEqual(previous);
      const failed = connectionOf(world, world.ownerDb, "deepgram");
      expect(failed?.pollReason).toBe("bad_response");
      expect(failed?.pollResult).toContain("Deepgram");
    });
  });

  it("fal выключен: подключение в базе есть, но запроса нет и поля опроса пустые", async () => {
    await withServiceDisabled("fal", async () => {
      const world = makeWorld();
      upsertResource(world.ownerDb, balanceResource("owner-fal", "fal.ai"));
      connect(world, world.ownerDb, world.ownerSpaceId, "fal", "owner-fal", randomKey());
      const fetchMock = vi.fn(async () => jsonResponse({}));
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(getResource(world.ownerDb, "owner-fal")?.balance).toBeUndefined();
      expect(connectionOf(world, world.ownerDb, "fal")).toMatchObject({
        polledAt: null,
        pollResult: null,
        pollReason: null,
      });
    });
  });

  it("fal включён флагом: Authorization Key, expand=credits, остаток USD в ресурс", async () => {
    await withServiceEnabled("fal", async () => {
      const world = makeWorld();
      upsertResource(world.ownerDb, balanceResource("owner-fal", "fal.ai"));
      const key = randomKey();
      connect(world, world.ownerDb, world.ownerSpaceId, "fal", "owner-fal", key);
      const seen: Array<{
        url: string;
        authorization: string | null;
        redirect: RequestRedirect | undefined;
      }> = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        seen.push({
          url: String(input),
          authorization: new Headers(init?.headers).get("authorization"),
          redirect: init?.redirect,
        });
        return jsonResponse(RECORDED_FAL);
      });
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(seen).toEqual([
        {
          url: "https://api.fal.ai/v1/account/billing?expand=credits",
          authorization: `Key ${key}`,
          redirect: "error",
        },
      ]);
      expect(getResource(world.ownerDb, "owner-fal")?.currency).toBe("USD");
      expect(getResource(world.ownerDb, "owner-fal")?.balance).toEqual({
        amount: 9.5,
        dailySpend: null,
        recordedAt: NOW.toISOString(),
        source: "fal",
      });
      expect(connectionOf(world, world.ownerDb, "fal")).toMatchObject({
        polledAt: NOW.toISOString(),
        pollResult: "ok",
        pollReason: "ok",
      });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("fal: ошибка ключа (401) сохраняет прошлый остаток, причина unauthorized, ключа нет в журнале", async () => {
    await withServiceEnabled("fal", async () => {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-fal", "fal.ai", { currency: "USD", balance: previous }),
      );
      const key = randomKey();
      connect(world, world.ownerDb, world.ownerSpaceId, "fal", "owner-fal", key);
      const fetchMock = vi.fn(async () =>
        jsonResponse({ error: `denied ${key} body-secret-marker` }, 401),
      );
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(getResource(world.ownerDb, "owner-fal")?.balance).toEqual(previous);
      const failed = connectionOf(world, world.ownerDb, "fal");
      expect(failed?.pollReason).toBe("unauthorized");
      expect(failed?.pollResult).toContain("401");
      expect(failed?.pollResult).not.toContain(key);
      expect(failed?.pollResult).not.toContain("body-secret-marker");
      const log = logText(warn);
      expect(log).toContain("401");
      expect(log).not.toContain(key);
      expect(log).not.toContain("body-secret-marker");
    });
  });

  it("fal: ответ без credits — ошибка bad_response, прошлый остаток остаётся", async () => {
    await withServiceEnabled("fal", async () => {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-fal", "fal.ai", { currency: "USD", balance: previous }),
      );
      connect(world, world.ownerDb, world.ownerSpaceId, "fal", "owner-fal", randomKey());
      const fetchMock = vi.fn(async () => jsonResponse({ username: "test" }));
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(getResource(world.ownerDb, "owner-fal")?.balance).toEqual(previous);
      const failed = connectionOf(world, world.ownerDb, "fal");
      expect(failed?.pollReason).toBe("bad_response");
      expect(failed?.pollResult).toContain("billing:usage:read");
    });
  });

  it("ProxyAPI выключен: подключение в базе есть, но запроса нет и поля опроса пустые", async () => {
    await withServiceDisabled("proxyapi", async () => {
      const world = makeWorld();
      upsertResource(world.ownerDb, balanceResource("owner-pa", "ProxyAPI"));
      connect(world, world.ownerDb, world.ownerSpaceId, "proxyapi", "owner-pa", randomKey());
      const fetchMock = vi.fn(async () => jsonResponse({}));
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(getResource(world.ownerDb, "owner-pa")?.balance).toBeUndefined();
      expect(connectionOf(world, world.ownerDb, "proxyapi")).toMatchObject({
        polledAt: null,
        pollResult: null,
        pollReason: null,
      });
    });
  });

  it("ProxyAPI включён флагом: Authorization Bearer, balance в рублях в ресурс", async () => {
    await withServiceEnabled("proxyapi", async () => {
      const world = makeWorld();
      upsertResource(world.ownerDb, balanceResource("owner-pa", "ProxyAPI"));
      const key = randomKey();
      connect(world, world.ownerDb, world.ownerSpaceId, "proxyapi", "owner-pa", key);
      const seen: Array<{
        url: string;
        authorization: string | null;
        redirect: RequestRedirect | undefined;
      }> = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        seen.push({
          url: String(input),
          authorization: new Headers(init?.headers).get("authorization"),
          redirect: init?.redirect,
        });
        return jsonResponse(RECORDED_PROXYAPI);
      });
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(seen).toEqual([
        {
          url: "https://api.proxyapi.ru/proxyapi/balance",
          authorization: `Bearer ${key}`,
          redirect: "error",
        },
      ]);
      expect(getResource(world.ownerDb, "owner-pa")?.currency).toBe("RUB");
      expect(getResource(world.ownerDb, "owner-pa")?.balance).toEqual({
        amount: 499.3,
        dailySpend: null,
        recordedAt: NOW.toISOString(),
        source: "proxyapi",
      });
      expect(connectionOf(world, world.ownerDb, "proxyapi")).toMatchObject({
        polledAt: NOW.toISOString(),
        pollResult: "ok",
        pollReason: "ok",
      });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("ProxyAPI: ошибка ключа (401) сохраняет прошлый остаток, причина unauthorized, ключа нет в журнале", async () => {
    await withServiceEnabled("proxyapi", async () => {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-pa", "ProxyAPI", { currency: "RUB", balance: previous }),
      );
      const key = randomKey();
      connect(world, world.ownerDb, world.ownerSpaceId, "proxyapi", "owner-pa", key);
      const fetchMock = vi.fn(async () =>
        jsonResponse({ error: `denied ${key} body-secret-marker` }, 401),
      );
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(getResource(world.ownerDb, "owner-pa")?.balance).toEqual(previous);
      const failed = connectionOf(world, world.ownerDb, "proxyapi");
      expect(failed?.pollReason).toBe("unauthorized");
      expect(failed?.pollResult).toContain("401");
      expect(failed?.pollResult).not.toContain(key);
      expect(failed?.pollResult).not.toContain("body-secret-marker");
      const log = logText(warn);
      expect(log).toContain("401");
      expect(log).not.toContain(key);
      expect(log).not.toContain("body-secret-marker");
    });
  });

  it("ProxyAPI: ответ с budget, даже рядом с balance — ошибка bad_response, прошлый остаток остаётся", async () => {
    await withServiceEnabled("proxyapi", async () => {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-pa", "ProxyAPI", { currency: "RUB", balance: previous }),
      );
      connect(world, world.ownerDb, world.ownerSpaceId, "proxyapi", "owner-pa", randomKey());
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ budget: 100 }))
        .mockResolvedValueOnce(jsonResponse({ balance: 12.5, budget: 100 }));
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await poller.pollOnce();

        expect(getResource(world.ownerDb, "owner-pa")?.balance).toEqual(previous);
        const failed = connectionOf(world, world.ownerDb, "proxyapi");
        expect(failed?.pollReason).toBe("bad_response");
        expect(failed?.pollResult).toContain("budget");
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it("2Captcha выключен: подключение в базе есть, но запроса нет и поля опроса пустые", async () => {
    await withServiceDisabled("twocaptcha", async () => {
      const world = makeWorld();
      upsertResource(world.ownerDb, balanceResource("owner-2c", "2Captcha"));
      connect(world, world.ownerDb, world.ownerSpaceId, "twocaptcha", "owner-2c", randomKey());
      const fetchMock = vi.fn(async () => jsonResponse({}));
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(getResource(world.ownerDb, "owner-2c")?.balance).toBeUndefined();
      expect(connectionOf(world, world.ownerDb, "twocaptcha")).toMatchObject({
        polledAt: null,
        pollResult: null,
        pollReason: null,
      });
    });
  });

  it("2Captcha включён флагом: POST JSON clientKey, ключ не в адресе, balance USD в ресурс", async () => {
    await withServiceEnabled("twocaptcha", async () => {
      const world = makeWorld();
      upsertResource(world.ownerDb, balanceResource("owner-2c", "2Captcha"));
      const key = randomKey();
      connect(world, world.ownerDb, world.ownerSpaceId, "twocaptcha", "owner-2c", key);
      const seen: Array<{
        url: string;
        method: string | undefined;
        body: string | undefined;
        contentType: string | null;
        redirect: RequestRedirect | undefined;
      }> = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        seen.push({
          url: String(input),
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
          contentType: new Headers(init?.headers).get("content-type"),
          redirect: init?.redirect,
        });
        return jsonResponse(RECORDED_TWOCAPTCHA);
      });
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(seen).toEqual([
        {
          url: "https://api.2captcha.com/getBalance",
          method: "POST",
          body: JSON.stringify({ clientKey: key }),
          contentType: "application/json",
          redirect: "error",
        },
      ]);
      expect(seen[0]!.url).not.toContain(key);
      expect(getResource(world.ownerDb, "owner-2c")?.currency).toBe("USD");
      expect(getResource(world.ownerDb, "owner-2c")?.balance).toEqual({
        amount: 5.12,
        dailySpend: null,
        recordedAt: NOW.toISOString(),
        source: "twocaptcha",
      });
      expect(connectionOf(world, world.ownerDb, "twocaptcha")).toMatchObject({
        polledAt: NOW.toISOString(),
        pollResult: "ok",
        pollReason: "ok",
      });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("2Captcha: errorId не 0 — отказ ключа (unauthorized), прошлый остаток остаётся, ключа нет в журнале", async () => {
    await withServiceEnabled("twocaptcha", async () => {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-2c", "2Captcha", { currency: "USD", balance: previous }),
      );
      const key = randomKey();
      connect(world, world.ownerDb, world.ownerSpaceId, "twocaptcha", "owner-2c", key);
      const fetchMock = vi.fn(async () =>
        jsonResponse({ errorId: 1, errorCode: "ERROR_WRONG_USER_KEY", echo: `${key} body-secret-marker` }),
      );
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(getResource(world.ownerDb, "owner-2c")?.balance).toEqual(previous);
      const failed = connectionOf(world, world.ownerDb, "twocaptcha");
      expect(failed?.pollReason).toBe("unauthorized");
      expect(failed?.pollResult).toContain("2Captcha");
      expect(failed?.pollResult).not.toContain(key);
      expect(failed?.pollResult).not.toContain("body-secret-marker");
      const log = logText(warn);
      expect(log).not.toContain(key);
      expect(log).not.toContain("body-secret-marker");
    });
  });

  it("2Captcha: ненулевой errorId не по коду ключа — временная ошибка bad_response, а не unauthorized", async () => {
    await withServiceEnabled("twocaptcha", async () => {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-2c", "2Captcha", { currency: "USD", balance: previous }),
      );
      const key = randomKey();
      connect(world, world.ownerDb, world.ownerSpaceId, "twocaptcha", "owner-2c", key);
      const fetchMock = vi.fn(async () =>
        jsonResponse({
          errorId: 1,
          errorCode: "ERROR_TOO_MANY_REQUESTS",
          echo: `${key} body-secret-marker`,
        }),
      );
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(getResource(world.ownerDb, "owner-2c")?.balance).toEqual(previous);
      const failed = connectionOf(world, world.ownerDb, "twocaptcha");
      expect(failed?.pollReason).toBe("bad_response");
      expect(failed?.pollReason).not.toBe("unauthorized");
      expect(failed?.pollResult).toContain("временная ошибка сервиса");
      expect(failed?.pollResult).not.toContain(key);
      expect(failed?.pollResult).not.toContain("body-secret-marker");
      const log = logText(warn);
      expect(log).not.toContain(key);
      expect(log).not.toContain("body-secret-marker");
    });
  });

  it("2Captcha: errorId 0 без balance — ошибка bad_response, прошлый остаток остаётся", async () => {
    await withServiceEnabled("twocaptcha", async () => {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 7,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-2c", "2Captcha", { currency: "USD", balance: previous }),
      );
      connect(world, world.ownerDb, world.ownerSpaceId, "twocaptcha", "owner-2c", randomKey());
      const fetchMock = vi.fn(async () => jsonResponse({ errorId: 0 }));
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();

      expect(getResource(world.ownerDb, "owner-2c")?.balance).toEqual(previous);
      const failed = connectionOf(world, world.ownerDb, "twocaptcha");
      expect(failed?.pollReason).toBe("bad_response");
      expect(failed?.pollResult).toContain("2Captcha");
    });
  });

  it("при смене валюты на USD прежний dailySpend сбрасывается (рубли и пустая валюта)", async () => {
    const world = makeWorld();
    upsertResource(
      world.ownerDb,
      balanceResource("owner-or", "OpenRouter", {
        currency: "RUB",
        balance: {
          amount: 500,
          dailySpend: 100,
          recordedAt: "2026-11-18T06:00:00.000Z",
          source: "manual",
        },
      }),
    );
    upsertResource(
      world.ownerDb,
      balanceResource("owner-ds", "DeepSeek", {
        balance: {
          amount: 100,
          dailySpend: 50,
          recordedAt: "2026-11-18T06:00:00.000Z",
          source: "manual",
        },
      }),
    );
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", randomKey());
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", randomKey());

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") return jsonResponse(RECORDED_OPENROUTER);
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-or")).toMatchObject({
      currency: "USD",
      balance: {
        amount: 6.75,
        dailySpend: null,
        recordedAt: NOW.toISOString(),
        source: "openrouter",
      },
    });
    expect(getResource(world.ownerDb, "owner-ds")).toMatchObject({
      currency: "USD",
      balance: {
        amount: 8,
        dailySpend: null,
        recordedAt: NOW.toISOString(),
        source: "deepseek",
      },
    });
  });

  it("при смене единицы ГБ → деньги прежний dailySpend сбрасывается, даже если валюта уже совпала", async () => {
    const world = makeWorld();
    const previous = {
      amount: 10,
      dailySpend: 4,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual" as const,
      unit: "GB" as const,
    };
    upsertResource(
      world.ownerDb,
      balanceResource("owner-or", "OpenRouter", { currency: "USD", balance: previous }),
    );
    upsertResource(
      world.ownerDb,
      balanceResource("owner-ds", "DeepSeek", { currency: "USD", balance: previous }),
    );
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", randomKey());
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", randomKey());

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") return jsonResponse(RECORDED_OPENROUTER);
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual({
      amount: 6.75,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "openrouter",
    });
    expect(getResource(world.ownerDb, "owner-ds")?.balance).toEqual({
      amount: 8,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "deepseek",
    });
  });

  it("код причины опроса различает ключ, молчание сервиса и нераспознанный ответ", async () => {
    const world = makeWorld();
    upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter"));
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", dsKey);

    let mode: "unauthorized" | "unreachable" | "bad_response" = "unauthorized";
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") {
        if (mode === "unauthorized") return jsonResponse({ error: "denied" }, 401);
        if (mode === "unreachable") return jsonResponse({ error: "down" }, 503);
        return new Response("not-json", { status: 200 });
      }
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);

    await poller.pollOnce();
    expect(connectionOf(world, world.ownerDb, "openrouter")?.pollReason).toBe("unauthorized");
    expect(connectionOf(world, world.ownerDb, "deepseek")?.pollReason).toBe("ok");

    mode = "unreachable";
    await poller.pollOnce();
    expect(connectionOf(world, world.ownerDb, "openrouter")?.pollReason).toBe("unreachable");

    mode = "bad_response";
    await poller.pollOnce();
    expect(connectionOf(world, world.ownerDb, "openrouter")?.pollReason).toBe("bad_response");
  });

  it("DataImpulse: Basic с логином до __, байты → ГБ с unit GB, валюта очищена, срока нет", async () => {
    const world = makeWorld();
    upsertResource(
      world.ownerDb,
      balanceResource("owner-di", "DataImpulse", {
        currency: "RUB",
        paidUntil: "2026-11-21",
      }),
    );
    const loginBase = "proxy-user";
    const login = `${loginBase}__country-de`;
    const password = randomKey();
    connect(
      world,
      world.ownerDb,
      world.ownerSpaceId,
      "dataimpulse",
      "owner-di",
      JSON.stringify({ login, password }),
    );
    const seen: Array<{
      url: string;
      authorization: string | null;
      redirect: RequestRedirect | undefined;
    }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect,
      });
      return jsonResponse(RECORDED_DATAIMPULSE);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(seen).toEqual([
      {
        url: "https://gw.dataimpulse.com:777/api/stats",
        authorization: `Basic ${Buffer.from(`${loginBase}:${password}`).toString("base64")}`,
        redirect: "error",
      },
    ]);
    expect(seen[0]!.url).not.toContain(loginBase);
    expect(seen[0]!.url).not.toContain(password);
    const resource = getResource(world.ownerDb, "owner-di");
    expect(resource?.currency).toBeNull();
    expect(resource?.paidUntil).toBeNull();
    expect(resource?.balance).toEqual({
      amount: 2.5,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "dataimpulse",
      unit: "GB",
    });
    expect(connectionOf(world, world.ownerDb, "dataimpulse")).toMatchObject({
      polledAt: NOW.toISOString(),
      pollResult: "ok",
      pollReason: "ok",
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("DataImpulse: status не ok и 401 сохраняют прошлый остаток, причина и журнал без логина и пароля", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual" as const,
    };
    upsertResource(
      world.ownerDb,
      balanceResource("owner-di", "DataImpulse", { currency: "RUB", balance: previous }),
    );
    const login = "proxy-user__country-de";
    const password = randomKey();
    connect(
      world,
      world.ownerDb,
      world.ownerSpaceId,
      "dataimpulse",
      "owner-di",
      JSON.stringify({ login, password }),
    );
    let mode: "status" | "unauthorized" = "status";
    const fetchMock = vi.fn(async () => {
      if (mode === "unauthorized") {
        return jsonResponse({ error: `denied ${password} body-secret-marker` }, 401);
      }
      return jsonResponse({
        status: "error",
        traffic_left: 1024,
        echo: `${password} body-secret-marker`,
      });
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);

    await poller.pollOnce();
    expect(connectionOf(world, world.ownerDb, "dataimpulse")?.pollReason).toBe("bad_response");
    expect(getResource(world.ownerDb, "owner-di")?.balance).toEqual(previous);

    mode = "unauthorized";
    await poller.pollOnce();
    const failed = connectionOf(world, world.ownerDb, "dataimpulse");
    expect(failed?.pollReason).toBe("unauthorized");
    expect(failed?.pollResult).toContain("401");
    expect(failed?.pollResult).not.toContain(password);
    expect(failed?.pollResult).not.toContain("body-secret-marker");
    expect(getResource(world.ownerDb, "owner-di")?.balance).toEqual(previous);
    const log = logText(warn);
    expect(log).not.toContain("proxy-user");
    expect(log).not.toContain(password);
    expect(log).not.toContain("body-secret-marker");
  });

  it("DataImpulse: испорченные сохранённые данные дают key_error и не ходят в сеть", async () => {
    const world = makeWorld();
    upsertResource(world.ownerDb, balanceResource("owner-di", "DataImpulse"));
    connect(world, world.ownerDb, world.ownerSpaceId, "dataimpulse", "owner-di", "not-json");
    const fetchMock = vi.fn(async () => jsonResponse(RECORDED_DATAIMPULSE));
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(fetchMock).not.toHaveBeenCalled();
    const failed = connectionOf(world, world.ownerDb, "dataimpulse");
    expect(failed?.pollReason).toBe("key_error");
    expect(failed?.pollResult).toContain("DataImpulse");
  });
});


function subscriptionResource(
  id: string,
  overrides: Record<string, unknown> = {},
): Resource {
  return resourceSchema.parse({
    id,
    kind: "subscription",
    name: id,
    price: 100,
    currency: "RUB",
    period: "month",
    paidUntil: "2026-11-21",
    payment: "manual",
    ownership: "own",
    ...overrides,
  });
}

function worldFilesContent(world: World): Buffer {
  return Buffer.concat(
    readdirSync(world.dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name))),
  );
}

describe("server/limits: mobileproxy в подписке", () => {
  const MOBILEPROXY_URL = "https://mobileproxy.space/api.html?command=";

  it("подписка получает самый ранний proxy_exp и баланс в валюте ресурса; логины и пароли не утекают", async () => {
    const world = makeWorld();
    upsertResource(world.ownerDb, subscriptionResource("sub-1", { currency: "RUB" }));
    const key = randomKey();
    connect(
      world,
      world.ownerDb,
      world.ownerSpaceId,
      "mobileproxy" as TestService,
      "sub-1",
      key,
    );
    const seen: Array<{ url: string; authorization: string | null; redirect: RequestRedirect | undefined }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const authorization = new Headers(init?.headers).get("authorization");
      seen.push({ url, authorization, redirect: init?.redirect });
      if (url === `${MOBILEPROXY_URL}get_balance`) {
        return jsonResponse(RECORDED_MOBILPROXY_BALANCE);
      }
      if (url === `${MOBILEPROXY_URL}get_my_proxy`) {
        return jsonResponse(RECORDED_MOBILPROXY_PROXY);
      }
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
      env: {},
    });

    await withServiceEnabled("mobileproxy" as TestService, async () => {
      await poller.pollOnce();
    });

    const resource = getResource(world.ownerDb, "sub-1");
    expect(resource?.paidUntil).toBe("2027-02-01");
    expect(resource?.currency).toBe("RUB");
    expect(resource?.balance).toEqual({
      amount: 1500.5,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "mobileproxy",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(
      expect.arrayContaining([
        {
          url: `${MOBILEPROXY_URL}get_balance`,
          authorization: `Bearer ${key}`,
          redirect: "error",
        },
        {
          url: `${MOBILEPROXY_URL}get_my_proxy`,
          authorization: `Bearer ${key}`,
          redirect: "error",
        },
      ]),
    );
    for (const call of seen) {
      expect(call.url).toMatch(/\?command=(get_balance|get_my_proxy)$/);
    }
    expect(connectionOf(world, world.ownerDb, "mobileproxy" as TestService)).toMatchObject({
      polledAt: NOW.toISOString(),
      pollResult: "ok",
      pollReason: "ok",
    });

    const markers = ["proxy-login-marker", "proxy-pass-marker", "proxy-login-marker-2", "proxy-pass-marker-2", key];
    const dbBytes = worldFilesContent(world);
    const serialized = JSON.stringify({
      resource,
      connection: connectionOf(world, world.ownerDb, "mobileproxy" as TestService),
    });
    const log = logText(warn);
    for (const marker of markers) {
      expect(dbBytes.includes(marker)).toBe(false);
      expect(serialized).not.toContain(marker);
      expect(log).not.toContain(marker);
    }
  });

  it("битый ответ и неизвестный формат даты не меняют срок и остаток; пустой список не меняет срок", async () => {
    const cases: Array<{
      name: string;
      body: unknown;
      reason: "ok" | "bad_response";
      balanceWritten: boolean;
    }> = [
      { name: "статус err", body: { status: "err", list: [] }, reason: "bad_response", balanceWritten: false },
      { name: "нет списка", body: { status: "ok" }, reason: "bad_response", balanceWritten: false },
      {
        name: "неизвестный формат даты",
        body: { status: "ok", list: [{ proxy_exp: "01.02.2027", proxy_login: "secret-login-marker", proxy_pass: "secret-pass-marker" }] },
        reason: "bad_response",
        balanceWritten: false,
      },
      {
        name: "несуществующая дата",
        body: { status: "ok", list: [{ proxy_exp: "2027-02-31" }] },
        reason: "bad_response",
        balanceWritten: false,
      },
      {
        name: "пустой список",
        body: { status: "ok", list: [] },
        reason: "ok",
        balanceWritten: true,
      },
    ];

    for (const item of cases) {
      const world = makeWorld();
      const previous = {
        amount: 7,
        dailySpend: 1,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        subscriptionResource("sub-1", {
          currency: "RUB",
          paidUntil: "2026-12-15",
          balance: previous,
        }),
      );
      connect(
        world,
        world.ownerDb,
        world.ownerSpaceId,
        "mobileproxy" as TestService,
        "sub-1",
        randomKey(),
      );
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === `${MOBILEPROXY_URL}get_balance`) return jsonResponse(RECORDED_MOBILPROXY_BALANCE);
        if (url === `${MOBILEPROXY_URL}get_my_proxy`) return jsonResponse(item.body);
        throw new Error(`неожиданный запрос ${url}`);
      });
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, { env: {} });

      await withServiceEnabled("mobileproxy" as TestService, async () => {
        await poller.pollOnce();
      });

      const resource = getResource(world.ownerDb, "sub-1");
      expect(resource?.paidUntil, item.name).toBe("2026-12-15");
      expect(connectionOf(world, world.ownerDb, "mobileproxy" as TestService)?.pollReason, item.name).toBe(
        item.reason,
      );
      if (item.balanceWritten) {
        expect(resource?.balance, item.name).toEqual({
          amount: 1500.5,
          dailySpend: 1,
          recordedAt: NOW.toISOString(),
          source: "mobileproxy",
        });
      } else {
        expect(resource?.balance, item.name).toEqual(previous);
      }
      const log = logText(warn);
      expect(log).not.toContain("secret-login-marker");
      expect(log).not.toContain("secret-pass-marker");
    }
  });

  it("без валюты ресурса срок обновляется, а баланс не пишется", async () => {
    const world = makeWorld();
    const previous = {
      amount: 7,
      dailySpend: 1,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual" as const,
    };
    upsertResource(
      world.ownerDb,
      subscriptionResource("sub-1", {
        currency: null,
        paidUntil: "2026-12-15",
        balance: previous,
      }),
    );
    connect(
      world,
      world.ownerDb,
      world.ownerSpaceId,
      "mobileproxy" as TestService,
      "sub-1",
      randomKey(),
    );
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === `${MOBILEPROXY_URL}get_balance`) return jsonResponse(RECORDED_MOBILPROXY_BALANCE);
      if (url === `${MOBILEPROXY_URL}get_my_proxy`) return jsonResponse(RECORDED_MOBILPROXY_PROXY);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch, { env: {} });
    await withServiceEnabled("mobileproxy" as TestService, async () => {
      await poller.pollOnce();
    });

    const resource = getResource(world.ownerDb, "sub-1");
    expect(resource?.paidUntil).toBe("2027-02-01");
    expect(resource?.currency ?? null).toBeNull();
    expect(resource?.balance).toEqual(previous);
    expect(connectionOf(world, world.ownerDb, "mobileproxy" as TestService)?.pollReason).toBe("ok");
  });

  it("одинаковые запросы не уходят чаще раза в 5 секунд", async () => {
    const world = makeWorld();
    upsertResource(world.ownerDb, subscriptionResource("sub-1"));
    connect(
      world,
      world.ownerDb,
      world.ownerSpaceId,
      "mobileproxy" as TestService,
      "sub-1",
      randomKey(),
    );
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === `${MOBILEPROXY_URL}get_balance`) return jsonResponse(RECORDED_MOBILPROXY_BALANCE);
      if (url === `${MOBILEPROXY_URL}get_my_proxy`) return jsonResponse(RECORDED_MOBILPROXY_PROXY);
      throw new Error(`неожиданный запрос ${url}`);
    });
    let current = new Date(NOW);
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch, {
      env: {},
      now: () => current,
    });

    await withServiceEnabled("mobileproxy" as TestService, async () => {
      await poller.pollOnce();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      current = new Date(NOW.getTime() + 4_999);
      await poller.pollOnce();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      current = new Date(NOW.getTime() + 5_000);
      await poller.pollOnce();
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });
  });
});

describe("server/limits: apify в подписке", () => {
  const APIFY_URL = "https://api.apify.com/v2/users/me/limits";

  it("Apify выключен: подключение в базе есть, но запроса нет и поля опроса пустые", async () => {
    await withServiceDisabled("apify" as TestService, async () => {
      const world = makeWorld();
      upsertResource(world.ownerDb, subscriptionResource("sub-1"));
      connect(
        world,
        world.ownerDb,
        world.ownerSpaceId,
        "apify" as TestService,
        "sub-1",
        randomKey(),
      );
      const fetchMock = vi.fn(async () => jsonResponse(RECORDED_APIFY_LIMITS));
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch, {
        env: {},
      });
      await poller.pollOnce();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(getResource(world.ownerDb, "sub-1")?.paidUntil).toBe("2026-11-21");
      expect(connectionOf(world, world.ownerDb, "apify" as TestService)).toMatchObject({
        polledAt: null,
        pollResult: null,
        pollReason: null,
      });
    });
  });

  it("подписка получает paidUntil из data.monthlyUsageCycle.endAt; ключ только в Authorization Bearer, остальные поля не сохраняются", async () => {
    const world = makeWorld();
    const previousBalance = {
      amount: 7,
      dailySpend: 1,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual" as const,
    };
    upsertResource(
      world.ownerDb,
      subscriptionResource("sub-1", {
        paidUntil: "2026-12-15",
        balance: previousBalance,
      }),
    );
    const key = randomKey();
    connect(
      world,
      world.ownerDb,
      world.ownerSpaceId,
      "apify" as TestService,
      "sub-1",
      key,
    );
    const seen: Array<{
      url: string;
      authorization: string | null;
      redirect: RequestRedirect | undefined;
    }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect,
      });
      if (url === APIFY_URL) return jsonResponse(RECORDED_APIFY_LIMITS);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
      env: {},
    });

    await withServiceEnabled("apify" as TestService, async () => {
      await poller.pollOnce();
    });

    const resource = getResource(world.ownerDb, "sub-1");
    expect(resource?.paidUntil).toBe("2026-11-30");
    expect(resource?.balance).toEqual(previousBalance);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([
      {
        url: APIFY_URL,
        authorization: `Bearer ${key}`,
        redirect: "error",
      },
    ]);
    expect(seen[0]!.url).not.toContain(key);
    expect(connectionOf(world, world.ownerDb, "apify" as TestService)).toMatchObject({
      polledAt: NOW.toISOString(),
      pollResult: "ok",
      pollReason: "ok",
    });

    const dbBytes = worldFilesContent(world);
    const serialized = JSON.stringify({
      resource,
      connection: connectionOf(world, world.ownerDb, "apify" as TestService),
    });
    const log = logText(warn);
    for (const marker of [key, "apify-extra-marker"]) {
      expect(dbBytes.includes(marker)).toBe(false);
      expect(serialized).not.toContain(marker);
      expect(log).not.toContain(marker);
    }
  });

  it("битый или пустой ответ Apify прежний срок не меняет", async () => {
    const cases: Array<{
      name: string;
      response: () => Response;
      reason: "bad_response" | "unauthorized" | "unreachable";
    }> = [
      {
        name: "пустое тело",
        response: () => new Response("", { status: 200 }),
        reason: "bad_response",
      },
      {
        name: "не JSON",
        response: () => new Response("not json", { status: 200 }),
        reason: "bad_response",
      },
      {
        name: "пустой объект",
        response: () => jsonResponse({}),
        reason: "bad_response",
      },
      {
        name: "нет data",
        response: () => jsonResponse({ data: null }),
        reason: "bad_response",
      },
      {
        name: "нет monthlyUsageCycle",
        response: () => jsonResponse({ data: {} }),
        reason: "bad_response",
      },
      {
        name: "нет endAt",
        response: () =>
          jsonResponse({
            data: { monthlyUsageCycle: { startAt: "2026-11-01T00:00:00.000Z" } },
          }),
        reason: "bad_response",
      },
      {
        name: "пустой endAt",
        response: () =>
          jsonResponse({ data: { monthlyUsageCycle: { endAt: "" } } }),
        reason: "bad_response",
      },
      {
        name: "не ISO 8601",
        response: () =>
          jsonResponse({ data: { monthlyUsageCycle: { endAt: "30.11.2026" } } }),
        reason: "bad_response",
      },
      {
        name: "несуществующая дата",
        response: () =>
          jsonResponse({
            data: { monthlyUsageCycle: { endAt: "2026-11-31T00:00:00.000Z" } },
          }),
        reason: "bad_response",
      },
      {
        name: "401",
        response: () => jsonResponse({ error: { type: "unauthorized" } }, 401),
        reason: "unauthorized",
      },
      {
        name: "500",
        response: () => jsonResponse({ error: { type: "server-error" } }, 500),
        reason: "unreachable",
      },
    ];

    for (const item of cases) {
      const world = makeWorld();
      upsertResource(
        world.ownerDb,
        subscriptionResource("sub-1", { paidUntil: "2026-12-15" }),
      );
      const key = randomKey();
      connect(
        world,
        world.ownerDb,
        world.ownerSpaceId,
        "apify" as TestService,
        "sub-1",
        key,
      );
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === APIFY_URL) return item.response();
        throw new Error(`неожиданный запрос ${url}`);
      });
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
        env: {},
      });

      await withServiceEnabled("apify" as TestService, async () => {
        await poller.pollOnce();
      });

      const resource = getResource(world.ownerDb, "sub-1");
      expect(resource?.paidUntil, item.name).toBe("2026-12-15");
      expect(
        connectionOf(world, world.ownerDb, "apify" as TestService)?.pollReason,
        item.name,
      ).toBe(item.reason);
      expect(logText(warn), item.name).not.toContain(key);
    }
  });

  it("anymodel: 2 млн токенов по умолчанию дают 0.10 USD, при курсе 0.1 — 0.20 USD", async () => {
    const ANYMODEL_URL = "https://anymodel.org/v1/balance";
    for (const item of [
      { name: "по умолчанию", rate: undefined, expected: 0.1 },
      { name: "курс 0.1", rate: 0.1, expected: 0.2 },
    ]) {
      const world = makeWorld();
      upsertResource(
        world.ownerDb,
        balanceResource("owner-am", "AnyModel", { currency: "USD" }),
      );
      const key = randomKey();
      connect(
        world,
        world.ownerDb,
        world.ownerSpaceId,
        "anymodel" as TestService,
        "owner-am",
        key,
        world.master,
        item.rate,
      );
      const seen: Array<{
        url: string;
        authorization: string | null;
        redirect: RequestRedirect | undefined;
      }> = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        seen.push({
          url,
          authorization: new Headers(init?.headers).get("authorization") ?? null,
          redirect: init?.redirect,
        });
        if (url === ANYMODEL_URL) return jsonResponse(RECORDED_ANYMODEL);
        throw new Error(`неожиданный запрос ${url}`);
      });
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
        env: {},
      });

      await poller.pollOnce();

      const resource = getResource(world.ownerDb, "owner-am");
      expect(resource?.balance, item.name).toEqual({
        amount: item.expected,
        dailySpend: null,
        recordedAt: NOW.toISOString(),
        source: "anymodel",
      });
      expect(resource?.balance?.unit, item.name).toBeUndefined();
      expect(resource?.currency, item.name).toBe("USD");
      expect(seen, item.name).toEqual([
        {
          url: ANYMODEL_URL,
          authorization: `Bearer ${key}`,
          redirect: "error",
        },
      ]);
      expect(connectionOf(world, world.ownerDb, "anymodel" as TestService), item.name).toMatchObject({
        polledAt: NOW.toISOString(),
        pollResult: "ok",
        pollReason: "ok",
        rate: item.rate ?? 0.05,
      });

      const dbBytes = worldFilesContent(world);
      const serialized = JSON.stringify({
        resource,
        connection: connectionOf(world, world.ownerDb, "anymodel" as TestService),
      });
      const log = logText(warn);
      for (const marker of [key, "anymodel-extra-marker", "anymodel-secret-marker"]) {
        expect(dbBytes.includes(marker), `${item.name}: ${marker}`).toBe(false);
        expect(serialized, `${item.name}: ${marker}`).not.toContain(marker);
        expect(log, `${item.name}: ${marker}`).not.toContain(marker);
      }
    }
  });

  it("anymodel: unlimited и битый ответ прежние данные не меняют, тело ответа не сохраняется и не пишется в журнал", async () => {
    const ANYMODEL_URL = "https://anymodel.org/v1/balance";
    const cases: Array<{ name: string; body: unknown }> = [
      {
        name: "unlimited true",
        body: { balance: 5_000_000, unlimited: true, marker: "anymodel-extra-marker" },
      },
      {
        name: "unlimited не bool",
        body: { balance: 5_000_000, unlimited: "false", marker: "anymodel-extra-marker" },
      },
      {
        name: "balance строкой",
        body: { balance: "2000000", unlimited: false, marker: "anymodel-extra-marker" },
      },
      {
        name: "balance отрицательный",
        body: { balance: -1, unlimited: false, marker: "anymodel-extra-marker" },
      },
      {
        name: "balance отсутствует",
        body: { unlimited: false, marker: "anymodel-extra-marker" },
      },
      {
        name: "balance null",
        body: { balance: null, unlimited: false, marker: "anymodel-extra-marker" },
      },
      {
        name: "не объект",
        body: [{ balance: 5_000_000, marker: "anymodel-extra-marker" }],
      },
    ];

    for (const item of cases) {
      const world = makeWorld();
      const previous = {
        amount: 42,
        dailySpend: 3,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-am", "AnyModel", { currency: "USD", balance: previous }),
      );
      const key = randomKey();
      connect(
        world,
        world.ownerDb,
        world.ownerSpaceId,
        "anymodel" as TestService,
        "owner-am",
        key,
      );
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === ANYMODEL_URL) return jsonResponse(item.body);
        throw new Error(`неожиданный запрос ${url}`);
      });
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
        env: {},
      });

      await poller.pollOnce();

      const resource = getResource(world.ownerDb, "owner-am");
      expect(resource?.balance, item.name).toEqual(previous);
      expect(connectionOf(world, world.ownerDb, "anymodel" as TestService)?.pollReason, item.name).toBe(
        "bad_response",
      );
      const dbBytes = worldFilesContent(world);
      const serialized = JSON.stringify({
        resource,
        connection: connectionOf(world, world.ownerDb, "anymodel" as TestService),
      });
      const log = logText(warn);
      for (const marker of [key, "anymodel-extra-marker"]) {
        expect(dbBytes.includes(marker), `${item.name}: ${marker}`).toBe(false);
        expect(serialized, `${item.name}: ${marker}`).not.toContain(marker);
        expect(log, `${item.name}: ${marker}`).not.toContain(marker);
      }
    }
  });

  it("UpCloud включён флагом: только GET /1.3/account с Basic, credits/100 в USD, прогноз срока, логин с __ не обрезается", async () => {
    expect(connectionServiceEnabled.upcloud).toBe(false);
    await withServiceEnabled("upcloud", async () => {
      const world = makeWorld();
      const previous = {
        amount: 50,
        dailySpend: 1,
        recordedAt: "2026-11-17T07:00:00.000Z",
        source: "manual" as const,
      };
      upsertResource(
        world.ownerDb,
        balanceResource("owner-uc", "UpCloud", { currency: "USD", balance: previous }),
      );
      const login = "sub-user__team";
      const password = randomKey();
      connect(
        world,
        world.ownerDb,
        world.ownerSpaceId,
        "upcloud",
        "owner-uc",
        JSON.stringify({ login, password }),
      );
      const seen: Array<{
        url: string;
        method: string | undefined;
        authorization: string | null;
        redirect: RequestRedirect | undefined;
      }> = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        seen.push({
          url,
          method: init?.method,
          authorization: new Headers(init?.headers).get("authorization"),
          redirect: init?.redirect,
        });
        if (url === "https://api.upcloud.com/1.3/account") return jsonResponse(RECORDED_UPCLOUD);
        throw new Error(`неожиданный запрос ${url}`);
      });
      const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
        env: {},
      });
      await poller.pollOnce();

      expect(seen).toEqual([
        {
          url: "https://api.upcloud.com/1.3/account",
          method: "GET",
          authorization: `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`,
          redirect: "error",
        },
      ]);
      expect(seen[0]!.url).not.toContain(login);
      expect(seen[0]!.url).not.toContain(password);
      const resource = getResource(world.ownerDb, "owner-uc");
      expect(resource?.currency).toBe("USD");
      expect(resource?.balance).toEqual({
        amount: 12.345,
        dailySpend: 1,
        recordedAt: NOW.toISOString(),
        source: "upcloud",
      });
      expect(resource?.paidUntil).toBe("2026-11-30");
      expect(connectionOf(world, world.ownerDb, "upcloud")).toMatchObject({
        polledAt: NOW.toISOString(),
        pollResult: "ok",
        pollReason: "ok",
      });
      const dbBytes = worldFilesContent(world);
      const serialized = JSON.stringify({
        resource,
        connection: connectionOf(world, world.ownerDb, "upcloud"),
      });
      const log = logText(warn);
      for (const marker of [
        login,
        password,
        "upcloud-account-marker",
        "upcloud-limit-marker",
        "upcloud-extra-marker",
      ]) {
        expect(dbBytes.includes(marker), marker).toBe(false);
        expect(serialized, marker).not.toContain(marker);
        expect(log, marker).not.toContain(marker);
      }
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("UpCloud: битый ответ и битые сохранённые данные прежние данные не меняют, тело и учётные данные не сохраняются и не пишутся в журнал", async () => {
    await withServiceEnabled("upcloud", async () => {
      const cases: Array<{ name: string; body: unknown }> = [
        {
          name: "credits строкой",
          body: { account: { credits: "1234.5", marker: "upcloud-extra-marker" } },
        },
        {
          name: "credits отрицательный",
          body: { account: { credits: -1, marker: "upcloud-extra-marker" } },
        },
        {
          name: "credits отсутствует",
          body: { account: { username: "upcloud-account-marker", marker: "upcloud-extra-marker" } },
        },
        {
          name: "credits null",
          body: { account: { credits: null, marker: "upcloud-extra-marker" } },
        },
        {
          name: "нет account",
          body: { username: "upcloud-account-marker", marker: "upcloud-extra-marker" },
        },
        {
          name: "не объект",
          body: [{ account: { credits: 1234.5 }, marker: "upcloud-extra-marker" }],
        },
      ];
      for (const item of cases) {
        const world = makeWorld();
        const previous = {
          amount: 42,
          dailySpend: 3,
          recordedAt: "2026-11-18T06:00:00.000Z",
          source: "manual" as const,
        };
        upsertResource(
          world.ownerDb,
          balanceResource("owner-uc", "UpCloud", { currency: "USD", balance: previous }),
        );
        const login = "sub-user__team";
        const password = randomKey();
        connect(
          world,
          world.ownerDb,
          world.ownerSpaceId,
          "upcloud",
          "owner-uc",
          JSON.stringify({ login, password }),
        );
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
          const url = String(input);
          if (url === "https://api.upcloud.com/1.3/account") return jsonResponse(item.body);
          throw new Error(`неожиданный запрос ${url}`);
        });
        const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
          env: {},
        });
        await poller.pollOnce();

        const resource = getResource(world.ownerDb, "owner-uc");
        expect(resource?.balance, item.name).toEqual(previous);
        expect(
          connectionOf(world, world.ownerDb, "upcloud")?.pollReason,
          item.name,
        ).toBe("bad_response");
        const dbBytes = worldFilesContent(world);
        const serialized = JSON.stringify({
          resource,
          connection: connectionOf(world, world.ownerDb, "upcloud"),
        });
        const log = logText(warn);
        for (const marker of [
          login,
          password,
          "upcloud-account-marker",
          "upcloud-extra-marker",
          "upcloud-limit-marker",
        ]) {
          expect(dbBytes.includes(marker), `${item.name}: ${marker}`).toBe(false);
          expect(serialized, `${item.name}: ${marker}`).not.toContain(marker);
          expect(log, `${item.name}: ${marker}`).not.toContain(marker);
        }
      }

      const world = makeWorld();
      upsertResource(
        world.ownerDb,
        balanceResource("owner-uc", "UpCloud", { currency: "USD" }),
      );
      connect(world, world.ownerDb, world.ownerSpaceId, "upcloud", "owner-uc", "not-json");
      const fetchMock = vi.fn(async () => jsonResponse(RECORDED_UPCLOUD));
      const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
      await poller.pollOnce();
      expect(fetchMock).not.toHaveBeenCalled();
      const failed = connectionOf(world, world.ownerDb, "upcloud");
      expect(failed?.pollReason).toBe("key_error");
      expect(failed?.pollResult).toContain("UpCloud");
    });
  });
});
